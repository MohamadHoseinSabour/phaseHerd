import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { clean, git, head, must, normalizePathCmp } from './core.mjs';
import { buildFastFixPlan, overlap, phasePlan, shaOK } from './plan.mjs';

export function effectiveMaxReviewRounds(s, cfg, phase = phaseId(s)) {
  const override = Number.isInteger(s?.reviewLimitOverride) && s.reviewLimitOverride >= 1 && s.reviewLimitOverride <= 6
    ? s.reviewLimitOverride
    : null;
  const base = override ?? (Number.isInteger(cfg?.maxReviewRounds) ? cfg.maxReviewRounds : 3);
  const extra = phase ? Math.max(0, Number(s?.reviewRoundExtensions?.[phase]) || 0) : 0;
  return base + extra;
}

export function findLatestReviewRejection(s, targetPhase) {
  const history = Array.isArray(s?.reviewHistory) ? s.reviewHistory : [];
  for (let i = history.length - 1; i >= 0; i--) {
    const entry = history[i];
    if (
      entry &&
      entry.phase === targetPhase &&
      entry.report?.status === 'CHANGES_REQUIRED' &&
      Array.isArray(entry.report?.findings) &&
      entry.report.findings.length > 0
    ) {
      const jobId =
        entry.report.jobId ||
        (entry.slice
          ? `p-${targetPhase}-r${entry.revision}-slice-${entry.slice}`
          : `p-${targetPhase}-r${entry.revision}-review`);
      return { entry, index: i, jobId };
    }
  }
  return null;
}

export function validateReopenPhase(s, cfg, targetPhase, { verifyGit = true } = {}) {
  must(s && typeof s === 'object', 'Missing run state');
  must(typeof targetPhase === 'string' && targetPhase.trim().length > 0, 'Target phase ID is required');
  const phase = targetPhase.trim();

  must(
    !(s.stage === 'COMPLETE' && s.final?.verdict === 'APPROVED'),
    'Cannot reopen an APPROVED completed run'
  );
  const allowedStages = ['COMPLETE', 'BLOCKED', 'REVIEW_LIMIT'];
  must(
    allowedStages.includes(s.stage),
    `Cannot reopen phase from stage '${s.stage}'. Allowed stages: COMPLETE (NOT APPROVED), BLOCKED, REVIEW_LIMIT.`
  );
  if (s.stage === 'COMPLETE') {
    must(
      s.final?.verdict === 'NOT APPROVED',
      `Only a COMPLETE run with verdict 'NOT APPROVED' can be reopened (found '${s.final?.verdict || 'unknown'}')`
    );
  }
  must(!s.mergeIntent, 'Pending merge intent exists; resolve it before reopening');

  const curPhase = s.roadmap?.[s.phaseIndex];
  must(
    curPhase && curPhase.id === phase,
    `Requested phase '${phase}' does not match current phase '${curPhase?.id || 'none'}'`
  );
  must(
    !(s.phases || []).some((p) => p.id === phase),
    `Phase '${phase}' is already approved and preserved; refusing to reopen`
  );
  must(Number.isInteger(s.revision) && s.revision >= 1, `Invalid current revision: ${s.revision}`);
  must(shaOK(s.candidate), `Invalid integration candidate SHA: ${s.candidate}`);
  must(shaOK(s.phaseBase), `Invalid phase base SHA: ${s.phaseBase}`);

  if (s.stage === 'COMPLETE' && s.final?.candidate) {
    must(
      s.final.candidate === s.candidate,
      `Final report candidate (${s.final.candidate.slice(0, 12)}) does not match state candidate (${s.candidate.slice(0, 12)})`
    );
  }

  if (verifyGit) {
    must(s.candidatePath && fs.existsSync(s.candidatePath), `Candidate worktree missing: ${s.candidatePath}`);
    must(
      git(s.candidatePath, 'branch', '--show-current') === s.candidateBranch,
      `Candidate worktree branch mismatch (expected ${s.candidateBranch})`
    );
    must(clean(s.candidatePath), 'Candidate worktree is dirty; preserve and inspect before reopening');
    const actualHead = head(s.candidatePath);
    must(
      actualHead === s.candidate,
      `Candidate worktree HEAD (${actualHead.slice(0, 12)}) does not match state candidate (${s.candidate.slice(0, 12)})`
    );
    try {
      git(s.candidatePath, 'merge-base', '--is-ancestor', s.phaseBase, s.candidate);
    } catch {
      throw Error(`Phase base (${s.phaseBase.slice(0, 12)}) is not an ancestor of candidate (${s.candidate.slice(0, 12)})`);
    }
  }

  const found = findLatestReviewRejection(s, phase);
  must(found, `No CHANGES_REQUIRED review findings found for phase '${phase}'`);
  must(
    found.entry.sha === s.candidate,
    `Latest review SHA (${String(found.entry.sha || '').slice(0, 12)}) does not match current integration candidate (${s.candidate.slice(0, 12)})`
  );

  const findings = structuredClone(found.entry.report.findings);
  const previousRevision = s.revision;
  const nextRevision = previousRevision + 1;
  const baseMax = Number.isInteger(cfg?.maxReviewRounds) ? cfg.maxReviewRounds : 3;
  const currentExtra = Math.max(0, Number(s.reviewRoundExtensions?.[phase]) || 0);
  const nextExtra = Math.max(currentExtra, nextRevision - baseMax);
  const effectiveMax = baseMax + nextExtra;
  const fastPlan = cfg?.fastFixEnabled !== false ? buildFastFixPlan(findings, cfg, nextRevision) : null;
  const nextStage = fastPlan ? 'WORK' : 'PLAN';

  return {
    phase,
    curPhase,
    latestReview: found.entry,
    latestReviewJobId: found.jobId,
    findings,
    previousStage: s.stage,
    previousVerdict: s.final?.verdict || null,
    previousRevision,
    nextRevision,
    nextExtra,
    effectiveMax,
    fastPlan,
    nextStage,
  };
}

