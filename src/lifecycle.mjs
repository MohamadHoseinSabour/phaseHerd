import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { PACKAGE_ROOT, acquireLock, acquireRunLocks, atomicWrite, git, gitSoft, head, must, normalizePathCmp, packageVersion, readJson, win } from './core.mjs';
import { detectSuggestedChecks } from './detect-checks.mjs';
import { formatRoleTable } from './ui.mjs';
import {
  PROJECT_CONFIG_DIR,
  configUsesProvider,
  loadProfiles,
  loadProjectConfig,
  projectConfigPath,
  resolveRoleProfile,
  validateConfig,
} from './config.mjs';
import {
  Store,
  currentPointerPath,
  detectLegacyRuns,
  globalStateRoot,
  projectStateRoot,
} from './store.mjs';
import { detectHerdr, ensureHerdrRunning, integrationStatus, listAgents, liveFor } from './herdr.mjs';
import { getProvider } from './providers/index.mjs';
import { collectQuotaTargets, evaluateQuotaGate, probeQuotas } from './quota.mjs';
import { initialAgents, projection } from './provision.mjs';
import { resetReconcileBackoff } from './reconcile.mjs';
import { submitLeadRequestFile, teamStatusPath, writeTeamStatusSnapshot } from './lead-bridge.mjs';
import { getPreviewBranchInfo, promotePreviewToMain, syncPreviewBranch } from './preview.mjs';
import { engine } from './engine.mjs';
import { runConfigure } from './configure.mjs';
import { dashboard } from './dashboard.mjs';
import { classifyBlocker, reopenPhaseTransactional, summarizeOperationalState, summarizeRunStatus } from './recovery.mjs';

export function openCurrentStore(projectDir) {
  const pointer = currentPointerPath(projectDir);
  must(fs.existsSync(pointer), `No PhaseHerd run found for ${projectDir}. Run: phaseherd start`);
  const p = readJson(pointer);
  must(normalizePathCmp(p.project) === normalizePathCmp(projectDir), 'Run pointer project path mismatch');
  return new Store(p.stateDir);
}

export async function initProject({ projectDir = process.cwd(), preset = null, configFile = null, nonInteractive = false } = {}) {
  const cfgPath = projectConfigPath(projectDir);
  if (fs.existsSync(cfgPath)) {
    console.log(`PhaseHerd is already initialized at ${cfgPath}. Use 'phaseherd configure' to modify.`);
    return loadProjectConfig(projectDir);
  }
  fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
  const cfg = await runConfigure({ projectDir, preset, configFile, nonInteractive });
  const gi = path.join(projectDir, '.gitignore');
  if (fs.existsSync(gi)) {
    const content = fs.readFileSync(gi, 'utf8');
    if (!content.split(/\r?\n/).some((l) => l.trim() === '.phaseherd/' || l.trim() === '.phaseherd')) {
      console.log('Tip: Add ".phaseherd/" to your project .gitignore if you prefer not to track local team config.');
    }
  }
  const suggestions = detectSuggestedChecks(projectDir);
  if (suggestions.length && (!cfg.verificationCommands || cfg.verificationCommands.length === 0)) {
    console.log(`\nDetected candidate verification checks (not enabled automatically): ${suggestions.map((s) => s.label).join(', ')}`);
    console.log('Add approved commands to verificationCommands in .phaseherd/config.json.');
  }
  console.log('\nInitialization complete. Next steps:');
  console.log('  1. phaseherd doctor');
  console.log('  2. phaseherd start --check');
  console.log('  3. phaseherd start');
  return cfg;
}

