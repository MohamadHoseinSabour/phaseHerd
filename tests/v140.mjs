import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { mock } from 'node:test';
import { git, sleep } from '../src/core.mjs';
import { createDefaultConfig, validateConfig } from '../src/config.mjs';
import { Store } from '../src/store.mjs';
import {
  ALLOWED_LEAD_ACTIONS,
  buildTeamStatusSnapshot,
  validateLeadRequest,
  writeProactiveLeadMessage,
} from '../src/lead-bridge.mjs';
import { effectiveMaxReviewRounds, summarizeOperationalState } from '../src/recovery.mjs';

let liveAgents = [];
const promptsSent = [];

mock.module('../src/quota.mjs', {
  namedExports: {
    probeQuotas: async () => [
      {
        name: 'Codex (gpt-01)',
        accountKey: 'codex:gpt-01',
        provider: 'codex',
        roles: ['lead', 'strategist', 'reviewer', 'supervisor'],
        telemetryType: 'account_quota',
        supported: true,
        unlimited: false,
        remaining: 80,
        resetAt: null,
        rows: [],
        error: null,
      },
    ],
    evaluateQuotaGate: () => ({ allowed: true, blockers: [], blockedAccounts: [], advisories: [], reason: null }),
    formatQuotaBlockers: () => '',
    selectPoolAccount: () => null,
  },
});

mock.module('../src/herdr.mjs', {
  namedExports: {
    listWorkspaces: () => [{ workspace_id: 'w1' }],
    listPanes: () => [],
    listAgents: () => liveAgents,
    liveFor: (a, ls) => a && a.terminalId && ls.find((l) => l.pane_id === a.paneId && l.agent === a.expected && l.terminal_id === a.terminalId && l.name === a.name),
    ready: (l) => !!l && ['idle', 'done'].includes(l.agent_status),
    extractSessionId: (e) => e?.agent_session?.value || null,
    sameCwd: (a, b) => String(a || '').toLowerCase() === String(b || '').toLowerCase(),
    isShellPane: () => false,
    captureSessionId: () => false,
    herdrExec: () => ({ ok: true }),
    herdrCall: () => ({ ok: true }),
    readVisible: () => '',
    sendSoftInterrupt: () => {},
    sendPrompt: (name, text) => { promptsSent.push({ name, text }); },
  },
});

const { engine } = await import('../src/engine.mjs');
const { sanitizeDashboardState } = await import('../src/dashboard.mjs');

async function waitFor(fn, timeoutMs = 6000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return true;
    await sleep(60);
  }
  return false;
}

function setupRepo() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ph-v140-'));
  const proj = path.join(root, 'proj');
  const stateDir = path.join(root, 'state');
  const cand = path.join(root, 'cand');
  const sup = path.join(root, 'sup');
  fs.mkdirSync(proj, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });
  git(proj, 'init');
  git(proj, 'config', 'user.name', 'Test');
  git(proj, 'config', 'user.email', 'test@local.invalid');
  fs.writeFileSync(path.join(proj, 'README.md'), 'hello\n');
  git(proj, 'add', '.');
  git(proj, 'commit', '-m', 'init');
  const baseSha = git(proj, 'rev-parse', 'HEAD');
  git(proj, 'worktree', 'add', '-b', 'phaseherd/ph-v140/cand', cand, baseSha);
  git(proj, 'worktree', 'add', '-b', 'phaseherd/ph-v140/sup', sup, baseSha);
  return { root, proj, stateDir, cand, sup, baseSha };
}

