import fs from 'node:fs';
import path from 'node:path';
import { atomicWrite, clean, git, head, sleep } from './core.mjs';
import { herdrCall, herdrExec, listAgents, liveFor, ready, captureSessionId } from './herdr.mjs';
import { getProvider } from './providers/index.mjs';
import { loadProfiles, resolveRoleProfile } from './config.mjs';

const ROLE_LABELS = {
  lead: 'Tech Lead',
  strategist: 'Strategist',
  reviewer: 'Independent Reviewer',
  supervisor: 'Supervisor',
  worker: 'Worker',
};

export function initialAgents(s, cfg, profilesObj = loadProfiles()) {
  const mk = (roleId, cwd) => {
    const rc = cfg.roles[roleId];
    const adapter = getProvider(rc.provider);
    if (!adapter) throw Error(`Unknown provider '${rc.provider}' for role '${roleId}'`);
    const profile = resolveRoleProfile(rc, profilesObj);
    const launch = adapter.buildLaunchCommand({
      model: rc.model || null,
      effort: rc.effort || null,
    });
    const profileEnv = adapter.buildProfileEnv(profile);
    const label = `${ROLE_LABELS[roleId]} (${adapter.displayName}${rc.profile && rc.profile !== 'default' ? `:${rc.profile}` : ''})`;
    return {
      role: roleId,
      name: `${s.runId}-${roleId}`,
      label,
      cwd,
      provider: adapter.id,
      providerName: adapter.displayName,
      profileId: rc.profile || 'default',
      accountKey: adapter.accountKey(profile),
      expected: adapter.herdrAgentName,
      command: launch.command,
      model: rc.model || 'provider-configured-default',
      effort: launch.effortInfo.value,
      effortNote: launch.effortInfo.note || null,
      profileEnv,
      paneId: null,
      terminalId: null,
      provision: 'planned',
    };
  };
  return [
    mk('lead', s.project),
    mk('strategist', s.candidatePath),
    mk('reviewer', s.candidatePath),
    mk('supervisor', s.supervisorPath),
  ];
}

export function projection(s) {
  atomicWrite(path.join(s.stateDir, 'manifest.json'), {
    version: s.version,
    runId: s.runId,
    project: s.project,
    kit: s.kit,
    stateDir: s.stateDir,
    baseline: s.baseline,
    candidatePath: s.candidatePath,
    candidateBranch: s.candidateBranch,
    workspaceId: s.workspaceId,
    agents: s.agents.map((a) => ({
      role: a.role,
      name: a.name,
      label: a.label,
      provider: a.provider,
      providerName: a.providerName,
      profileId: a.profileId,
      model: a.model,
      effort: a.effort,
      cwd: a.cwd,
      branch: a.branch || null,
      provision: a.provision,
      liveStatus: a.liveStatus || null,
      sessionId: a.sessionId || null,
    })),
    rolesDir: path.join(s.kit, 'roles'),
    teamStatus: path.join(s.stateDir, 'team-status.json'),
    leadRequestsDir: path.join(s.stateDir, 'lead-requests'),
    leadResponsesDir: path.join(s.stateDir, 'lead-responses'),
  });
}

export function ensureTree(s, a, save) {
  if (fs.existsSync(a.cwd)) {
    if (git(a.cwd, 'rev-parse', '--is-inside-work-tree') !== 'true' || git(a.cwd, 'branch', '--show-current') !== a.branch) {
      throw Error(`Unexpected worktree state at ${a.cwd}`);
    }
    return;
  }
  save('worktree-intent', { path: a.cwd, branch: a.branch });
  git(s.project, 'worktree', 'add', '-b', a.branch, a.cwd, a.base || s.baseline);
  save('worktree-created', { path: a.cwd });
}