export async function preflightCheck(projectDir, cfg, profiles = loadProfiles()) {
  const legacy = detectLegacyRuns(projectDir);
  must(legacy.length === 0, legacy.map((l) => l.note).join(' '));

  const validation = validateConfig(cfg, { profiles, requireAgyConfirm: true });
  const top = gitSoft(projectDir, 'rev-parse', '--show-toplevel');
  must(top.ok && normalizePathCmp(top.stdout) === normalizePathCmp(projectDir), 'Run PhaseHerd from the Git repository root.');
  const baseline = head(projectDir);
  const status = git(projectDir, 'status', '--porcelain=v1', '--untracked-files=all', '--', '.', ':(exclude).phaseherd', ':(exclude)Herdr-Team', ':(exclude)Herdr-Team-V3');
  must(!status, `Commit or stash your intended source changes before starting (no automatic commit): ${status.slice(0, 800)}`);

  const herdr = detectHerdr();
  must(herdr.installed && herdr.connected, `Herdr is required and must be running: ${herdr.error || 'not reachable'}`);

  // Verify every configured provider (CLI, auth, Herdr integration)
  const checkedProviders = new Set();
  for (const [roleId, roleCfg] of Object.entries(cfg.roles)) {
    const adapter = getProvider(roleCfg.provider);
    must(adapter, `Unknown provider '${roleCfg.provider}' for role '${roleId}'`);
    must(adapter.detectInstallation().installed, `${adapter.displayName} CLI is required by role '${roleId}' but not installed.`);
    const prof = resolveRoleProfile(roleCfg, profiles);
    const authKey = `${adapter.id}:${adapter.accountKey(prof)}`;
    if (!checkedProviders.has(authKey)) {
      checkedProviders.add(authKey);
      const auth = adapter.checkAuth(prof);
      must(auth.authenticated, `${adapter.displayName} (${roleCfg.profile || 'default'}) authentication required: ${auth.detail}${auth.remediation ? ` -> ${auth.remediation}` : ''}`);
      const integ = adapter.checkIntegration(prof);
      must(integ.current, `Herdr integration for '${adapter.herdrIntegrationKey}' (${roleCfg.profile || 'default'}) is not current: ${integ.detail}${integ.remediation ? ` -> ${integ.remediation}` : ''}`);
    }
  }

  // Verify all configured OpenCode worker models are explicitly free and currently available.
  const oc = getProvider('opencode');
  const catalog = oc.listModels({}, process.env, { freeOnly: true, timeout: 60000 });
  must(!catalog.error, `Failed to query OpenCode free model catalog: ${catalog.error}`);
  const freeIds = new Set((catalog.models || []).map((m) => m.id));
  for (const wp of cfg.workerProfiles) {
    must(freeIds.has(wp.model), `OpenCode free model '${wp.model}' (profile '${wp.id}') is unavailable. Run 'phaseherd configure' to pick an available free model.`);
  }

  if (cfg.codeMemory?.ctags) {
    const feat = gitSoft(projectDir, '--version'); // dummy not needed; use core check below
    void feat;
    const { run } = await import('./core.mjs');
    const f = run(cfg.codeMemory.ctags, ['--list-features']);
    must(/json/i.test(f), 'Configured ctags binary must support JSON output.');
  }

  // Quota probe (deduplicated per account)
  const quotas = await probeQuotas(cfg, profiles);
  for (const q of quotas) {
    console.log(`${q.name}: ${q.remaining === null ? `${q.telemetryType.toUpperCase()}${q.error ? ` (${q.error})` : ''}` : `${q.remaining.toFixed(2)}%`}`);
  }
  const gate = evaluateQuotaGate(quotas, cfg.quota.dispatchRemainingPercent, cfg.quota.policy);
  must(gate.allowed, `Quota reserve gate not met (${gate.reason}). No launch.`);
  for (const adv of gate.advisories || []) console.log(`NOTE: ${adv}`);
  for (const w of validation.warnings) console.log(`WARNING: ${w}`);

  console.log('\nActive role configuration:\n');
  console.log(formatRoleTable(cfg));
  console.log(`\nPreflight OK: baseline ${baseline.slice(0, 12)} | preset=${cfg.preset} | policy=${cfg.quota.policy}. No workspace created by --check.`);
  return baseline;
}