function uniqueBackupLabel(stateDir, baseLabel) {
  const ckptDir = path.join(stateDir, 'checkpoints');
  let label = baseLabel;
  let n = 1;
  while (fs.existsSync(path.join(ckptDir, `${label}.sqlite`))) {
    n++;
    label = `${baseLabel}-${n}`;
  }
  return label;
}

function verifySqliteQuickCheck(filePath) {
  must(fs.existsSync(filePath), `Backup file missing: ${filePath}`);
  let checkDb;
  try {
    checkDb = new DatabaseSync(filePath, { readOnly: true });
    const q = checkDb.prepare('PRAGMA quick_check').get();
    must(Object.values(q)[0] === 'ok', `SQLite backup integrity check failed: ${filePath}`);
  } finally {
    checkDb?.close();
  }
}

function uniqueArchiveDir(stateDir, baseId) {
  let id = baseId;
  let n = 1;
  while (fs.existsSync(path.join(stateDir, 'archive', id))) {
    n++;
    id = `${baseId}-${n}`;
  }
  return { id, dir: path.join(stateDir, 'archive', id) };
}

function findActiveFinalJobKeys(s) {
  const keys = [];
  for (const [k, j] of Object.entries(s.jobs || {})) {
    if (j && j.kind === 'final' && j.status !== 'superseded') {
      keys.push(k);
    }
  }
  return keys;
}

function uniqueSupersededFinalKey(s, base = 'final-superseded') {
  let n = 1;
  while (s.jobs?.[`${base}-${n}`]) n++;
  return `${base}-${n}`;
}

function moveFileWithRollback(src, dest, rollbackPairs) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  try {
    fs.renameSync(src, dest);
  } catch (e) {
    if (e.code !== 'EXDEV') throw e;
    fs.copyFileSync(src, dest);
    const sStat = fs.statSync(src);
    const dStat = fs.statSync(dest);
    must(sStat.size === dStat.size, `Archive copy size mismatch for ${src}`);
    fs.unlinkSync(src);
  }
  rollbackPairs.push({ from: src, to: dest });
}

function listFinalArtifactNames(stateDir) {
  const out = [];
  const reportsDir = path.join(stateDir, 'reports');
  if (fs.existsSync(reportsDir)) {
    for (const name of fs.readdirSync(reportsDir)) {
      if (/^final(-r\d+)?-a\d+\.json$/i.test(name)) out.push(`reports/${name}`);
    }
  }
  return out;
}

