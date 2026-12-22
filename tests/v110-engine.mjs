import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { mock } from 'node:test';
import { git, sleep } from '../src/core.mjs';
import { createDefaultConfig } from '../src/config.mjs';
import { Store } from '../src/store.mjs';
import { leadResponsesDir, submitLeadRequestFile, teamStatusPath } from '../src/lead-bridge.mjs';

let quotaPercent = 85;
let quotaReset = '2026-12-23T06:00:00.000Z';
let liveAgents = [];
const interruptsSent = [];
const promptsSent = [];

mock.module('../src/quota.mjs', {
  namedExports: {
    probeQuotas: async () => [
      {
        name: 'Codex (gpt-01; shared: lead, supervisor)',
        accountKey: 'codex:gpt-01',
        provider: 'codex',
        roles: ['lead', 'supervisor'],
        telemetryType: 'account_quota',
        supported: true,
        unlimited: false,
        remaining: quotaPercent,
        resetAt: quotaPercent <= 8 ? quotaReset : null,
        rows: [{ bucket: 'default/primary', remaining: quotaPercent, reset: quotaReset }],
        error: null,
      },
    ],
    evaluateQuotaGate: (rows, threshold) => {
      const blocked = rows.filter((r) => r.remaining <= threshold).map((r) => ({
        accountKey: r.accountKey,
        name: r.name,
        provider: r.provider,
        roles: r.roles,
        telemetryType: r.telemetryType,
        remaining: r.remaining,
        resetAt: r.resetAt,
        reason: `${r.name}: remaining ${r.remaining}% <= ${threshold}%`,
      }));
      return {
        allowed: blocked.length === 0,
        blockers: blocked.map((b) => b.reason),
        blockedAccounts: blocked,
        advisories: [],
        reason: blocked.length ? blocked.map((b) => b.reason).join('; ') : null,
      };
    },
    formatQuotaBlockers: (b) => b.map((x) => `${x.name} (reset: ${x.resetAt || 'unknown'})`).join('; '),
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
    captureSessionId: (a, l) => {
      const sid = l?.agent_session?.value;
      if (sid && a.sessionId !== sid) { a.sessionId = sid; return true; }
      return false;
    },
    herdrExec: () => ({ ok: true }),
    herdrCall: () => ({ ok: true }),
    readVisible: () => '',
    sendSoftInterrupt: (name) => {
      interruptsSent.push(name);
      const a = liveAgents.find((x) => x.name === name);
      if (a) a.agent_status = 'idle';
    },
    sendPrompt: (name, text) => {
      promptsSent.push({ name, text });
    },
  },
});

const { engine } = await import('../src/engine.mjs');

async function waitFor(fn, timeoutMs = 6000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return;
    await sleep(40);
  }
  throw Error('Timed out waiting for condition');
}