export async function startWorkflow({ projectDir = process.cwd(), checkOnly = false, resume = false, fresh = false, launchHerdr = true } = {}) {
  const cfg = loadProjectConfig(projectDir);
  const profiles = loadProfiles();
  if (checkOnly) {
    await preflightCheck(projectDir, cfg, profiles);
    return;
  }

  if (launchHerdr) {
    const hState = await ensureHerdrRunning();
    if (hState.started) {
      console.log(`Launched Herdr v${hState.info.version || 'unknown'} automatically with UTF-8.`);
    }
  }

  const legacy = detectLegacyRuns(projectDir);
  must(legacy.length === 0, legacy.map((l) => l.note).join(' '));
  if (configUsesProvider(cfg, 'antigravity')) {
    must(cfg.quota?.agyCreditsDisabledConfirmed === true, 'Antigravity requires quota.agyCreditsDisabledConfirmed=true after disabling Use AI Credits via /config.');
  }

  const root = projectStateRoot(projectDir);
  const pointer = currentPointerPath(projectDir);
  fs.mkdirSync(root, { recursive: true });
  const accountKeys = collectQuotaTargets(cfg, profiles).map((t) => t.accountKey);
  const release = acquireRunLocks(globalStateRoot(), root, accountKeys, projectDir, { waitMs: resume ? 5000 : 0 });
  let db;
  try {
    let s;
    if (fs.existsSync(pointer) && !fresh) {
      db = openCurrentStore(projectDir);
      s = db.load();
      must(s?.version === 3 || s?.version === 4, `Unsupported run state version: ${s?.version}`);
      must(
        JSON.stringify(s.profiles) === JSON.stringify(cfg.workerProfiles) &&
          s.maxWorkers === cfg.maxWorkers &&
          JSON.stringify(s.protectedPaths) === JSON.stringify(cfg.protectedPaths),
        'Worker profiles, maxWorkers, or protectedPaths changed mid-run. Restore original values or start a new run after completion.'
      );
      // Update versioned role/script paths only under the controller lock, preserving DB, branches, and checkpoints.
      if (s.kit && normalizePathCmp(s.kit) !== normalizePathCmp(PACKAGE_ROOT)) {
        db.backup(`before-kit-upgrade-${s.seq || 0}`);
        const previous = s.kit;
        s.kit = PACKAGE_ROOT;
        db.save(s, 'kit-upgraded', { previous, kit: s.kit });
        projection(s);
      }
      if (resume) {
        s.manualPause = false;
        s.stopRequested = false;
        delete s.controlStatus;
        if (s.quotaState?.recoveredReady) delete s.quotaState;
        if (s.providerBackoff) delete s.providerBackoff;
        resetReconcileBackoff(s);
        db.save(s, 'explicit-resume');
      }
    } else {
      if (fs.existsSync(pointer)) {
        const prev = openCurrentStore(projectDir);
        const old = prev.load();
        prev.close();
        must(old.stage === 'COMPLETE', 'Previous PhaseHerd run is not COMPLETE; refusing duplicate launch.');
      }
      const baseline = await preflightCheck(projectDir, cfg, profiles);
      const runId = `ph-${Date.now().toString(36)}-${randomBytes(2).toString('hex')}`;
      const dir = path.join(root, 'runs', runId);
      fs.mkdirSync(path.join(dir, 'worktrees'), { recursive: true });
      db = new Store(dir, true);
      s = {
        version: 4,
        runId,
        project: projectDir,
        kit: PACKAGE_ROOT,
        stateDir: dir,
        baseline,
        candidate: baseline,
        candidatePath: path.join(dir, 'worktrees', 'integration'),
        candidateBranch: `phaseherd/${runId}/integration`,
        supervisorPath: path.join(dir, 'worktrees', 'supervisor'),
        supervisorBranch: `phaseherd/${runId}/supervisor`,
        workspaceId: null,
        agents: [],
        profiles: cfg.workerProfiles,
        maxWorkers: cfg.maxWorkers,
        protectedPaths: cfg.protectedPaths,
        stage: 'PROVISION',
        jobs: {},
        reviewHistory: [],
        phases: [],
        manualPause: false,
        seq: 0,
        heartbeat: Date.now(),
      };
      s.agents = initialAgents(s, cfg, profiles);
      db.save(s, 'initialized');
      atomicWrite(pointer, { project: projectDir, stateDir: dir, runId, version: 4 });
      projection(s);
    }

    if (s.stage !== 'COMPLETE') {
      db.touch();
      const wd = spawn(process.execPath, [path.join(PACKAGE_ROOT, 'src', 'watchdog.mjs'), s.stateDir], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      });
      wd.on('error', () => console.log('Watchdog launch failed; controller heartbeat guard unavailable.'));
      wd.unref();
    } else if (s.final?.verdict === 'NOT APPROVED') {
      const curPhase = s.roadmap?.[s.phaseIndex]?.id;
      if (curPhase) {
        console.log(`Run '${s.runId}' ended COMPLETE with verdict NOT APPROVED during phase '${curPhase}' (revision ${s.revision ?? '?'}).`);
        console.log(`To preserve all completed work and authorize another review round without creating a new run, run:`);
        console.log(`  phaseherd recover reopen-phase ${curPhase}`);
      }
    }
    await engine(db, s, cfg, { profiles, forceReconcile: Boolean(resume) });
  } finally {
    db?.close();
    release();
  }
}