// Transactionally reopen an unsuccessful COMPLETE (NOT APPROVED), BLOCKED, or REVIEW_LIMIT
// run at its current phase without discarding approved phases, commits, worktrees, or reports.
export function reopenPhaseTransactional(store, s, cfg, targetPhase, { source = 'operator', verifyGit = true } = {}) {
  const plan = validateReopenPhase(s, cfg, targetPhase, { verifyGit });
  const backupLabel = uniqueBackupLabel(
    s.stateDir,
    `before-reopen-${plan.phase}-r${plan.previousRevision}-seq${s.seq || 0}`
  );
  const backupPath = store.backup(backupLabel);
  verifySqliteQuickCheck(backupPath);

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const { id: archiveId, dir: archiveDir } = uniqueArchiveDir(
    s.stateDir,
    `reopen-${plan.phase}-r${plan.previousRevision}-${stamp}`
  );

  const rollbackPairs = [];
  const movedFiles = [];
  const finalJobKeys = findActiveFinalJobKeys(s);
  const hasFinalEvidence =
    Boolean(s.final) ||
    finalJobKeys.length > 0 ||
    fs.existsSync(path.join(s.stateDir, 'final.json')) ||
    fs.existsSync(path.join(s.stateDir, 'final-report.html'));
  const previousStateSnapshot = structuredClone(s);

  try {
    if (hasFinalEvidence) {
      for (const name of ['final.json', 'final-report.html']) {
        const src = path.join(s.stateDir, name);
        if (fs.existsSync(src)) {
          moveFileWithRollback(src, path.join(archiveDir, name), rollbackPairs);
          movedFiles.push(name);
        }
      }
    }

    const archivedJobKeys = [];
    if (finalJobKeys.length > 0) {
      for (const key of finalJobKeys) {
        const oldJob = s.jobs[key];
        const archivedKey = uniqueSupersededFinalKey(s);
        oldJob.originalId = oldJob.originalId || key;
        oldJob.status = 'superseded';
        oldJob.supersededBy = archiveId;
        oldJob.supersededAt = Date.now();
        s.jobs[archivedKey] = oldJob;
        delete s.jobs[key];
        archivedJobKeys.push(archivedKey);
      }
    }

    const preservedFinal = hasFinalEvidence
      ? {
          archivedAt: new Date().toISOString(),
          archiveId,
          archiveDir: movedFiles.length ? archiveDir : null,
          reason: `reopen-phase:${plan.phase}`,
          previousStage: plan.previousStage,
          verdict: s.final?.verdict || null,
          candidate: s.final?.candidate || s.candidate,
          archivedJobKey: archivedJobKeys[0] || null,
          archivedJobKeys,
          movedFiles,
          preservedReports: listFinalArtifactNames(s.stateDir),
          final: s.final || null,
        }
      : null;

    if (preservedFinal) {
      s.finalHistory ??= [];
      s.finalHistory.push(preservedFinal);
    }
    delete s.final;

    s.revision = plan.nextRevision;
    s.reviewRoundExtensions ??= {};
    s.reviewRoundExtensions[plan.phase] = plan.nextExtra;
    s.findings = plan.findings;
    delete s.currentReview;
    delete s.reviewLimit;
    delete s.replan;
    delete s.replanRequest;
    s.paused = null;
    s.manualPause = false;

    if (plan.fastPlan) {
      const prefix = `p-${plan.phase}-r${s.revision}`;
      s.batch = {
        workerCount: plan.fastPlan.workerCount,
        tasks: plan.fastPlan.tasks.map((t) => ({
          ...t,
          jobId: `${prefix}-task-${t.id}`,
          integrated: false,
        })),
      };
    } else {
      delete s.batch;
    }

    s.stage = plan.nextStage;
    const reopenEntry = {
      number: (s.reopenHistory?.length || 0) + 1,
      at: new Date().toISOString(),
      phase: plan.phase,
      previousStage: plan.previousStage,
      previousVerdict: plan.previousVerdict,
      previousRevision: plan.previousRevision,
      newRevision: s.revision,
      effectiveMaxReviewRounds: plan.effectiveMax,
      candidate: s.candidate,
      phaseBase: s.phaseBase,
      sourceReviewJob: plan.latestReviewJobId,
      sourceReviewSha: plan.latestReview.sha,
      findingsCount: plan.findings.length,
      stage: s.stage,
      fastFix: Boolean(plan.fastPlan),
      backupPath,
      archiveDir: movedFiles.length ? archiveDir : null,
      archivedJobKey: archivedJobKeys[0] || null,
      source,
    };
    s.reopenHistory ??= [];
    s.reopenHistory.push(reopenEntry);

    store.save(s, 'phase-reopened', {
      phase: plan.phase,
      previousStage: plan.previousStage,
      previousRevision: plan.previousRevision,
      newRevision: s.revision,
      effectiveMaxReviewRounds: plan.effectiveMax,
      candidate: s.candidate,
      stage: s.stage,
      fastFix: Boolean(plan.fastPlan),
      backupPath,
      archivedJobKey: archivedJobKeys[0] || null,
    });

    return reopenEntry;
  } catch (err) {
    // Restore in-memory state and roll back moved files if persistence fails.
    for (const pair of rollbackPairs.reverse()) {
      try {
        if (fs.existsSync(pair.to) && !fs.existsSync(pair.from)) {
          fs.renameSync(pair.to, pair.from);
        }
      } catch {}
    }
    try {
      if (movedFiles.length && fs.existsSync(archiveDir) && fs.readdirSync(archiveDir).length === 0) {
        fs.rmdirSync(archiveDir);
      }
    } catch {}
    for (const key of Object.keys(s)) delete s[key];
    Object.assign(s, previousStateSnapshot);
    throw err;
  }
}

export function recoveryLimit(cfg) {
  return cfg.maxScopeReplansPerPhase ?? 2;
}
const phaseId = (s) => s.roadmap?.[s.phaseIndex]?.id;
const sameTree = (a, b) => a?.cwd && b?.cwd && normalizePathCmp(a.cwd) === normalizePathCmp(b.cwd);
export const sameWorktree = sameTree;

const PROTECTED_RE = /protected path|\.phaseherd|herdr-team(-v3)?/i;
const SCOPE_ISSUE_RE = /beyond (?:the )?(?:declared |allowed )?scope|outside (?:the )?(?:declared |allowed )?scope|requires? (?:changes?|edits?|files?|modifications?) outside|missing (?:from|in) (?:the )?(?:assigned |declared )?scope/i;
const ENV_RE = /docker|postgres(?:ql)?|database (?:is )?(?:down|unavailable)|econnrefused|license|font file|missing binary|not installed|executable not found/i;
const QUOTA_RE = /quota|rate limit|429|reserve buffer|insufficient.*remaining|credit/i;
const PERM_RE = /permission prompt|human approval|manual approval|unauthorized|trust prompt|sign[- ]?in required|authentication required|auth required/i;
const PROVIDER_RE = /provider.*(?:error|timeout|unavailable|failed)|server error|502|503|504|network error|connection reset|session missing|terminal identity/i;

export function countReplansUsed(s, phase = phaseId(s)) {
  if (!phase) return 0;
  return (s.replanHistory || []).filter((x) => x.phase === phase).length;
}

export function canRequestScopeReplan(s, cfg) {
  return countReplansUsed(s, phaseId(s)) < recoveryLimit(cfg);
}

