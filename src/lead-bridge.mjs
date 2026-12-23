import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { atomicWrite, must, readJson } from './core.mjs';

export const DELEGATION_POLICY = {
  version: 1,
  delegated: [
    'normal_git_operations',
    'scoped_source_edits',
    'local_tests',
    'approved_dependency_installation',
    'safe_agent_session_recovery',
    'task_replanning',
    'non_destructive_project_operations',
    'phase_priority_reordering_unstarted',
    'requirement_addendum_recording',
  ],
  requiresOwner: [
    'destructive_data_operations',
    'new_credentials_or_secrets',
    'paid_services_or_financial_commitments',
    'production_deployment',
    'unapproved_external_data_transfers',
    'protected_security_policy_changes',
    'quota_override_or_provider_switch',
    'review_round_extension_when_capped',
  ],
};

export const ALLOWED_LEAD_ACTIONS = [
  'status',
  'pause',
  'resume',
  'stop',
  'recover-agents',
  'retry',
  'replan-task',
  'reopen-phase',
  'escalate-task',
  'verify-retry',
  'set-review-limit',
  'set-strictness',
  'clear-cooldown',
  'update-requirements',
  'update-priority',
  'request-authorization',
];

export const FORBIDDEN_LEAD_ACTIONS = [
  'disable-quota',
  'enable-paid-credits',
  'switch-provider',
  'modify-protected-paths',
  'approve-authorization',
  'modify-state',
  'delete-worktree',
  'force-push',
];

const TARGET_REQUIRED = new Set(['retry', 'replan-task', 'reopen-phase', 'escalate-task', 'verify-retry', 'set-review-limit', 'set-strictness']);

export const leadRequestsDir = (stateDir) => path.join(stateDir, 'lead-requests');
export const leadProcessedDir = (stateDir) => path.join(stateDir, 'lead-requests', 'processed');
export const leadResponsesDir = (stateDir) => path.join(stateDir, 'lead-responses');
export const teamStatusPath = (stateDir) => path.join(stateDir, 'team-status.json');

export function validateLeadRequest(req) {
  must(req && typeof req === 'object', 'Lead request must be a JSON object');
  const action = typeof req.action === 'string' ? req.action.trim() : '';
  must(action.length > 0, 'Lead request missing action');
  if (FORBIDDEN_LEAD_ACTIONS.includes(action)) {
    throw Error(`Action '${action}' is outside Tech Lead authority and forbidden via Lead bridge.`);
  }
  must(
    ALLOWED_LEAD_ACTIONS.includes(action),
    `Unsupported Lead request action '${action}'. Allowed: ${ALLOWED_LEAD_ACTIONS.join(', ')}`
  );
  const id = typeof req.id === 'string' && /^[a-zA-Z0-9._-]{3,80}$/.test(req.id.trim())
    ? req.id.trim()
    : `lr-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`;
  const target = req.target == null ? null : String(req.target).trim();
  if (TARGET_REQUIRED.has(action)) {
    must(target && target.length <= 150, `Action '${action}' requires a valid target ID`);
  }
  const reason = req.reason == null ? '' : String(req.reason).trim().slice(0, 2000);
  const note = req.note == null ? '' : String(req.note).trim().slice(0, 4000);
  const category = req.category == null ? null : String(req.category).trim().slice(0, 80);
  const priorityOrder = Array.isArray(req.priorityOrder)
    ? req.priorityOrder.map((x) => String(x).trim()).filter(Boolean)
    : null;
  const options = Array.isArray(req.options)
    ? req.options.map((x) => String(x).trim()).filter(Boolean).slice(0, 8)
    : null;

  if (action === 'update-requirements') {
    must(note.length > 0 || reason.length > 0, 'update-requirements requires note or reason text');
  }
  if (action === 'update-priority') {
    must(Array.isArray(priorityOrder) && priorityOrder.length > 0, 'update-priority requires priorityOrder phase IDs');
  }
  if (action === 'request-authorization') {
    must(reason.length > 0, 'request-authorization requires a concise question in reason');
    if (category && !DELEGATION_POLICY.requiresOwner.includes(category) && !DELEGATION_POLICY.delegated.includes(category) && category !== 'owner_decision') {
      // Allow custom descriptive category but keep it bounded.
    }
  }
  return {
    id,
    action,
    target,
    reason,
    note,
    category: category || 'owner_decision',
    priorityOrder,
    options,
    source: 'tech-lead',
    at: req.at || new Date().toISOString(),
  };
}

export function submitLeadRequestFile(stateDir, payload) {
  const valid = validateLeadRequest(payload);
  const dir = leadRequestsDir(stateDir);
  fs.mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, `${valid.id}.json`);
  atomicWrite(filePath, valid);
  return { request: valid, filePath };
}

export function readPendingLeadRequests(stateDir) {
  const dir = leadRequestsDir(stateDir);
  if (!fs.existsSync(dir)) return [];
  const entries = fs.readdirSync(dir)
    .filter((name) => name.endsWith('.json'))
    .sort();
  const out = [];
  for (const name of entries) {
    const filePath = path.join(dir, name);
    try {
      const st = fs.statSync(filePath);
      if (!st.isFile()) continue;
      out.push({ filePath, name, data: readJson(filePath, { normalizeArrays: true }) });
    } catch (e) {
      out.push({ filePath, name, error: e.message });
    }
  }
  return out;
}