export function showStatus({ projectDir = process.cwd() } = {}) {
  const db = openCurrentStore(projectDir);
  try {
    const s = db.load();
    const status = summarizeRunStatus(s);
    console.log(JSON.stringify({
      runId: s.runId,
      stage: s.stage,
      operationalState: status.operationalState,
      status,
      controlStatus: s.controlStatus || null,
      phase: s.roadmap?.[s.phaseIndex] || null,
      revision: s.revision ?? null,
      candidate: s.candidate || null,
      approved: s.phases,
      paused: s.paused,
      manualPause: s.manualPause,
      stopRequested: Boolean(s.stopRequested),
      leadAttention: s.leadAttention || null,
      reviewLimit: s.reviewLimit || null,
      reviewRoundExtensions: s.reviewRoundExtensions || {},
      reopenHistory: s.reopenHistory || [],
      finalHistory: (s.finalHistory || []).map((h) => ({
        archivedAt: h.archivedAt,
        verdict: h.verdict,
        candidate: h.candidate,
        archiveDir: h.archiveDir,
        archivedJobKey: h.archivedJobKey,
      })),
      replan: s.replanRequest || s.replan || null,
      scopeReplans: (s.replanHistory || []).map((h) => ({ phase: h.phase, number: h.number, target: h.target, source: h.source, planJob: h.planJob })),
      lastReconcile: s.lastReconcile || null,
      quotaState: s.quotaState || null,
      quota: s.quota,
      pendingAuthorizations: (s.pendingAuthorizations || []).filter((p) => p.status === 'pending'),
      grantedAuthorizations: (s.grantedAuthorizations || []).filter((g) => g.active !== false),
      requirementUpdates: s.requirementUpdates || [],
      teamStatusPath: teamStatusPath(s.stateDir),
      heartbeat: db.heartbeat(),
      agents: (s.agents || []).map((a) => ({
        name: a.name,
        role: a.role,
        provider: a.provider,
        profileId: a.profileId,
        model: a.model,
        effort: a.effort,
        provision: a.provision,
        liveStatus: a.liveStatus || 'unverified',
        sessionId: a.sessionId || null,
        worktree: a.cwd,
      })),
      jobs: Object.values(s.jobs || {}).map((j) => ({
        id: j.id,
        kind: j.kind,
        agent: j.agent,
        provider: j.provider,
        status: j.status,
        attempt: j.attempt,
        issue: j.issue,
        blocker: j.issue ? classifyBlocker(j, null, s.protectedPaths || []) : null,
        integrated: j.integrated,
        commit: j.report?.commit,
      })),
      commands: db.commands(20),
    }, null, 2));
  } finally {
    db.close();
  }
}

export function withProjectLockOrQueue(projectDir, action, target, offlineFn) {
  const pointer = currentPointerPath(projectDir);
  must(fs.existsSync(pointer), `No PhaseHerd run found for ${projectDir}. Run: phaseherd start`);
  const p = readJson(pointer);
  must(normalizePathCmp(p.project) === normalizePathCmp(projectDir), 'Run pointer project path mismatch');

  let releaseLock = null;
  let liveController = false;
  try {
    releaseLock = acquireLock(p.stateDir, 'controller.lock', { scope: 'project', project: projectDir });
  } catch (e) {
    if (/Controller already running/i.test(e.message)) {
      liveController = true;
    } else {
      throw e;
    }
  }

  const db = new Store(p.stateDir);
  try {
    if (liveController) {
      const id = db.enqueue(action, target);
      return { queued: true, commandId: id, action, target, stateDir: p.stateDir };
    }
    return offlineFn(db, p);
  } finally {
    db.close();
    releaseLock?.();
  }
}