// Classify why a job is blocked so recovery, CLI status, and the dashboard can
// distinguish actionable scope defects from quota, environment, or approval gates.
export function classifyBlocker(j, report = null, protectedPaths = []) {
  if (!j) return { kind: 'unknown', label: 'Unknown', autoRecoverable: false, suggestedAction: null };
  const issue = String(j.issue || '');
  const summary = String(report?.summary || '');
  const text = `${issue}\n${summary}`;

  if (PROTECTED_RE.test(issue) || (Array.isArray(report?.blocker?.requiredPaths) && report.blocker.requiredPaths.some((p) => typeof p === 'string' && overlap([p], protectedPaths)))) {
    return { kind: 'protected_path', label: 'Protected path violation', autoRecoverable: false, suggestedAction: 'manual' };
  }
  if (j.issueKind === 'session' || /session missing|terminal identity/i.test(issue)) {
    return { kind: 'session', label: 'Agent session missing or changed', autoRecoverable: true, suggestedAction: 'recover-agents' };
  }
  if (j.issueKind === 'uncertain' || /delivery uncertain/i.test(issue)) {
    return { kind: 'uncertain_side_effect', label: 'Uncertain dispatch delivery', autoRecoverable: false, suggestedAction: 'manual' };
  }
  if (j.issueKind === 'timeout' || /exceeded timeout/i.test(issue)) {
    return { kind: 'timeout', label: 'Job timed out', autoRecoverable: false, suggestedAction: 'retry' };
  }
  if (QUOTA_RE.test(text)) {
    return { kind: 'quota', label: 'Account quota/rate limit', autoRecoverable: false, suggestedAction: 'wait' };
  }
  if (PERM_RE.test(text)) {
    return { kind: 'human_approval', label: 'Human authorization required', autoRecoverable: false, suggestedAction: 'manual' };
  }
  if (ENV_RE.test(text)) {
    return { kind: 'environment', label: 'External environment prerequisite missing', autoRecoverable: false, suggestedAction: 'manual' };
  }
  if (report?.status === 'BLOCKED' && report?.blocker?.kind === 'scope') {
    return { kind: 'scope', label: 'Incomplete task scope', autoRecoverable: true, suggestedAction: 'replan-task' };
  }
  if (report?.status === 'BLOCKED' && report?.blocker?.kind === 'dependency') {
    return { kind: 'dependency', label: 'Missing task dependency', autoRecoverable: true, suggestedAction: 'replan-task' };
  }
  if (report?.status === 'BLOCKED' && report?.blocker?.kind === 'environment') {
    return { kind: 'environment', label: 'External environment prerequisite missing', autoRecoverable: false, suggestedAction: 'manual' };
  }
  if (/^Invalid report\/evidence: Worker changed files beyond (?:declared )?scope/i.test(issue) || (j.kind === 'worker' && SCOPE_ISSUE_RE.test(text))) {
    return { kind: 'scope', label: 'Incomplete task scope', autoRecoverable: true, suggestedAction: 'replan-task' };
  }
  if (j.issueKind === 'invalid') {
    return { kind: 'invalid_evidence', label: 'Invalid report or Git evidence', autoRecoverable: false, suggestedAction: 'retry' };
  }
  if (j.issueKind === 'idle') {
    return { kind: 'idle_no_report', label: 'Agent idle without completion report', autoRecoverable: true, suggestedAction: 'retry' };
  }
  if (PROVIDER_RE.test(text)) {
    return { kind: 'provider_failure', label: 'Provider or network failure', autoRecoverable: false, suggestedAction: 'retry' };
  }
  return { kind: 'unknown', label: 'Needs inspection', autoRecoverable: false, suggestedAction: 'manual' };
}

export function detectScopeConflict(j, report = null, protectedPaths = []) {
  if (!j || j.kind !== 'worker') return false;
  const info = classifyBlocker(j, report, protectedPaths);
  return info.kind === 'scope' || info.kind === 'dependency';
}

const OP_LABELS = {
  running: { en: 'Running', fa: 'در حال اجرا' },
  pausing: { en: 'Pausing', fa: 'در حال مکث' },
  paused: { en: 'Paused', fa: 'متوقف موقت' },
  stopping: { en: 'Stopping', fa: 'در حال توقف کامل' },
  stopped: { en: 'Stopped', fa: 'متوقف شده' },
  restoring_agents: { en: 'Restoring agents', fa: 'در حال بازیابی ایجنت‌ها' },
  waiting_quota: { en: 'Waiting for quota', fa: 'در انتظار سهمیه' },
  waiting_provider: { en: 'Waiting for provider', fa: 'در انتظار سرویس‌دهنده' },
  waiting_environment: { en: 'Waiting for environment', fa: 'در انتظار پیش‌نیاز محیطی (مثل Docker/PostgreSQL)' },
  recovering_failure: { en: 'Recovering from failure', fa: 'در حال بازیابی خطا' },
  waiting_authorization: { en: 'Waiting for user authorization', fa: 'در انتظار تأیید کاربر' },
  reviewing: { en: 'Reviewing', fa: 'در حال بازبینی مستقل' },
  completed: { en: 'Completed successfully', fa: 'با موفقیت تکمیل شده' },
};

function makeOpState(code, reason, { recoverable = true, stillExecuting = [], extra = null } = {}) {
  const lbl = OP_LABELS[code] || OP_LABELS.running;
  return {
    code,
    label: lbl.en,
    labelFa: lbl.fa,
    reason: reason || lbl.en,
    recoverable,
    ...(stillExecuting.length ? { stillExecuting } : {}),
    ...(extra ? { detail: extra } : {}),
  };
}