function makeFixture(overrides = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ph-v110-eng-'));
  const project = path.join(root, 'repo');
  const stateDir = path.join(root, 'state');
  const integration = path.join(stateDir, 'worktrees', 'integration');
  const supervisor = path.join(stateDir, 'worktrees', 'supervisor');
  const w01 = path.join(stateDir, 'worktrees', 'w01');
  fs.mkdirSync(project, { recursive: true });
  fs.mkdirSync(path.join(stateDir, 'worktrees'), { recursive: true });
  git(project, 'init');
  git(project, 'config', 'user.name', 'Test');
  git(project, 'config', 'user.email', 'test@local.invalid');
  fs.writeFileSync(path.join(project, 'app.js'), 'export const x = 1;\n');
  git(project, 'add', '.');
  git(project, 'commit', '-m', 'init');
  const base = git(project, 'rev-parse', 'HEAD');
  git(project, 'worktree', 'add', '-b', 'phaseherd/t/integration', integration, base);
  git(project, 'worktree', 'add', '-b', 'phaseherd/t/supervisor', supervisor, base);
  git(project, 'worktree', 'add', '-b', 'phaseherd/t/w01', w01, base);

  const cfg = createDefaultConfig({ preset: 'codex-opencode' });
  cfg.leadIdleGraceSeconds = 0.05;
  cfg.quota.pollSeconds = 0.05;
  cfg.maxRetries = 1;
  Object.assign(cfg, overrides);

  const s = {
    version: 4,
    runId: 'ph-v110-test',
    project,
    kit: process.cwd(),
    stateDir,
    baseline: base,
    candidate: base,
    candidatePath: integration,
    candidateBranch: 'phaseherd/t/integration',
    supervisorPath: supervisor,
    supervisorBranch: 'phaseherd/t/supervisor',
    workspaceId: 'w1',
    stage: 'WORK',
    phaseIndex: 0,
    revision: 1,
    phaseBase: base,
    roadmap: [
      { id: 'p01', title: 'P1', objective: 'One', acceptance: ['ok'] },
      { id: 'p02', title: 'P2', objective: 'Two', acceptance: ['ok'] },
      { id: 'p03', title: 'P3', objective: 'Three', acceptance: ['ok'] },
    ],
    phases: [],
    batch: {
      workerCount: 1,
      tasks: [{ id: 't1', objective: 'do work', scope: ['app.js'], dependsOn: [], profile: 'standard', jobId: 'p-p01-r1-task-t1', integrated: false }],
    },
    jobs: {
      'p-p01-r1-task-t1': {
        id: 'p-p01-r1-task-t1',
        kind: 'worker',
        agent: 'ph-v110-test-w01',
        inputSha: base,
        status: 'sent',
        attempt: 1,
        sentAt: Date.now() - 1000,
        body: 'work',
        scope: ['app.js'],
      },
    },
    agents: [
      { role: 'lead', name: 'ph-v110-test-lead', label: 'Lead', cwd: project, provider: 'codex', accountKey: 'codex:gpt-01', expected: 'codex', paneId: 'w1:p1', terminalId: 'tl1', provision: 'started' },
      { role: 'strategist', name: 'ph-v110-test-strategist', label: 'Strat', cwd: integration, provider: 'codex', accountKey: 'codex:gpt-02', expected: 'codex', paneId: 'w1:p2', terminalId: 'ts1', provision: 'started' },
      { role: 'reviewer', name: 'ph-v110-test-reviewer', label: 'Rev', cwd: integration, provider: 'codex', accountKey: 'codex:gpt-02', expected: 'codex', paneId: 'w1:p3', terminalId: 'tr1', provision: 'started' },
      { role: 'supervisor', name: 'ph-v110-test-supervisor', label: 'Sup', cwd: supervisor, provider: 'codex', accountKey: 'codex:gpt-01', expected: 'codex', paneId: 'w1:p4', terminalId: 'tu1', provision: 'started' },
      { role: 'worker', name: 'ph-v110-test-w01', label: 'W1', cwd: w01, branch: 'phaseherd/t/w01', provider: 'opencode', accountKey: 'opencode:free', expected: 'opencode', paneId: 'w1:p5', terminalId: 'tw1', provision: 'started' },
    ],
    manualPause: false,
    seq: 1,
  };

  liveAgents = [
    { pane_id: 'w1:p1', name: 'ph-v110-test-lead', agent: 'codex', terminal_id: 'tl1', agent_status: 'working', focused: true, cwd: project },
    { pane_id: 'w1:p2', name: 'ph-v110-test-strategist', agent: 'codex', terminal_id: 'ts1', agent_status: 'idle', cwd: integration },
    { pane_id: 'w1:p3', name: 'ph-v110-test-reviewer', agent: 'codex', terminal_id: 'tr1', agent_status: 'idle', cwd: integration },
    { pane_id: 'w1:p4', name: 'ph-v110-test-supervisor', agent: 'codex', terminal_id: 'tu1', agent_status: 'idle', cwd: supervisor },
    { pane_id: 'w1:p5', name: 'ph-v110-test-w01', agent: 'opencode', terminal_id: 'tw1', agent_status: 'working', cwd: w01 },
  ];

  const db = new Store(stateDir, true);
  db.save(s, 'init');
  return { root, project, stateDir, db, s, cfg };
}