function checkExecutingHerdrAgents(s) {
  try {
    const ls = listAgents();
    return (s.agents || [])
      .filter((a) => a.mode !== 'headless' && liveFor(a, ls)?.agent_status === 'working')
      .map((a) => a.name);
  } catch {
    return [];
  }
}

export function pauseWorkflow({ projectDir = process.cwd() } = {}) {
  const res = withProjectLockOrQueue(projectDir, 'pause', null, (db) => {
    const s = db.load();
    const stillExecuting = checkExecutingHerdrAgents(s);
    s.manualPause = true;
    s.stopRequested = false;
    s.controlStatus = {
      requested: 'pause',
      requestedAt: Date.now(),
      completed: stillExecuting.length === 0,
      completedAt: stillExecuting.length === 0 ? Date.now() : null,
      stillExecuting,
    };
    s.paused = stillExecuting.length === 0
      ? 'Paused safely (offline). Resume via: phaseherd resume'
      : `Pause recorded; agents still executing: ${stillExecuting.join(', ')}`;
    db.save(s, 'user-pause-offline', { stillExecuting });
    try { writeTeamStatusSnapshot(s, db, summarizeOperationalState(s), null); } catch {}
    return { queued: false, completed: stillExecuting.length === 0, stillExecuting };
  });
  if (res.queued) {
    console.log(`Queued pause command for active controller: ${res.commandId}`);
  } else if (res.completed) {
    console.log('Paused safely; no managed agents are executing.');
  } else {
    console.log(`Pause recorded, but these agents are still executing: ${res.stillExecuting.join(', ')}`);
  }
  return res;
}

export function stopWorkflow({ projectDir = process.cwd() } = {}) {
  const res = withProjectLockOrQueue(projectDir, 'stop', null, (db) => {
    const s = db.load();
    const stillExecuting = checkExecutingHerdrAgents(s);
    s.stopRequested = true;
    s.manualPause = true;
    s.stopRequestedAt = Date.now();
    s.controlStatus = {
      requested: 'stop',
      requestedAt: Date.now(),
      completed: stillExecuting.length === 0,
      completedAt: stillExecuting.length === 0 ? Date.now() : null,
      stillExecuting,
    };
    s.paused = stillExecuting.length === 0
      ? 'Stopped safely (offline); recoverable state preserved.'
      : `Stop recorded; agents still executing: ${stillExecuting.join(', ')}`;
    db.save(s, 'user-stop-offline', { stillExecuting });
    try { writeTeamStatusSnapshot(s, db, summarizeOperationalState(s), null); } catch {}
    return { queued: false, completed: stillExecuting.length === 0, stillExecuting };
  });
  if (res.queued) {
    console.log(`Queued global stop command for active controller: ${res.commandId}`);
  } else if (res.completed) {
    console.log('Stopped safely; all recoverable state preserved and no managed agents are executing.');
  } else {
    console.log(`Stop recorded, but these agents are still executing: ${res.stillExecuting.join(', ')}`);
  }
  return res;
}

export function leadRequestCommand({
  projectDir = process.cwd(),
  action,
  target = null,
  reason = '',
  note = '',
  category = null,
  priorityOrder = null,
  options = null,
} = {}) {
  const pointer = currentPointerPath(projectDir);
  must(fs.existsSync(pointer), `No PhaseHerd run found for ${projectDir}. Run: phaseherd start`);
  const p = readJson(pointer);
  must(normalizePathCmp(p.project) === normalizePathCmp(projectDir), 'Run pointer project path mismatch');

  if (action === 'status') {
    const db = new Store(p.stateDir);
    try {
      const s = db.load();
      const snap = writeTeamStatusSnapshot(s, db, summarizeOperationalState(s), null);
      console.log(JSON.stringify(snap, null, 2));
      return snap;
    } finally {
      db.close();
    }
  }
  const submitted = submitLeadRequestFile(p.stateDir, {
    action,
    target,
    reason,
    note,
    category,
    priorityOrder,
    options,
  });
  console.log(`Submitted validated Lead request '${submitted.request.action}' (${submitted.request.id})`);
  return submitted;
}