// Unified 12-state operational lifecycle model for dashboard, CLI, and Tech Lead reporting.
// Never reports 'completed' when a run is unfinished or NOT APPROVED.
export function summarizeOperationalState(s) {
  const paused = s.paused || null;
  const cs = s.controlStatus || null;
  const stillExecuting = Array.isArray(cs?.stillExecuting) ? cs.stillExecuting : [];
  const pendingAuths = (s.pendingAuthorizations || []).filter((p) => p.status === 'pending');

  if (s.stage === 'COMPLETE') {
    if (s.final?.verdict === 'APPROVED') {
      return makeOpState('completed', 'APPROVED', { recoverable: false });
    }
    return makeOpState(
      'waiting_authorization',
      `NOT APPROVED at ${phaseId(s) || 'current phase'} r${s.revision ?? '?'} (recoverable; reopen phase to continue)`,
      { recoverable: true, extra: { verdict: s.final?.verdict || 'NOT APPROVED' } }
    );
  }
  if (s.stopRequested) {
    if (cs?.requested === 'stop' && !cs.completed) {
      return makeOpState('stopping', `Waiting for agents to stop: ${stillExecuting.join(', ') || 'draining'}`, { recoverable: true, stillExecuting });
    }
    return makeOpState('stopped', paused || 'Stopped safely; recoverable state preserved', { recoverable: true, stillExecuting });
  }
  if (s.manualPause) {
    if (cs?.requested === 'pause' && !cs.completed) {
      return makeOpState('pausing', `Waiting for agents to drain: ${stillExecuting.join(', ') || 'draining'}`, { recoverable: true, stillExecuting });
    }
    return makeOpState('paused', paused || 'Paused by user; resume whenever ready', { recoverable: true, stillExecuting });
  }
  if (s.reconciling) {
    return makeOpState('restoring_agents', 'Reconciling Herdr workspaces, panes, sessions, and worktrees', { recoverable: true });
  }
  if (s.quotaState?.status === 'exhausted' || (paused && /quota|reserve buffer/i.test(paused))) {
    const blocked = s.quotaState?.blockedAccounts || [];
    const reason = blocked.length
      ? blocked.map((b) => `${b.name}${b.resetAt ? ` (reset ${b.resetAt})` : ''}`).join('; ')
      : (paused || 'Required account quota exhausted or below threshold');
    return makeOpState('waiting_quota', reason, { recoverable: true, extra: s.quotaState || null });
  }
  if (s.providerBackoff?.until && Date.now() < s.providerBackoff.until) {
    return makeOpState(
      'waiting_provider',
      s.providerBackoff.reason || `Provider backoff until ${new Date(s.providerBackoff.until).toISOString()}`,
      { recoverable: true, extra: s.providerBackoff }
    );
  }
  if (s.stage === 'REVIEW_LIMIT' || s.stage === 'BLOCKED' || s.stage === 'INTRO' || pendingAuths.length > 0) {
    const reason = pendingAuths.length
      ? pendingAuths[0].question
      : (paused || (s.stage === 'REVIEW_LIMIT'
          ? `Review round limit reached for ${phaseId(s) || 'current phase'}`
          : s.stage === 'INTRO'
            ? 'Waiting for requirements and project approval via Tech Lead'
            : 'Waiting for owner authorization to continue'));
    return makeOpState('waiting_authorization', reason, { recoverable: true });
  }
  if (s.stage === 'RECOVERY_PLAN' || s.replanRequest || s.mergeIntent) {
    return makeOpState('recovering_failure', paused || (s.mergeIntent ? `Recovering merge for ${s.mergeIntent.job}` : 'Strategist replanning unfinished tasks'), { recoverable: true });
  }
  const jobs = Object.values(s.jobs || {});
  const activeJobs = jobs.filter((j) => ['intent', 'sent'].includes(j.status));
  const auxBusy = activeJobs.filter((j) => ['supervise', 'advice'].includes(j.kind));
  const troubled = activeJobs.filter((j) => j.issue && !['supervise', 'advice', 'owner-brief'].includes(j.kind));
  if (troubled.some((j) => j.issueKind === 'session')) {
    return makeOpState('restoring_agents', troubled.find((j) => j.issueKind === 'session').issue, { recoverable: true });
  }
  if (troubled.some((j) => classifyBlocker(j, null, s.protectedPaths || []).kind === 'human_approval' || classifyBlocker(j, null, s.protectedPaths || []).kind === 'protected_path')) {
    const t = troubled.find((j) => ['human_approval', 'protected_path'].includes(classifyBlocker(j, null, s.protectedPaths || []).kind));
    return makeOpState('waiting_authorization', t.issue, { recoverable: true });
  }
  if (troubled.some((j) => classifyBlocker(j, null, s.protectedPaths || []).kind === 'environment')) {
    const t = troubled.find((j) => classifyBlocker(j, null, s.protectedPaths || []).kind === 'environment');
    return makeOpState('waiting_environment', t.issue, { recoverable: true });
  }
  if (troubled.some((j) => j.issueKind === 'provider_cooldown' || classifyBlocker(j, null, s.protectedPaths || []).kind === 'provider_failure')) {
    const t = troubled.find((j) => j.issueKind === 'provider_cooldown' || classifyBlocker(j, null, s.protectedPaths || []).kind === 'provider_failure');
    return makeOpState('waiting_provider', t.issue, { recoverable: true });
  }
  if (auxBusy.length > 0 || troubled.length > 0) {
    const reason = auxBusy.length ? `Autonomous escalation active (${auxBusy[0].id})` : `${troubled[0].id}: ${troubled[0].issue}`;
    return makeOpState('recovering_failure', reason, { recoverable: true });
  }
  if (paused && PERM_RE.test(paused)) {
    return makeOpState('waiting_authorization', paused, { recoverable: true });
  }
  if (paused && PROVIDER_RE.test(paused)) {
    return makeOpState('waiting_provider', paused, { recoverable: true });
  }
  if (s.stage === 'REVIEW_PREP' || s.stage === 'REVIEW_SLICES' || s.stage === 'REVIEW') {
    return makeOpState('reviewing', paused || `Independent review (${s.stage})`, { recoverable: true });
  }
  if (s.stage === 'PROVISION') {
    return makeOpState('restoring_agents', 'Provisioning and verifying development team', { recoverable: true });
  }
  return makeOpState('running', paused || `Stage ${s.stage}`, { recoverable: true });
}