export async function provision(s, a, save, { rebind = false, rotate = false } = {}) {
  let list = listAgents();
  if (a.provision === 'rotation-intent') {
    rotate = true;
    rebind = true;
  }
  if (liveFor(a, list) && !rotate) return;
  if (rotate && a.provision !== 'rotation-intent') {
    a.provision = 'rotation-intent';
    save('rotation-intent', { agent: a.name });
  }
  const old = list.find((x) => x.pane_id === a.paneId);
  if (a.provision === 'intent' && !a.paneId) {
    throw Error(`Uncertain pane creation for ${a.label}; inspect manually to avoid duplicate sessions.`);
  }
  if (a.paneId && a.provision === 'started' && !rebind) {
    throw Error(`Session missing or changed for ${a.label}; request explicit rebind.`);
  }
  // Finish recognizing an already-created pane before applying retirement/rebind checks.
  if (a.paneId && a.provision === 'pane-created' && !rebind) {
    const l = list.find((x) => x.pane_id === a.paneId && x.agent === a.expected);
    if (l?.terminal_id) {
      if (l.name !== a.name) await renameAgentWithRetry(a.paneId, a.name);
      a.terminalId = l.terminal_id;
      captureSessionId(a, l);
      a.provision = 'started';
      delete a.reprofilePending;
      save('agent-recognized', { agent: a.name, sessionId: a.sessionId || null });
      projection(s);
      return;
    }
    throw Error(`Pane exists but startup is uncertain for ${a.label}; complete trust/sign-in then rebind if necessary.`);
  }
  if (old && !ready(old)) throw Error(`Old pane is not safely idle: ${a.label}`);
  if (a.paneId && old) {
    await renameAgentWithRetry(a.paneId, `${a.name}-retired-${Date.now()}`);
  }

  const envFlags = [
    '--env', `PHASEHERD_MANIFEST=${path.join(s.stateDir, 'manifest.json')}`,
    '--env', 'PYTHONUTF8=1',
    '--env', 'PYTHONIOENCODING=utf-8',
    '--env', 'LANG=en_US.UTF-8',
  ];
  for (const [k, v] of Object.entries(a.profileEnv || {})) {
    if (v != null && String(v).length > 0) envFlags.push('--env', `${k}=${v}`);
  }
  if (a.assignedProfile) envFlags.push('--env', `PHASEHERD_WORKER_PROFILE=${a.assignedProfile}`);
  if (a.role === 'worker' || a.role === 'strategist') {
    envFlags.push(
      '--env', `GIT_AUTHOR_NAME=${a.name}`,
      '--env', `GIT_AUTHOR_EMAIL=${a.name}@local.invalid`,
      '--env', `GIT_COMMITTER_NAME=${a.name}`,
      '--env', `GIT_COMMITTER_EMAIL=${a.name}@local.invalid`
    );
  }

  a.provision = 'intent';
  a.paneId = null;
  a.terminalId = null;
  save('pane-create-intent', { agent: a.name });

  let r;
  if (!s.workspaceId && a.role === 'lead') {
    r = herdrCall('workspace', 'create', '--cwd', a.cwd, '--label', `${path.basename(s.project)} ${s.runId}`, ...envFlags, '--focus');
    s.workspaceId = r.workspace.workspace_id;
    try { herdrExec('tab', 'rename', r.tab.tab_id, a.label); } catch {}
  } else {
    if (!s.workspaceId) throw Error('Missing workspace identity');
    r = herdrCall('tab', 'create', '--workspace', s.workspaceId, '--cwd', a.cwd, '--label', a.label, ...envFlags, '--no-focus');
  }

  a.paneId = r.root_pane.pane_id;
  a.tabId = r.tab.tab_id;
  a.provision = 'pane-created';
  save('pane-created', { agent: a.name, pane: a.paneId });
  projection(s);

  herdrExec('pane', 'run', a.paneId, resumeCommandOrDefault(a));

  // Startup may require manual user trust/auth. Never auto-approve permissions.
  for (let i = 0; i < 30; i++) {
    list = listAgents();
    const l = list.find((x) => x.pane_id === a.paneId && x.agent === a.expected);
    if (l?.terminal_id) {
      if (l.name !== a.name) await renameAgentWithRetry(a.paneId, a.name);
      a.terminalId = l.terminal_id;
      captureSessionId(a, l);
      a.provision = 'started';
      delete a.reprofilePending;
      save('agent-recognized', { agent: a.name, sessionId: a.sessionId || null });
      projection(s);
      return;
    }
    await sleep(1000);
  }
  throw Error(`Agent not recognized by Herdr: ${a.label}; complete startup/trust prompts manually.`);
}

async function renameAgentWithRetry(paneId, newName) {
  let lastErr;
  for (let i = 0; i < 4; i++) {
    try {
      return herdrExec('agent', 'rename', paneId, newName);
    } catch (e) {
      lastErr = e;
      await sleep(750);
    }
  }
  throw lastErr;
}

export function resumeCommandOrDefault(a) {
  if (a.sessionId) {
    const adapter = getProvider(a.provider);
    if (adapter && typeof adapter.buildResumeCommand === 'function') {
      const resumed = adapter.buildResumeCommand({
        model: a.model === 'provider-configured-default' ? null : a.model,
        effort: a.effort === 'provider-default' ? null : a.effort,
        variant: a.variant || null,
        sessionId: a.sessionId,
      });
      if (resumed?.command) return resumed.command;
    }
  }
  return a.command;
}