export function enqueueControl({ projectDir = process.cwd(), action, target = null } = {}) {
  const db = openCurrentStore(projectDir);
  try {
    const id = db.enqueue(action, target);
    console.log(`Queued control command '${action}'${target ? ` for '${target}'` : ''}: ${id}`);
    return id;
  } finally {
    db.close();
  }
}

export function reopenPhaseCommand({ projectDir = process.cwd(), phase } = {}) {
  const cfg = loadProjectConfig(projectDir);
  const res = withProjectLockOrQueue(projectDir, 'reopen-phase', phase, (db) => {
    const s = db.load();
    must(s?.version === 3 || s?.version === 4, `Unsupported run state version: ${s?.version}`);
    const out = reopenPhaseTransactional(db, s, cfg, phase, { source: 'operator', verifyGit: true });
    projection(s);
    try { writeTeamStatusSnapshot(s, db, summarizeOperationalState(s), cfg); } catch {}
    return { queued: false, runId: s.runId, ...out };
  });
  if (res.queued) {
    console.log(`Active controller detected; queued 'reopen-phase' for '${phase}': ${res.commandId}`);
    return res;
  }
  console.log(`Reopened run '${res.runId}' at phase '${res.phase}' (r${res.previousRevision} -> r${res.newRevision}, effective maxReviewRounds=${res.effectiveMaxReviewRounds}).`);
  console.log(`  Next stage: ${res.stage}${res.fastFix ? ' (Fast Fix)' : ' (Strategist PLAN)'}`);
  console.log(`  Candidate preserved: ${res.candidate}`);
  console.log(`  Phase base preserved: ${res.phaseBase}`);
  console.log(`  Recovered findings: ${res.findingsCount}`);
  console.log(`  SQLite backup: ${res.backupPath}`);
  if (res.archiveDir) console.log(`  Archived final artifacts: ${res.archiveDir}`);
  if (res.archivedJobKey) console.log(`  Archived final job: ${res.archivedJobKey}`);
  console.log(`\nNext step:\n  phaseherd resume`);
  return res;
}

export function syncPreviewCommand({ projectDir = process.cwd() } = {}) {
  const cfg = loadProjectConfig(projectDir);
  const res = withProjectLockOrQueue(projectDir, 'sync-preview', null, (db) => {
    const s = db.load();
    const approved = Array.isArray(s.phases) ? s.phases : [];
    must(approved.length > 0, 'No approved phases exist yet to publish to preview branch.');
    const latestApprovedSha = s.stage === 'COMPLETE' && s.final?.verdict === 'APPROVED'
      ? s.final.candidate
      : approved[approved.length - 1].sha;
    const saved = syncPreviewBranch(
      { ...s, candidate: latestApprovedSha },
      cfg,
      (ev, d) => {
        if (d?.branch) s.previewBranch = d.branch;
        if (d?.sha) s.previewSha = d.sha;
        db.save(s, ev, d);
      }
    );
    s.previewBranch = saved.branch;
    s.previewSha = saved.sha;
    db.save(s, 'preview-branch-synced', saved);
    return { queued: false, ...saved };
  });
  if (res.queued) {
    console.log(`Active controller detected; preview branch sync will run automatically on phase approval.`);
  } else if (res.error) {
    console.log(`Preview branch note: ${res.error}`);
  } else {
    console.log(`Preview branch '${res.branch}' synced to ${String(res.sha).slice(0, 8)} (approved phases only).`);
    console.log(`Inspect: git log --oneline ${res.branch} | Push preview: git push origin ${res.branch}`);
  }
  return res;
}