test('engine v1.1.0: Lead consult preserved, Lead bridge works, quota pause/auto-resume, stop drains honestly', async () => {
  interruptsSent.length = 0;
  promptsSent.length = 0;
  quotaPercent = 85;
  const f = makeFixture();
  f.cfg.quota.autoResume = true;
  let running = engine(f.db, f.s, f.cfg, { pollMs: 50, drainTimeoutMs: 5000, reconcileIntervalMs: 60000 });

  try {
    // 1. Wait a bit: focused working Tech Lead must NOT be interrupted by default!
    await sleep(300);
    assert.ok(!interruptsSent.includes('ph-v110-test-lead'), 'Tech Lead should never be interrupted during normal consultation');
    assert.ok(fs.existsSync(teamStatusPath(f.stateDir)), 'team-status.json snapshot must be written');

    // 2. Submit validated Lead bridge requests (requirements, priority reorder, forbidden action)
    const rReq = submitLeadRequestFile(f.stateDir, { action: 'update-requirements', note: 'Add Persian summary' });
    const rPri = submitLeadRequestFile(f.stateDir, { action: 'update-priority', priorityOrder: ['p03', 'p02'] });
    const rBad = submitLeadRequestFile(f.stateDir, { action: 'status' });
    // Also drop a raw forbidden file bypassing CLI validation
    fs.writeFileSync(path.join(f.stateDir, 'lead-requests', 'forb-1.json'), JSON.stringify({ id: 'forb-1', action: 'disable-quota' }));

    await waitFor(() =>
      fs.existsSync(path.join(leadResponsesDir(f.stateDir), `${rReq.request.id}.json`)) &&
      fs.existsSync(path.join(leadResponsesDir(f.stateDir), `${rPri.request.id}.json`)) &&
      fs.existsSync(path.join(leadResponsesDir(f.stateDir), `${rBad.request.id}.json`)) &&
      fs.existsSync(path.join(leadResponsesDir(f.stateDir), 'forb-1.json'))
    );
    const cur1 = f.db.load();
    assert.equal(cur1.requirementUpdates[0].note, 'Add Persian summary');
    assert.deepEqual(cur1.roadmap.map((p) => p.id), ['p01', 'p03', 'p02']);
    const forbResp = JSON.parse(fs.readFileSync(path.join(leadResponsesDir(f.stateDir), 'forb-1.json'), 'utf8'));
    assert.equal(forbResp.ok, false);
    assert.match(forbResp.error, /forbidden/i);

    // 3. Shared account quota exhaustion -> safe pause with reset time -> auto-resume on recovery!
    quotaPercent = 2;
    await waitFor(() => f.db.load().quotaState?.status === 'exhausted');
    assert.ok(f.db.load().paused.includes('2026-12-23'));
    assert.ok(interruptsSent.includes('ph-v110-test-w01'));

    quotaPercent = 70;
    await waitFor(() => !f.db.load().quotaState);
    assert.ok(f.db.events(200).some((e) => e.event === 'quota-auto-resumed'));

    // 4. Global STOP drains executing worker honestly and exits engine loop!
    liveAgents.find((a) => a.name === 'ph-v110-test-w01').agent_status = 'working';
    f.db.enqueue('stop');
    await running;
    running = null;
    const finalState = f.db.load();
    assert.equal(finalState.stopRequested, true);
    assert.equal(finalState.controlStatus.requested, 'stop');
    assert.equal(finalState.controlStatus.completed, true);
    assert.deepEqual(finalState.controlStatus.stillExecuting, []);
  } finally {
    if (running) {
      f.db.enqueue('stop');
      await Promise.race([running, sleep(3000)]);
    }
    f.db.close();
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test('engine v1.1.0: retry limit escalates once to Tech Lead and enters recoverable waiting state without terminating', async () => {
  interruptsSent.length = 0;
  promptsSent.length = 0;
  quotaPercent = 85;
  const f = makeFixture();
  f.s.jobs['p-p01-r1-task-t1'].attempt = 2; // maxRetries=1 => limit reached (1+1)
  f.s.jobs['p-p01-r1-task-t1'].issue = 'Unexpected build failure';
  f.s.jobs['p-p01-r1-task-t1'].issueKind = 'invalid';
  liveAgents.find((a) => a.name === 'ph-v110-test-lead').agent_status = 'idle';
  liveAgents.find((a) => a.name === 'ph-v110-test-w01').agent_status = 'idle';
  f.db.save(f.s, 'exhausted-fixture');

  const running = engine(f.db, f.s, f.cfg, { pollMs: 50, drainTimeoutMs: 2000, reconcileIntervalMs: 60000 });
  try {
    await waitFor(() => f.db.load().jobs['p-p01-r1-task-t1-exhausted-lead-a2']);
    await sleep(250);
    // Must NOT spam duplicate retry-limit-reached events for unchanged failure!
    const retryLimitEvents = f.db.events(200).filter((e) => e.event === 'retry-limit-reached');
    assert.equal(retryLimitEvents.length, 1);
    // Run MUST remain in WORK (recoverable), NOT COMPLETE!
    assert.equal(f.db.load().stage, 'WORK');
  } finally {
    f.db.enqueue('stop');
    await running;
    f.db.close();
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});

test('engine v1.2.2: stalled auxiliary supervise job auto-retries once instead of freezing silently', async () => {
  interruptsSent.length = 0;
  promptsSent.length = 0;
  quotaPercent = 85;
  const f = makeFixture();
  f.cfg.idleGraceSeconds = 0.05;
  f.cfg.deterministicIdleRetry = false;
  fs.mkdirSync(path.join(f.stateDir, 'reports'), { recursive: true });
  fs.writeFileSync(
    path.join(f.stateDir, 'reports', 'p-p01-r1-task-t1-a1.json'),
    JSON.stringify({ jobId: 'p-p01-r1-task-t1', attempt: 1, inputSha: f.s.candidate, status: 'BLOCKED', summary: 'Review blocked on PostgreSQL' })
  );
  f.s.jobs['p-p01-r1-task-t1'].issue = 'Review blocked on PostgreSQL';
  f.s.jobs['p-p01-r1-task-t1'].issueKind = 'report';
  f.s.jobs['p-p01-r1-task-t1'].attempt = 1;
  f.s.jobs['p-p01-r1-task-t1-supervise-a1-c1'] = {
    id: 'p-p01-r1-task-t1-supervise-a1-c1',
    kind: 'supervise',
    agent: 'ph-v110-test-supervisor',
    target: 'p-p01-r1-task-t1',
    inputSha: f.s.candidate,
    status: 'sent',
    attempt: 1,
    sentAt: Date.now() - 5000,
    body: 'supervise',
    issue: 'Idle without a valid completion report',
    issueKind: 'idle',
  };
  liveAgents.find((a) => a.name === 'ph-v110-test-lead').agent_status = 'idle';
  liveAgents.find((a) => a.name === 'ph-v110-test-w01').agent_status = 'idle';
  liveAgents.find((a) => a.name === 'ph-v110-test-supervisor').agent_status = 'idle';
  f.db.save(f.s, 'stalled-aux-fixture');

  const running = engine(f.db, f.s, f.cfg, { pollMs: 50, drainTimeoutMs: 2000, reconcileIntervalMs: 60000 });
  try {
    await waitFor(() => f.db.events(200).some((e) => e.event === 'aux-deterministic-retry'));
    await waitFor(() => f.db.load().jobs['p-p01-r1-task-t1-supervise-a1-c1'].attempt >= 2);
    assert.ok(f.db.load().jobs['p-p01-r1-task-t1-supervise-a1-c1'].attempt >= 2);
  } finally {
    f.db.enqueue('stop');
    await running;
    f.db.close();
    fs.rmSync(f.root, { recursive: true, force: true });
  }
});