export async function createWorker(s, cfg, profileId, save) {
  const wp = cfg.workerProfiles.find((x) => x.id === profileId);
  if (!wp) throw Error(`Unknown worker profile: ${profileId}`);
  const adapter = getProvider(wp.provider || 'opencode');
  if (!adapter) throw Error(`Unknown worker provider: ${wp.provider}`);
  const count = s.agents.filter((a) => a.role === 'worker' && !a.escalatedFrom).length;
  if (count >= cfg.maxWorkers) throw Error('Worker slot cap reached.');
  const n = count + 1;
  const suffix = `w${String(n).padStart(2, '0')}`;
  const mode = wp.mode === 'headless' && adapter.capabilities.headlessMode ? 'headless' : 'tui';
  const effort = mode === 'headless'
    ? adapter.resolveReasoningEffort(wp.variant || wp.effort || null, null, { mode: 'headless' })
    : adapter.resolveReasoningEffort(wp.variant || wp.effort || null, null, { mode: 'tui' });
  const launch = mode === 'headless'
    ? { command: `opencode run --model ${wp.model}${effort.applied ? ` --variant ${effort.flagValue}` : ''}` }
    : adapter.buildLaunchCommand({
        model: wp.model,
        effort: wp.effort || null,
        variant: wp.variant || null,
      });
  const a = {
    role: 'worker',
    name: `${s.runId}-${suffix}`,
    label: `${adapter.displayName} ${suffix}${mode === 'headless' ? ' (headless)' : ''}`,
    provider: adapter.id,
    providerName: adapter.displayName,
    profileId: wp.id,
    accountKey: adapter.accountKey({}),
    expected: adapter.herdrAgentName,
    model: wp.model,
    variant: wp.variant || null,
    mode,
    effort: effort.value,
    effortNote: effort.note || null,
    assignedProfile: wp.id,
    command: launch.command,
    profileEnv: {},
    cwd: path.join(s.stateDir, 'worktrees', suffix),
    branch: `phaseherd/${s.runId}/${suffix}`,
    base: head(s.candidatePath),
    paneId: null,
    terminalId: null,
    provision: mode === 'headless' ? 'headless' : 'planned',
  };
  s.agents.push(a);
  save('worker-allocated', { agent: a.name, profile: profileId, mode });
  projection(s);
  ensureTree(s, a, save);
  if (mode !== 'headless') {
    await provision(s, a, save);
  }
  return a;
}

export async function createEscalationAgent(s, cfg, sourceAgent, targetRole = 'strategist', save, profilesObj = loadProfiles()) {
  const rc = cfg.roles[targetRole] || cfg.roles.lead;
  const adapter = getProvider(rc.provider);
  if (!adapter || !adapter.isPrimary) throw Error(`Cannot escalate to non-primary provider '${rc.provider}'`);
  const profile = resolveRoleProfile(rc, profilesObj);
  const launch = adapter.buildLaunchCommand({ model: rc.model || null, effort: 'high' });
  const suffix = `esc-${Date.now().toString(36)}`;
  const a = {
    role: 'worker',
    escalatedFrom: sourceAgent.name,
    name: `${s.runId}-${suffix}`,
    label: `Escalated Worker (${adapter.displayName})`,
    provider: adapter.id,
    providerName: adapter.displayName,
    profileId: rc.profile || 'default',
    accountKey: adapter.accountKey(profile),
    expected: adapter.herdrAgentName,
    mode: 'tui',
    model: rc.model || 'provider-configured-default',
    effort: launch.effortInfo.value,
    effortNote: launch.effortInfo.note || null,
    assignedProfile: null,
    command: launch.command,
    profileEnv: adapter.buildProfileEnv(profile),
    cwd: sourceAgent.cwd,
    branch: sourceAgent.branch,
    base: sourceAgent.base,
    paneId: null,
    terminalId: null,
    provision: 'planned',
  };
  s.agents.push(a);
  save('escalation-agent-allocated', { agent: a.name, provider: adapter.id, from: sourceAgent.name });
  projection(s);
  await provision(s, a, save);
  return a;
}

export async function reprofileWorker(s, a, cfg, profileId, save) {
  const wp = cfg.workerProfiles.find((x) => x.id === profileId);
  if (!wp) throw Error(`Unknown worker profile: ${profileId}`);
  const adapter = getProvider(wp.provider || 'opencode');
  if (!adapter) throw Error(`Unknown worker provider: ${wp.provider}`);
  const l = liveFor(a, listAgents());
  if (!ready(l) || !clean(a.cwd) || git(a.cwd, 'branch', '--show-current') !== a.branch) {
    throw Error('Cannot reprofile a non-idle or dirty worker');
  }
  const launch = adapter.buildLaunchCommand({
    model: wp.model,
    effort: wp.effort || null,
    variant: wp.variant || null,
  });
  const old = { model: a.model, effort: a.effort, profile: a.assignedProfile };
  a.provider = adapter.id;
  a.providerName = adapter.displayName;
  a.model = wp.model;
  a.effort = launch.effortInfo.value;
  a.effortNote = launch.effortInfo.note || null;
  a.assignedProfile = wp.id;
  a.profileId = wp.id;
  a.command = launch.command;
  a.contextPercent = null;
  a.contextCheckedAt = 0;
  a.provision = 'rotation-intent';
  a.reprofilePending = { old, target: profileId };
  save('worker-reprofile-intent', { agent: a.name, old, profile: profileId });
  projection(s);
  await provision(s, a, save, { rebind: true, rotate: true });
  save('worker-reprofiled', { agent: a.name, profile: profileId });
  return a;
}