export function promoteMainCommand({ projectDir = process.cwd() } = {}) {
  const cfg = loadProjectConfig(projectDir);
  const res = withProjectLockOrQueue(projectDir, 'promote-main', null, (db) => {
    const s = db.load();
    const out = promotePreviewToMain(s, cfg, (ev, d) => db.save(s, ev, d));
    return { queued: false, ...out };
  });
  if (res.queued) {
    console.log(`Cannot promote while controller is actively running. Run 'phaseherd stop' first.`);
  } else {
    console.log(`Promoted '${res.fromBranch}' (${String(res.fromSha).slice(0, 8)}) into '${res.toBranch}' (${String(res.sha).slice(0, 8)}).`);
    console.log(`No automatic push was performed. Push manually when ready: git push origin ${res.toBranch}`);
  }
  return res;
}

export function previewStatusCommand({ projectDir = process.cwd() } = {}) {
  const cfg = loadProjectConfig(projectDir);
  const db = openCurrentStore(projectDir);
  try {
    const info = getPreviewBranchInfo(db.load(), cfg);
    console.log(JSON.stringify(info, null, 2));
    return info;
  } finally {
    db.close();
  }
}

export async function runDashboard({ projectDir = process.cwd() } = {}) {
  const cfg = loadProjectConfig(projectDir);
  const db = openCurrentStore(projectDir);
  await dashboard(db, cfg, projectDir);
}

export function planUpgrade({ projectDir = process.cwd(), installDir = null } = {}) {
  const currentVersion = packageVersion();
  const cfgPath = projectConfigPath(projectDir);
  const hasConfig = fs.existsSync(cfgPath);
  const stateRoot = projectStateRoot(projectDir);
  const hasState = fs.existsSync(stateRoot);
  return {
    currentVersion,
    installDir: installDir || PACKAGE_ROOT,
    preserves: {
      projectConfig: hasConfig ? cfgPath : null,
      stateDirectory: hasState ? stateRoot : null,
      worktrees: hasState ? path.join(stateRoot, 'runs') : null,
      profiles: path.join(globalStateRoot(), 'profiles.json'),
    },
    instructions: win
      ? 'To upgrade safely from a versioned GitHub release without losing config, SQLite DBs, worktrees, or checkpoints, re-run install/install.ps1 with the target version.'
      : 'To upgrade safely, replace the PhaseHerd installation directory with the new verified release archive. User configs, SQLite state, worktrees, and checkpoints live separately and are preserved.',
  };
}

export async function runUninstall({
  projectDir = process.cwd(),
  removeConfig = false,
  removeState = false,
  yes = false,
} = {}) {
  const cfgDir = path.join(projectDir, PROJECT_CONFIG_DIR);
  const stateDir = projectStateRoot(projectDir);
  const hasPointer = fs.existsSync(currentPointerPath(projectDir));

  if (hasPointer) {
    try {
      const db = openCurrentStore(projectDir);
      const s = db.load();
      db.close();
      if (s && s.stage !== 'COMPLETE' && !yes) {
        throw Error(`Active/incomplete run '${s.runId}' (stage: ${s.stage}) exists. Refusing to remove state without explicit confirmation (--yes).`);
      }
    } catch (e) {
      if (!yes) throw e;
    }
  }

  if ((removeConfig || removeState) && !yes) {
    if (!input.isTTY) {
      throw Error('Removing configuration or state non-interactively requires --yes.');
    }
    const rl = readline.createInterface({ input, output });
    try {
      const ans = (await rl.question('Confirm removal of selected PhaseHerd files (user source code is NEVER touched) [y/N]: ')).trim().toLowerCase();
      if (ans !== 'y' && ans !== 'yes') {
        console.log('Uninstall cancelled. Nothing was deleted.');
        return { removed: [] };
      }
    } finally {
      rl.close();
    }
  }

  const removed = [];
  if (removeConfig && fs.existsSync(cfgDir)) {
    fs.rmSync(cfgDir, { recursive: true, force: true });
    removed.push(cfgDir);
  }
  if (removeState && fs.existsSync(stateDir)) {
    fs.rmSync(stateDir, { recursive: true, force: true });
    removed.push(stateDir);
  }

  if (!removed.length) {
    console.log('No project source code or active work was removed.');
    console.log('Pass --remove-config and/or --remove-state (with confirmation) to remove PhaseHerd metadata.');
  } else {
    console.log('Removed PhaseHerd metadata (source code untouched):');
    removed.forEach((p) => console.log(`  - ${p}`));
  }
  return { removed };
}