// Produce an accurate high-level status classification that separates the true
// project state/blocker from transient Lead consultation notices.
export function summarizeRunStatus(s) {
  const paused = s.paused || null;
  const leadAttention = s.leadAttention || null;
  const jobs = Object.values(s.jobs || {});
  const activeJobs = jobs.filter((j) => ['intent', 'sent'].includes(j.status));
  const troubled = activeJobs.filter((j) => j.issue && !['supervise', 'advice', 'owner-brief'].includes(j.kind));
  const auxBusy = activeJobs.filter((j) => ['supervise', 'advice'].includes(j.kind));
  const replansUsed = countReplansUsed(s);
  const operationalState = summarizeOperationalState(s);
  const common = {
    projectBlocker: paused,
    leadAttention,
    activeReplan: s.replanRequest || s.replan || null,
    replansUsed,
    operationalState,
  };

  if (s.stage === 'COMPLETE') {
    if (s.final?.verdict === 'NOT APPROVED') {
      return {
        code: 'complete_not_approved',
        label: 'Completed (NOT APPROVED — recoverable)',
        reason: `NOT APPROVED at ${phaseId(s) || 'current phase'} r${s.revision ?? '?'}; run recover reopen-phase ${phaseId(s) || '<phase>'}`,
        ...common,
      };
    }
    return { code: 'complete', label: 'Completed', reason: s.final?.verdict || 'COMPLETE', ...common };
  }
  if (s.stage === 'REVIEW_LIMIT') {
    return {
      code: 'waiting_authorization',
      label: 'Waiting for review-round authorization',
      reason: paused || `Review round limit reached for ${phaseId(s) || 'current phase'} (${s.revision ?? '?'}/${s.reviewLimit?.maxReviewRounds ?? '?'})`,
      ...common,
    };
  }
  if (s.manualPause) {
    return { code: 'waiting_authorization', label: 'Waiting for user authorization', reason: paused || 'Manual pause active', ...common };
  }
  if (paused && /quota|reserve buffer/i.test(paused)) {
    return { code: 'waiting_quota', label: 'Waiting for account quota', reason: paused, ...common };
  }
  if (s.stage === 'RECOVERY_PLAN' || s.replanRequest) {
    return {
      code: 'replanning_task',
      label: 'Replanning an invalid task',
      reason: paused || `Replanning target ${(s.replanRequest || s.replan)?.target || 'task'}`,
      ...common,
    };
  }
  if (s.stage === 'PHASE_VERIFY' || s.stage === 'FINAL_VERIFY') {
    if (paused && /empty|configure|missing|docker|postgres|prerequisite/i.test(paused)) {
      return { code: 'waiting_environment', label: 'Waiting for environment/config prerequisites', reason: paused, ...common };
    }
    if (paused && /failed|incomplete|verify-retry/i.test(paused)) {
      return { code: 'waiting_verification', label: 'Waiting for verification recovery', reason: paused, ...common };
    }
    return { code: 'waiting_verification', label: 'Waiting for verification', reason: paused || `Running ${s.stage} checks`, ...common };
  }
  if (s.stage === 'REVIEW_PREP' || s.stage === 'REVIEW_SLICES' || s.stage === 'REVIEW') {
    return { code: 'waiting_review', label: 'Waiting for independent review', reason: paused || `Stage ${s.stage}`, ...common };
  }
  if (s.stage === 'INTRO') {
    return { code: 'waiting_authorization', label: 'Waiting for user request approval', reason: paused || 'Waiting for approved request.json from Tech Lead', ...common };
  }
  if (s.stage === 'BLOCKED') {
    return { code: 'waiting_authorization', label: 'Waiting for user authorization', reason: paused || 'Workflow blocked; manual review required', ...common };
  }
  if (paused && ENV_RE.test(paused)) {
    return { code: 'waiting_environment', label: 'Waiting for external environment prerequisites', reason: paused, ...common };
  }
  if (paused && PERM_RE.test(paused)) {
    return { code: 'waiting_authorization', label: 'Waiting for user authorization', reason: paused, ...common };
  }
  if (s.mergeIntent || auxBusy.length > 0) {
    return { code: 'recovering_task', label: 'Recovering an interrupted or blocked task', reason: paused || (s.mergeIntent ? `Pending merge for ${s.mergeIntent.job}` : `Supervisor/advice active (${auxBusy[0].id})`), ...common };
  }
  if (troubled.length > 0) {
    const first = troubled[0];
    const kind = classifyBlocker(first, null, s.protectedPaths || []);
    if (kind.kind === 'environment') {
      return { code: 'waiting_environment', label: 'Waiting for external environment prerequisites', reason: paused || first.issue, ...common };
    }
    if (kind.kind === 'human_approval' || kind.kind === 'protected_path' || kind.kind === 'uncertain_side_effect') {
      return { code: 'waiting_authorization', label: 'Waiting for user authorization', reason: paused || first.issue, ...common };
    }
    if (kind.kind === 'quota') {
      return { code: 'waiting_quota', label: 'Waiting for account quota', reason: paused || first.issue, ...common };
    }
    return { code: 'recovering_task', label: 'Recovering an interrupted or blocked task', reason: paused || `${first.id}: ${first.issue}`, ...common };
  }
  if (s.stage === 'WORK' && s.batch?.tasks) {
    const pendingTasks = s.batch.tasks.filter((t) => !t.integrated && !s.jobs[t.jobId]);
    const runningTasks = s.batch.tasks.filter((t) => !t.integrated && s.jobs[t.jobId] && ['pending', 'intent', 'sent'].includes(s.jobs[t.jobId].status));
    if (runningTasks.length === 0 && pendingTasks.length > 0) {
      const blockedByDep = pendingTasks.every((t) => !t.dependsOn.every((d) => s.batch.tasks.find((x) => x.id === d)?.integrated));
      if (blockedByDep) {
        return { code: 'waiting_dependencies', label: 'Waiting for dependencies', reason: paused || 'Pending tasks wait on upstream dependencies', ...common };
      }
    }
  }
  return { code: 'working', label: 'Actively working', reason: paused || `Stage ${s.stage}`, ...common };
}