export function archiveLeadRequest(stateDir, item, response) {
  const respDir = leadResponsesDir(stateDir);
  const procDir = leadProcessedDir(stateDir);
  fs.mkdirSync(respDir, { recursive: true });
  fs.mkdirSync(procDir, { recursive: true });
  const reqId = response.id || item.name.replace(/\.json$/i, '');
  atomicWrite(path.join(respDir, `${reqId}.json`), response);
  try {
    const dest = path.join(procDir, `${Date.now()}-${item.name}`);
    fs.renameSync(item.filePath, dest);
  } catch {
    try { fs.unlinkSync(item.filePath); } catch {}
  }
}

export function applyPriorityReorder(s, phaseOrder) {
  must(Array.isArray(s.roadmap) && s.roadmap.length > 0, 'No roadmap exists yet to reprioritize');
  const approvedIds = new Set((s.phases || []).map((p) => p.id));
  const currentIdx = Number.isInteger(s.phaseIndex) ? s.phaseIndex : 0;
  const lockedPrefix = s.roadmap.slice(0, currentIdx + (s.stage === 'ROADMAP' ? 0 : 1));
  const lockedIds = new Set(lockedPrefix.map((p) => p.id));
  const remaining = s.roadmap.slice(lockedPrefix.length);
  const remainingById = new Map(remaining.map((p) => [p.id, p]));

  for (const id of phaseOrder) {
    if (approvedIds.has(id) || lockedIds.has(id)) {
      throw Error(`Cannot reorder approved or active phase '${id}'`);
    }
    must(remainingById.has(id), `Unknown unstarted phase ID '${id}'`);
  }
  const uniqueOrder = [...new Set(phaseOrder)];
  const reordered = [
    ...uniqueOrder.map((id) => remainingById.get(id)),
    ...remaining.filter((p) => !uniqueOrder.includes(p.id)),
  ];
  s.roadmap = [...lockedPrefix, ...reordered];
  return reordered.map((p) => p.id);
}

export function recordAuthorizationRequest(s, req) {
  s.pendingAuthorizations ??= [];
  const alreadyGranted = (s.grantedAuthorizations || []).some(
    (g) => g.scope === (req.target || 'project') && g.category === req.category && g.active !== false
  );
  if (alreadyGranted) {
    return { status: 'already_granted', category: req.category, scope: req.target || 'project' };
  }
  const existing = s.pendingAuthorizations.find(
    (p) => p.status === 'pending' && p.category === req.category && p.question === req.reason
  );
  if (existing) {
    return { status: 'already_pending', item: existing };
  }
  const item = {
    id: `auth-${Date.now().toString(36)}-${randomBytes(2).toString('hex')}`,
    at: new Date().toISOString(),
    category: req.category || 'owner_decision',
    target: req.target || null,
    question: req.reason,
    options: req.options || ['Approve', 'Deny'],
    source: req.source || 'tech-lead',
    status: 'pending',
  };
  s.pendingAuthorizations.push(item);
  return { status: 'created', item };
}

export function isAuthorizationAlreadyGranted(s, category, scope = 'project') {
  return (s.grantedAuthorizations || []).some(
    (g) => g.active !== false && g.category === category && (!g.scope || g.scope === 'project' || g.scope === scope)
  );
}

export function resolveAuthorization(s, authId, decision, { note = '', by = 'owner' } = {}) {
  const item = (s.pendingAuthorizations || []).find((p) => p.id === authId && p.status === 'pending');
  must(item, `No pending authorization found with ID '${authId}'`);
  must(['approve', 'deny'].includes(decision), "Decision must be 'approve' or 'deny'");
  item.status = decision === 'approve' ? 'approved' : 'denied';
  item.resolvedAt = new Date().toISOString();
  item.resolvedBy = by;
  item.resolutionNote = note || null;
  if (decision === 'approve') {
    s.grantedAuthorizations ??= [];
    s.grantedAuthorizations.push({
      id: item.id,
      category: item.category,
      scope: item.target || 'project',
      grantedAt: item.resolvedAt,
      grantedBy: by,
      active: true,
    });
  }
  return item;
}