function makeBaseState({ proj, stateDir, cand, sup, baseSha }) {
  return {
    runId: 'ph-v140',
    project: proj,
    kit: path.resolve('.'),
    stateDir,
    candidatePath: cand,
    candidateBranch: 'phaseherd/ph-v140/cand',
    supervisorPath: sup,
    supervisorBranch: 'phaseherd/ph-v140/sup',
    baseline: baseSha,
    candidate: baseSha,
    phaseBase: baseSha,
    workspaceId: 'w1',
    stage: 'REVIEW_LIMIT',
    phaseIndex: 0,
    revision: 4,
    roadmap: [{ id: 'p01', title: 'Public discovery', objective: 'obj', acceptance: ['a1'] }],
    phases: [],
    reviewHistory: [],
    findings: [{ message: 'Minor wording note in docs/matrix.md', scope: ['docs/matrix.md'], scopeComplete: true }],
    jobs: {},
    agents: [
      { name: 'ph-v140-lead', label: 'Tech Lead', role: 'lead', provider: 'codex', profileId: 'gpt-01', accountKey: 'codex:gpt-01', expected: 'codex', model: 'gpt-5', effort: 'high', paneId: 'p1', terminalId: 't1', cwd: proj, branch: 'main', provision: 'started' },
      { name: 'ph-v140-strat', label: 'Strategist', role: 'strategist', provider: 'codex', profileId: 'gpt-01', accountKey: 'codex:gpt-01', expected: 'codex', model: 'gpt-5', effort: 'high', paneId: 'p2', terminalId: 't2', cwd: proj, branch: 'main', provision: 'started' },
      { name: 'ph-v140-rev', label: 'Reviewer', role: 'reviewer', provider: 'codex', profileId: 'gpt-01', accountKey: 'codex:gpt-01', expected: 'codex', model: 'gpt-5', effort: 'high', paneId: 'p3', terminalId: 't3', cwd: proj, branch: 'main', provision: 'started' },
      { name: 'ph-v140-sup', label: 'Supervisor', role: 'supervisor', provider: 'codex', profileId: 'gpt-01', accountKey: 'codex:gpt-01', expected: 'codex', model: 'gpt-5', effort: 'high', paneId: 'p4', terminalId: 't4', cwd: sup, branch: 'phaseherd/ph-v140/sup', provision: 'started' },
      { name: 'ph-v140-w01', label: 'Worker 01', role: 'worker', provider: 'opencode', profileId: 'default', assignedProfile: 'fast', accountKey: 'opencode:default', expected: 'opencode', model: 'free', effort: 'provider-default', paneId: 'p5', terminalId: 't5', cwd: cand, branch: 'phaseherd/ph-v140/cand', provision: 'started' },
    ],
  };
}

test('v1.4.0 config defaults and validation support proactiveLeadBriefs & reviewStrictness', () => {
  const cfg = createDefaultConfig({
    primaryProvider: 'codex',
    workerProvider: 'opencode',
    workerProfiles: [{ id: 'fast', model: 'free' }],
    verificationCommands: [{ exe: 'node', args: ['-v'] }],
  });
  assert.equal(cfg.proactiveLeadBriefs, true);
  assert.equal(cfg.reviewStrictness, 'balanced');
  validateConfig(cfg);
  validateConfig({ ...cfg, reviewStrictness: 'mvp', proactiveLeadBriefs: false });
  assert.throws(() => validateConfig({ ...cfg, reviewStrictness: 'lax' }), /reviewStrictness/);
  assert.throws(() => validateConfig({ ...cfg, proactiveLeadBriefs: 'yes' }), /proactiveLeadBriefs/);
});

test('v1.4.0 lead-bridge allows set-review-limit, set-strictness, clear-cooldown and validates targets', () => {
  for (const act of ['set-review-limit', 'set-strictness', 'clear-cooldown']) {
    assert.ok(ALLOWED_LEAD_ACTIONS.includes(act), `${act} missing from ALLOWED_LEAD_ACTIONS`);
  }
  const r1 = validateLeadRequest({ id: 'r1', action: 'set-review-limit', target: '6', reason: 'user asked' });
  assert.equal(r1.target, '6');
  const r2 = validateLeadRequest({ id: 'r2', action: 'set-strictness', target: 'mvp', reason: 'mvp mode' });
  assert.equal(r2.target, 'mvp');
  const r3 = validateLeadRequest({ id: 'r3', action: 'clear-cooldown', target: 'all' });
  assert.equal(r3.target, 'all');
  assert.throws(() => validateLeadRequest({ id: 'r4', action: 'set-review-limit' }), /requires a valid target/);
  assert.throws(() => validateLeadRequest({ id: 'r5', action: 'set-strictness' }), /requires a valid target/);
});