// Scope is never widened on an existing job. Replan only the unfinished batch.
export function requestScopeReplan(s, cfg, target, source = 'operator') {
  must(s.stage === 'WORK' && s.batch && !s.mergeIntent, 'Scope replan requires WORK with no pending merge');
  const j = s.jobs[target];
  must(
    j?.kind === 'worker' &&
      ['sent', 'intent'].includes(j.status) &&
      j.issue &&
      s.batch.tasks.some((t) => t.jobId === target && !t.integrated),
    'Target must be an unfinished blocked worker in the current batch'
  );
  if (s.replanRequest) {
    must(s.replanRequest.target === target, 'Another scope replan is already requested');
    return false;
  }
  const used = countReplansUsed(s);
  must(used < recoveryLimit(cfg), 'Scope replan limit reached; manual inspection required');
  s.replanRequest = { target, source, at: Date.now(), phase: phaseId(s), number: used + 1 };
  return true;
}

export function snapshotUnfinished(s, { lookup, isReady, readReport, reportFile }) {
  const remaining = [];
  for (const t of s.batch.tasks.filter((t) => !t.integrated)) {
    const j = s.jobs[t.jobId];
    if (j?.integrated) continue;
    if (j?.status === 'accepted') return null; // integrate accepted evidence first
    const a = j && s.agents.find((a) => a.name === j.agent);
    if (j && ['intent', 'sent', 'pending'].includes(j.status)) {
      if (!a || !isReady(lookup(a))) return null;
      if (s.agents.some((other) => other.name !== a.name && sameTree(a, other) && !isReady(lookup(other)))) return null;
    }
    if (j && a && j.attempt && j.inputSha) {
      must(git(a.cwd, 'branch', '--show-current') === a.branch, 'Old worker branch differs from controller state; inspect before replan');
      git(a.cwd, 'merge-base', '--is-ancestor', j.inputSha, head(a.cwd));
    }
    const evidence = j && a && j.attempt ? {
      jobId: j.id,
      attempt: j.attempt,
      scope: j.scope,
      issue: j.issue || null,
      reportFile: reportFile(j),
      report: readReport(j) || null,
      branch: a.branch,
      worktree: a.cwd,
      head: head(a.cwd),
      clean: clean(a.cwd),
    } : null;
    remaining.push({
      id: t.id,
      objective: t.objective,
      scope: t.scope,
      dependsOn: t.dependsOn,
      profile: t.profile,
      jobId: t.jobId,
      evidence,
    });
  }
  return remaining.length ? remaining : null;
}

export function validateRecoveryPlan(s, cfg, report) {
  must(s.replan && s.stage === 'RECOVERY_PLAN' && report.status === 'DONE', 'No active recovery plan');
  must(report.inputSha === s.replan.candidate && s.candidate === s.replan.candidate, 'Recovery candidate changed');
  const plan = phasePlan(report, cfg);
  const remainingIds = new Set(s.replan.remaining.map((t) => t.id));
  const seenOld = new Set();
  must(Array.isArray(report.coverage), 'Recovery plan must include a coverage array');
  for (const c of report.coverage) {
    must(c && typeof c.oldTask === 'string' && remainingIds.has(c.oldTask), `Recovery coverage references unknown task: ${c?.oldTask}`);
    must(!seenOld.has(c.oldTask), `Duplicate recovery coverage entry for: ${c.oldTask}`);
    seenOld.add(c.oldTask);
    must(
      Array.isArray(c.newTasks) &&
        c.newTasks.length > 0 &&
        c.newTasks.every((id) => plan.tasks.some((n) => n.id === id)),
      `Recovery coverage for '${c.oldTask}' must map to valid new task IDs`
    );
  }
  // Require explicit traceability to every unfinished task; no silently dropped objectives.
  must(
    s.replan.remaining.every((t) => seenOld.has(t.id)),
    'Recovery plan must map every unfinished task to new task IDs'
  );
  return plan;
}