export function buildTeamStatusSnapshot(s, store, operationalState, cfg = null) {
  const jobs = Object.values(s.jobs || {});
  const activeJobList = jobs.filter((j) => ['pending', 'intent', 'sent'].includes(j.status) && j.kind !== 'intro');
  const currentPhase = s.roadmap?.[s.phaseIndex] || null;
  const totalPhases = Array.isArray(s.roadmap) ? s.roadmap.length : 0;
  const completedPhases = Array.isArray(s.phases) ? s.phases.length : 0;
  const primaryTask = activeJobList.find((j) => j.kind === 'worker') || activeJobList[0] || null;
  const recentEvents = store ? store.events(15).map((e) => ({
    seq: e.seq,
    at: e.at,
    event: e.event,
    detail: e.detail?.id || e.detail?.agent || e.detail?.stage || e.detail?.phase || e.detail?.action || e.detail?.reason || '',
  })) : [];

  return {
    updatedAt: new Date().toISOString(),
    runId: s.runId,
    stage: s.stage,
    operationalState,
    controlStatus: s.controlStatus || null,
    progress: {
      completedPhases,
      totalPhases,
      phaseIndex: s.phaseIndex == null ? null : s.phaseIndex + 1,
      currentPhase: currentPhase ? { id: currentPhase.id, title: currentPhase.title, objective: currentPhase.objective } : null,
      revision: s.revision ?? null,
      acceptedJobs: jobs.filter((j) => j.status === 'accepted').length,
      totalJobs: jobs.length,
    },
    currentTask: primaryTask ? {
      id: primaryTask.id,
      kind: primaryTask.kind,
      agent: primaryTask.agent,
      status: primaryTask.status,
      attempt: primaryTask.attempt,
      issue: primaryTask.issue || null,
    } : null,
    blocker: s.paused || (operationalState?.code !== 'running' ? operationalState?.reason : null),
    agents: (s.agents || []).map((a) => ({
      name: a.name,
      role: a.role,
      label: a.label,
      provider: a.provider,
      profileId: a.profileId,
      model: a.model,
      effort: a.effort,
      liveStatus: a.liveStatus || 'unverified',
      provision: a.provision,
      sessionBound: Boolean(a.sessionId || (a.provision === 'started' && a.terminalId)),
      sessionId: a.sessionId || null,
      worktree: a.cwd,
      branch: a.branch || null,
      activeJob: activeJobList.find((j) => j.agent === a.name)?.id || null,
      lastReconcileError: a.lastReconcileError || null,
    })),
    quota: s.quota ? {
      checkedAt: s.quota.checkedAt,
      policy: s.quota.policy,
      onExhausted: cfg?.quota?.onExhausted || 'pause_all',
      autoResume: Boolean(cfg?.quota?.autoResume),
      state: s.quotaState || null,
      accounts: (s.quota.accounts || []).map((a) => ({
        name: a.name,
        accountKey: a.accountKey,
        provider: a.provider,
        roles: a.roles || [],
        telemetryType: a.telemetryType,
        supported: Boolean(a.supported),
        unlimited: a.telemetryType === 'free_model' && a.provider === 'opencode',
        remaining: a.remaining,
        resetAt: a.resetAt || null,
        error: a.error || null,
      })),
    } : null,
    recovery: {
      lastReconcile: s.lastReconcile || null,
      replan: s.replanRequest || s.replan || null,
      reviewLimit: s.reviewLimit || null,
      replansUsed: (s.replanHistory || []).length,
      reopensUsed: (s.reopenHistory || []).length,
    },
    previewBranch: {
      branch: cfg?.previewBranch || s.previewBranch || 'pre-main',
      sha: s.previewSha || null,
      promotedToMain: s.promotedToMain || null,
    },
    reviewPolicy: {
      strictness: s.reviewStrictness || cfg?.reviewStrictness || 'balanced',
      maxReviewRoundsOverride: s.reviewLimitOverride ?? null,
    },
    accountSwitchHistory: (s.accountSwitchHistory || []).slice(-10),
    pendingAuthorizations: (s.pendingAuthorizations || []).filter((p) => p.status === 'pending'),
    grantedAuthorizations: (s.grantedAuthorizations || []).filter((g) => g.active !== false),
    requirementUpdates: (s.requirementUpdates || []).slice(-10),
    recentEvents,
    availableLeadActions: ALLOWED_LEAD_ACTIONS,
    delegationPolicy: DELEGATION_POLICY,
  };
}

export function writeTeamStatusSnapshot(s, store, operationalState, cfg = null) {
  if (!s?.stateDir) return null;
  const snap = buildTeamStatusSnapshot(s, store, operationalState, cfg);
  atomicWrite(teamStatusPath(s.stateDir), snap);
  return snap;
}

export function writeProactiveLeadMessage(stateDir, { id, text, accountProfile = null, actions = [], event = null, urgent = false }) {
  if (!stateDir || !id || !text) return null;
  const dir = path.join(stateDir, 'lead-chat-replies');
  fs.mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, `${id}.json`);
  const payload = {
    id,
    at: new Date().toISOString(),
    role: 'lead',
    proactive: true,
    urgent: Boolean(urgent),
    event: event || null,
    accountProfile: accountProfile || null,
    text: String(text).slice(0, 6000),
    actions: Array.isArray(actions)
      ? actions.slice(0, 6).map((a) => ({
          label: String(a.label || '').slice(0, 80),
          action: String(a.action || ''),
          target: a.target == null ? null : String(a.target),
          style: a.style === 'warn' ? 'warn' : a.style === 'good' ? 'good' : 'chip',
        })).filter((a) => a.label && a.action)
      : [],
  };
  atomicWrite(filePath, payload);
  return { filePath, payload };
}