test('v1.4.0 effectiveMaxReviewRounds honors reviewLimitOverride', () => {
  assert.equal(effectiveMaxReviewRounds({ roadmap: [{ id: 'p01' }], phaseIndex: 0 }, { maxReviewRounds: 3 }), 3);
  assert.equal(effectiveMaxReviewRounds({ roadmap: [{ id: 'p01' }], phaseIndex: 0, reviewLimitOverride: 6 }, { maxReviewRounds: 3 }), 6);
  assert.equal(
    effectiveMaxReviewRounds(
      { roadmap: [{ id: 'p01' }], phaseIndex: 0, reviewLimitOverride: 5, reviewRoundExtensions: { p01: 1 } },
      { maxReviewRounds: 3 }
    ),
    6
  );
});

test('v1.4.0 writeProactiveLeadMessage + sanitizeDashboardState preserve actions, proactive, urgent, strictness', () => {
  const { root, stateDir, proj, cand, sup, baseSha } = setupRepo();
  try {
    writeProactiveLeadMessage(stateDir, {
      id: 'brief-1',
      text: 'پروژه به سقف بازبینی رسید.',
      accountProfile: 'gpt-01',
      event: 'REVIEW_LIMIT',
      urgent: true,
      actions: [
        { label: 'دور بعدی همین فاز', action: 'reopen-phase', target: 'p01', style: 'good' },
        { label: 'بازبینی MVP', action: 'set-strictness', target: 'mvp', style: 'chip' },
        { label: 'Bad', action: '', target: null },
      ],
    });
    const store = new Store(stateDir, { create: true });
    const s = makeBaseState({ proj, stateDir, cand, sup, baseSha });
    s.reviewStrictness = 'mvp';
    s.reviewLimitOverride = 6;
    store.save(s, 'init');

    const snap = buildTeamStatusSnapshot(s, store, summarizeOperationalState(s), { reviewStrictness: 'balanced' });
    assert.equal(snap.reviewPolicy.strictness, 'mvp');
    assert.equal(snap.reviewPolicy.maxReviewRoundsOverride, 6);

    const dash = sanitizeDashboardState(s, store, { reviewStrictness: 'balanced', proactiveLeadBriefs: true });
    assert.equal(dash.reviewStrictness, 'mvp');
    assert.equal(dash.reviewLimitOverride, 6);
    assert.equal(dash.proactiveLeadBriefs, true);
    const msg = dash.leadChat.find((m) => m.replyTo === 'brief-1');
    assert.ok(msg, 'proactive reply should appear in leadChat');
    assert.equal(msg.proactive, true);
    assert.equal(msg.urgent, true);
    assert.equal(msg.event, 'REVIEW_LIMIT');
    assert.equal(msg.actions.length, 2);
    assert.equal(msg.actions[0].action, 'reopen-phase');
    store.close();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('v1.4.0 store enqueue accepts new actions and rejects missing required targets', () => {
  const { root, stateDir } = setupRepo();
  try {
    const store = new Store(stateDir, { create: true });
    assert.ok(store.enqueue('set-review-limit', '6'));
    assert.ok(store.enqueue('set-strictness', 'mvp'));
    assert.ok(store.enqueue('clear-cooldown', 'all'));
    assert.ok(store.enqueue('clear-cooldown', null));
    assert.throws(() => store.enqueue('set-review-limit', null), /target/);
    assert.throws(() => store.enqueue('set-strictness', ''), /target/);
    store.close();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('v1.4.0 engine briefs REVIEW_LIMIT once, handles set-review-limit & set-strictness, and unblocks', async () => {
  const { root, proj, stateDir, cand, sup, baseSha } = setupRepo();
  liveAgents = [
    { pane_id: 'p1', terminal_id: 't1', agent: 'codex', name: 'ph-v140-lead', agent_status: 'idle' },
    { pane_id: 'p2', terminal_id: 't2', agent: 'codex', name: 'ph-v140-strat', agent_status: 'idle' },
    { pane_id: 'p3', terminal_id: 't3', agent: 'codex', name: 'ph-v140-rev', agent_status: 'idle' },
    { pane_id: 'p4', terminal_id: 't4', agent: 'codex', name: 'ph-v140-sup', agent_status: 'idle' },
    { pane_id: 'p5', terminal_id: 't5', agent: 'opencode', name: 'ph-v140-w01', agent_status: 'idle' },
  ];
  const cfg = createDefaultConfig({
    primaryProvider: 'codex',
    workerProvider: 'opencode',
    workerProfiles: [{ id: 'fast', model: 'free' }],
    verificationCommands: [{ exe: 'node', args: ['-v'] }],
  });
  cfg.maxReviewRounds = 4;
  cfg.autoReconcile = false;
  const store = new Store(stateDir, { create: true });
  const s = makeBaseState({ proj, stateDir, cand, sup, baseSha });
  store.save(s, 'init');

  const ctrl = new AbortController();
  const runPromise = engine(store, s, cfg, { pollMs: 50, drainTimeoutMs: 500 });
  try {
    const briefed = await waitFor(() => {
      const cur = store.load();
      return (cur.briefedSignatures || []).some((k) => k.startsWith('review-limit:p01:r4:max4'));
    });
    assert.equal(briefed, true, 'REVIEW_LIMIT should emit a proactive briefing');
    const repliesDir = path.join(stateDir, 'lead-chat-replies');
    const replyFiles = fs.readdirSync(repliesDir).filter((f) => f.endsWith('.json'));
    assert.equal(replyFiles.length, 1, 'proactive briefing must be deduplicated to one file');

    store.enqueue('set-strictness', 'mvp');
    store.enqueue('set-review-limit', '6');

    const unblocked = await waitFor(() => {
      const cur = store.load();
      return cur.reviewStrictness === 'mvp' && cur.reviewLimitOverride === 6 && cur.stage === 'WORK' && cur.revision === 5;
    });
    assert.equal(unblocked, true, 'set-review-limit=6 should unblock REVIEW_LIMIT into WORK r5');

    store.enqueue('stop');
    await waitFor(() => store.load().stopRequested === true);
    await Promise.race([runPromise, sleep(2500)]);
  } finally {
    ctrl.abort();
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('v1.4.0 engine keeps provider_cooldown while idle, clears via clear-cooldown, and supersedes stale phase aux jobs on approval', async () => {
  const { root, proj, stateDir, cand, sup, baseSha } = setupRepo();
  liveAgents = [
    { pane_id: 'p1', terminal_id: 't1', agent: 'codex', name: 'ph-v140-lead', agent_status: 'idle' },
    { pane_id: 'p2', terminal_id: 't2', agent: 'codex', name: 'ph-v140-strat', agent_status: 'idle' },
    { pane_id: 'p3', terminal_id: 't3', agent: 'codex', name: 'ph-v140-rev', agent_status: 'idle' },
    { pane_id: 'p4', terminal_id: 't4', agent: 'codex', name: 'ph-v140-sup', agent_status: 'idle' },
    { pane_id: 'p5', terminal_id: 't5', agent: 'opencode', name: 'ph-v140-w01', agent_status: 'idle' },
  ];
  const cfg = createDefaultConfig({
    primaryProvider: 'codex',
    workerProvider: 'opencode',
    workerProfiles: [{ id: 'fast', model: 'free' }],
    verificationCommands: [{ exe: 'node', args: ['-v'] }],
  });
  cfg.autoReconcile = false;
  cfg.idleGraceSeconds = 1;
  const store = new Store(stateDir, { create: true });
  const s = makeBaseState({ proj, stateDir, cand, sup, baseSha });
  s.stage = 'WORK';
  s.revision = 1;
  s.batch = {
    workerCount: 1,
    tasks: [{ id: 't1', jobId: 'p-p01-r1-task-t1', scope: ['README.md'], dependsOn: [], profile: 'fast', integrated: false }],
  };
  s.providerBackoff = { provider: 'opencode', until: Date.now() + 600000, reason: 'Free usage exceeded' };
  s.jobs['p-p01-r1-task-t1'] = {
    id: 'p-p01-r1-task-t1',
    kind: 'worker',
    agent: 'ph-v140-w01',
    provider: 'opencode',
    inputSha: baseSha,
    body: 'do work',
    status: 'sent',
    attempt: 1,
    sentAt: Date.now() - 5000,
    issue: 'OpenCode free-tier rate limit active',
    issueKind: 'provider_cooldown',
    issueAt: Date.now() - 3000,
    cooldownUntil: Date.now() + 600000,
  };
  s.jobs['p-p01-r1-old-lead-advice-a1'] = {
    id: 'p-p01-r1-old-lead-advice-a1',
    kind: 'advice',
    agent: 'ph-v140-lead',
    target: 'p-p01-r1-task-t1',
    inputSha: baseSha,
    body: 'stale advice',
    status: 'intent',
    attempt: 1,
  };
  store.save(s, 'init');

  const runPromise = engine(store, s, cfg, { pollMs: 50, drainTimeoutMs: 500 });
  try {
    // Wait a few ticks while worker stays idle: provider_cooldown must NOT degrade to 'idle'
    await sleep(300);
    const mid = store.load();
    assert.equal(mid.jobs['p-p01-r1-task-t1'].issueKind, 'provider_cooldown');

    // Clear cooldown via control command: should clear backoff and re-queue cleanly
    store.enqueue('clear-cooldown', 'p-p01-r1-task-t1');
    const cleared = await waitFor(() => {
      const cur = store.load();
      return !cur.providerBackoff && !cur.jobs['p-p01-r1-task-t1'].cooldownUntil && cur.jobs['p-p01-r1-task-t1'].issueKind !== 'provider_cooldown';
    });
    assert.equal(cleared, true, 'clear-cooldown should remove cooldownUntil and providerBackoff');

    store.enqueue('stop');
    await waitFor(() => store.load().stopRequested === true);
    await Promise.race([runPromise, sleep(2500)]);
  } finally {
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('v1.4.0 PHASE_VERIFY supersedes stale auxiliary jobs from approved phase and emits phase-approved brief', async () => {
  const { root, proj, stateDir, cand, sup, baseSha } = setupRepo();
  liveAgents = [
    { pane_id: 'p1', terminal_id: 't1', agent: 'codex', name: 'ph-v140-lead', agent_status: 'idle' },
    { pane_id: 'p2', terminal_id: 't2', agent: 'codex', name: 'ph-v140-strat', agent_status: 'idle' },
    { pane_id: 'p3', terminal_id: 't3', agent: 'codex', name: 'ph-v140-rev', agent_status: 'idle' },
    { pane_id: 'p4', terminal_id: 't4', agent: 'codex', name: 'ph-v140-sup', agent_status: 'idle' },
    { pane_id: 'p5', terminal_id: 't5', agent: 'opencode', name: 'ph-v140-w01', agent_status: 'idle' },
  ];
  const cfg = createDefaultConfig({
    primaryProvider: 'codex',
    workerProvider: 'opencode',
    workerProfiles: [{ id: 'fast', model: 'free' }],
    verificationCommands: [{ exe: 'node', args: ['-v'] }],
  });
  cfg.autoReconcile = false;
  const store = new Store(stateDir, { create: true });
  const s = makeBaseState({ proj, stateDir, cand, sup, baseSha });
  s.stage = 'PHASE_VERIFY';
  s.revision = 1;
  s.roadmap = [
    { id: 'p01', title: 'Foundation', objective: 'obj', acceptance: ['a1'] },
    { id: 'p02', title: 'Next Phase', objective: 'obj2', acceptance: ['a2'] },
  ];
  s.currentReview = { jobId: 'p-p01-r1-review', sha: baseSha, reviewer: 'ph-v140-rev' };
  s.jobs['p-p01-r1-review-lead-advice-a2'] = {
    id: 'p-p01-r1-review-lead-advice-a2',
    kind: 'advice',
    agent: 'ph-v140-lead',
    target: 'p-p01-r1-review',
    inputSha: baseSha,
    body: 'stale',
    status: 'intent',
    attempt: 1,
  };
  store.save(s, 'init');

  const runPromise = engine(store, s, cfg, { pollMs: 50, drainTimeoutMs: 500 });
  try {
    const done = await waitFor(() => {
      const cur = store.load();
      return cur.phases?.some((p) => p.id === 'p01') && cur.jobs['p-p01-r1-review-lead-advice-a2']?.status === 'superseded';
    });
    assert.equal(done, true, 'PHASE_VERIFY must supersede stale aux job from approved phase');
    const cur = store.load();
    assert.equal(cur.jobs['p-p01-r1-review-lead-advice-a2'].supersededBy, 'phase-approved:p01');
    assert.ok(cur.briefedSignatures.some((k) => k.startsWith('phase-approved:p01:')));

    store.enqueue('stop');
    await waitFor(() => store.load().stopRequested === true);
    await Promise.race([runPromise, sleep(2500)]);
  } finally {
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