export function installRecoveryPlan(s, cfg, report) {
  const plan = validateRecoveryPlan(s, cfg, report);
  const recovery = s.replan;
  const prefix = `p-${recovery.phase}-r${recovery.revision}-replan${recovery.number}`;
  const oldIds = new Set(recovery.remaining.map((t) => t.jobId));
  const preservedIntegrated = (s.batch?.tasks || [])
    .filter((t) => t.integrated)
    .map((t) => ({ id: t.id, jobId: t.jobId, integrationSha: s.jobs[t.jobId]?.integrationSha || null }));

  for (const aux of Object.values(s.jobs)) {
    if (oldIds.has(aux.target) && ['supervise', 'advice'].includes(aux.kind) && aux.status !== 'accepted') {
      aux.status = 'superseded';
      aux.supersededBy = prefix;
    }
  }
  for (const t of recovery.remaining) {
    const j = s.jobs[t.jobId];
    if (j) {
      must(!j.integrated && j.status !== 'accepted', 'Cannot supersede accepted work');
      j.status = 'superseded';
      j.supersededBy = prefix;
      j.supersededAt = Date.now();
    }
  }
  s.replanHistory ??= [];
  s.replanHistory.push({
    ...recovery,
    planJob: report.jobId,
    coverage: report.coverage,
    preservedIntegrated,
    newTasks: plan.tasks.map((t) => ({ id: t.id, scope: t.scope, dependsOn: t.dependsOn })),
  });
  s.batch = {
    workerCount: plan.workerCount,
    tasks: plan.tasks.map((t) => ({
      ...t,
      jobId: `${prefix}-task-${t.id}`,
      integrated: false,
      recoveryNumber: recovery.number,
    })),
  };
  delete s.replan;
  delete s.replanRequest;
  s.stage = 'WORK';
  s.paused = null;
}

export function buildRecoveryEvidence(s, task) {
  if (!task?.recoveryNumber) return [];
  const hist = (s.replanHistory || []).find((h) => h.phase === phaseId(s) && h.number === task.recoveryNumber);
  if (!hist) return [];
  const mappedOld = new Set(
    (hist.coverage || [])
      .filter((c) => Array.isArray(c.newTasks) && c.newTasks.includes(task.id))
      .map((c) => c.oldTask)
  );
  return (hist.remaining || [])
    .filter((x) => x.evidence)
    .map((x) => ({
      id: x.id,
      matchedOldTask: mappedOld.has(x.id),
      evidence: {
        branch: x.evidence.branch,
        head: x.evidence.head,
        clean: x.evidence.clean,
        reportFile: x.evidence.reportFile,
        scope: x.evidence.scope,
        issue: x.evidence.issue,
        blocker: x.evidence.report?.blocker || null,
      },
    }));
}

const knownPreservedHead = (s, a, sha) => (s.replanHistory || []).some((h) =>
  (h.remaining || []).some((t) => t.evidence?.branch === a.branch && t.evidence?.head === sha));

export function canUseWorkerBase(s, a) {
  try {
    if (!clean(a.cwd)) return false;
    const current = git(a.cwd, 'branch', '--show-current');
    if (a.baseSwitch) {
      return [a.baseSwitch.fromBranch, a.baseSwitch.toBranch].includes(current);
    }
    if (current !== a.branch) return false;
    const sha = head(a.cwd);
    try { git(a.cwd, 'merge-base', '--is-ancestor', sha, s.candidate); return true; } catch {}
    return knownPreservedHead(s, a, sha);
  } catch { return false; }
}

// Preserve a clean divergent worker's original branch. Intent is saved before
// switching; recovery is idempotent after a controller crash. Never reset or clean.
export function prepareWorkerBase(s, a, save, projectProjection = () => {}) {
  must(clean(a.cwd), 'Worker worktree is dirty; preserved for inspection');
  const branch = () => git(a.cwd, 'branch', '--show-current');
  const candidate = s.candidate;
  if (a.baseSwitch) {
    const x = a.baseSwitch;
    must(branch() === x.fromBranch || branch() === x.toBranch, 'Unexpected worker branch during preserved branch switch');
    if (branch() === x.fromBranch) {
      must(head(a.cwd) === x.fromSha, 'Preserved worker HEAD changed');
      let exists = false;
      try {
        // If the process stopped after branch creation, only use the exact intended ref.
        const sha = git(a.cwd, 'rev-parse', '--verify', `refs/heads/${x.toBranch}`);
        must(sha === x.toSha, 'Recovery branch already exists at different SHA');
        exists = true;
      } catch (e) { if (e.message.includes('different SHA')) throw e; }
      git(a.cwd, 'switch', ...(exists ? [x.toBranch] : ['-c', x.toBranch, x.toSha]));
    }
    must(branch() === x.toBranch && head(a.cwd) === x.toSha, 'Recovery branch switch not verified');
    a.preservedBranches ??= [];
    a.preservedBranches.push({ branch: x.fromBranch, sha: x.fromSha });
    a.branch = x.toBranch;
    delete a.baseSwitch;
    save('worker-branch-preserved', { agent: a.name, ...x });
    projectProjection();
  }
  must(branch() === a.branch, 'Worker on unexpected branch');
  if (head(a.cwd) === candidate) return;
  let ancestor = false;
  try { git(a.cwd, 'merge-base', '--is-ancestor', head(a.cwd), candidate); ancestor = true; } catch {}
  if (ancestor) {
    git(a.cwd, 'merge', '--ff-only', candidate);
    must(head(a.cwd) === candidate, 'Worker fast-forward not verified');
    return;
  }
  must(knownPreservedHead(s, a, head(a.cwd)), 'Unexpected divergent worker history; refusing to change branch');
  const slug = a.name.startsWith(`${s.runId}-`) ? a.name.slice(s.runId.length + 1) : a.name;
  const x = { fromBranch: a.branch, fromSha: head(a.cwd), toBranch: `phaseherd/${s.runId}/${slug}-base-${s.seq + 1}`, toSha: candidate };
  a.baseSwitch = x;
  save('worker-branch-switch-intent', { agent: a.name, ...x });
  prepareWorkerBase(s, a, save, projectProjection);
}
