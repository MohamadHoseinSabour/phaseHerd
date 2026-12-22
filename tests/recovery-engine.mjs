import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { git, head, clean, atomicWrite, PACKAGE_ROOT } from '../src/core.mjs';
import { Store } from '../src/store.mjs';

const cfg = {
  maxWorkers: 1,
  maxTasksPerPhase: 20,
  maxRetries: 2,
  maxScopeReplansPerPhase: 2,
  workerProfiles: [{ id: 'standard', provider: 'opencode', model: 'opencode/deepseek-v4.1-flash-free' }],
  protectedPaths: ['.phaseherd', 'private/settings'],
  quota: { policy: 'conservative', stopRemainingPercent: 5, dispatchRemainingPercent: 8, pollSeconds: 30 },
  codeMemory: { maxFiles: 2000 },
  leadIdleGraceSeconds: 0.001,
  leadConsultMinutes: 5,
  leadDirectConsult: true,
  leadDirectConsultMinutes: 20,
  leadStrictIdleGuard: true,
  autoScopeReplan: true,
  jobTimeoutMinutes: 45,
  idleGraceSeconds: 30,
  blockedGraceSeconds: 90,
  contextCheckSeconds: 60,
};

const task = (id, scope, deps = []) => ({ id, objective: `Complete ${id}`, scope, dependsOn: deps, profile: 'standard' });

const recReport = (candidate) => ({
  jobId: 'plan',
  status: 'DONE',
  inputSha: candidate,
  workerCount: 1,
  tasks: [task('wire', ['app/root.html']), task('validate', ['tests/root.test'], ['wire'])],
  coverage: [{ oldTask: 'old', newTasks: ['wire', 'validate'] }],
});

function makeRepo(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ph-rec-eng-'));
  const cleanup = {};
  t.after(() => { cleanup.close?.(); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); });
  const project = path.join(dir, 'project');
  fs.mkdirSync(project);
  git(project, 'init', '-b', 'main');
  git(project, 'config', 'user.name', 'fixture');
  git(project, 'config', 'user.email', 'fixture@local.invalid');
  fs.writeFileSync(path.join(project, 'base.txt'), 'base');
  git(project, 'add', '.');
  git(project, 'commit', '-m', 'base');
  const base = head(project);
  const candidatePath = path.join(dir, 'candidate');
  const workerPath = path.join(dir, 'worker');
  const candidateBranch = 'phaseherd/test/integration';
  const workerBranch = 'phaseherd/test/w01';
  git(project, 'worktree', 'add', '-b', candidateBranch, candidatePath, base);
  git(project, 'worktree', 'add', '-b', workerBranch, workerPath, base);
  fs.writeFileSync(path.join(candidatePath, 'already-integrated.txt'), 'accepted');
  git(candidatePath, 'add', '.');
  git(candidatePath, 'commit', '-m', 'integrated');
  const candidate = head(candidatePath);
  git(workerPath, 'merge', '--ff-only', candidate);
  fs.writeFileSync(path.join(workerPath, 'partial.txt'), 'preserve this');
  git(workerPath, 'add', '.');
  git(workerPath, 'commit', '-m', 'blocked partial');
  const saved = head(workerPath);
  return { dir, project, base, candidatePath, candidateBranch, workerPath, workerBranch, candidate, saved, cleanup };
}

const automatic = process.env.PHASEHERD_TEST_AUTO === '1';

test(`engine: ${automatic ? 'automatic strategist REPLAN' : 'operator replan-task'} recovers blocked task in place and preserves focused Lead`, async (t) => {
  const r = makeRepo(t);
  const stateDir = path.join(r.dir, 'state');
  for (const d of ['jobs', 'reports', 'memory']) fs.mkdirSync(path.join(stateDir, d), { recursive: true });
  const db = new Store(stateDir, true);
  r.cleanup.close = () => db.close();

  const mk = (role, cwd, extra = {}) => ({
    role,
    name: `test-${role}`,
    provider: role === 'worker' ? 'opencode' : 'codex',
    providerName: role === 'worker' ? 'OpenCode' : 'Codex',
    model: 'model',
    effort: 'provider-default',
    expected: role === 'worker' ? 'opencode' : 'codex',
    paneId: `pane-${role}`,
    terminalId: `term-${role}`,
    cwd,
    provision: 'started',
    ...extra,
  });

  const s = {
    version: 4,
    stage: 'WORK',
    runId: 'test',
    project: r.project,
    stateDir,
    kit: PACKAGE_ROOT,
    candidate: r.candidate,
    candidatePath: r.candidatePath,
    candidateBranch: r.candidateBranch,
    baseline: r.base,
    phaseBase: r.base,
    roadmap: [{ id: 'p03', title: 'Landing', acceptance: ['Actual root route'] }],
    phaseIndex: 0,
    revision: 1,
    manualPause: false,
    seq: 0,
    memory: { sha: r.candidate },
    phases: [{ id: 'p01' }, { id: 'p02' }],
    reviewHistory: [],
    protectedPaths: cfg.protectedPaths,
    paused: 'Lead outside authorized job: soft stop requested. Use lead-consult for intentional consultation.',
    agents: [
      mk('lead', r.project),
      mk('strategist', r.candidatePath),
      mk('reviewer', r.candidatePath),
      mk('supervisor', r.candidatePath),
      mk('worker', r.workerPath, { name: 'test-w01', branch: r.workerBranch, assignedProfile: 'standard', mode: 'tui' }),
    ],
    jobs: {
      done: { id: 'done', kind: 'worker', status: 'accepted', integrated: true },
      blocked: {
        id: 'blocked',
        kind: 'worker',
        status: 'sent',
        attempt: 2,
        issue: 'Production wiring requires additional scope',
        agent: 'test-w01',
        inputSha: r.candidate,
        scope: ['tests'],
        body: 'Validate actual root',
        phase: 'p03',
      },
    },
    batch: {
      workerCount: 1,
      tasks: [
        { ...task('done', ['app/header.html']), integrated: true, jobId: 'done' },
        { ...task('old', ['tests']), integrated: false, jobId: 'blocked' },
      ],
    },
  };

  atomicWrite(path.join(stateDir, 'request.json'), { objective: 'fixture', acceptance: ['root'] });
  atomicWrite(path.join(stateDir, 'reports', 'blocked-a2.json'), {
    jobId: 'blocked',
    attempt: 2,
    inputSha: r.candidate,
    status: 'BLOCKED',
    summary: 'Production wiring requires additional scope',
    commit: r.saved,
    blocker: { kind: 'scope', requiredPaths: ['app/root.html'] },
  });

  if (automatic) {
    s.jobs['blocked-supervise-a2-c1'] = {
      id: 'blocked-supervise-a2-c1',
      kind: 'supervise',
      agent: 'test-supervisor',
      target: 'blocked',
      status: 'accepted',
      report: { decision: 'ESCALATE', status: 'DONE', reason: 'scope', advice: 'replan' },
    };
    s.jobs['blocked-advice-a2'] = {
      id: 'blocked-advice-a2',
      kind: 'advice',
      agent: 'test-strategist',
      target: 'blocked',
      status: 'accepted',
      report: { decision: 'REPLAN', status: 'DONE', reason: 'scope', advice: 'plan legitimate missing paths' },
    };
  }
  db.save(s, 'fixture');
  if (!automatic) db.enqueue('replan-task', 'blocked');

  const h = await import('../src/herdr.mjs');
  const q = await import('../src/quota.mjs');
  const prompts = [];
  const interrupts = [];
  let leadWorking = true;

  mock.module(new URL('../src/herdr.mjs', import.meta.url).href, {
    namedExports: {
      ...h,
      listAgents: () =>
        s.agents.map((a) => ({
          name: a.name,
          agent: a.expected,
          terminal_id: a.terminalId,
          pane_id: a.paneId,
          agent_status: a.role === 'lead' && leadWorking ? 'working' : 'idle',
          focused: a.role === 'lead',
        })),
      sendSoftInterrupt: (name) => interrupts.push(name),
      readVisible: () => '',
      sendPrompt: (name, prompt) => {
        const m = prompt.match(/^Controller job (.+) attempt (\d+)\./);
        assert.ok(m);
        const j = JSON.parse(fs.readFileSync(path.join(stateDir, 'jobs', `${m[1]}-a${m[2]}.json`), 'utf8'));
        prompts.push(j.id);
        const rep = { jobId: j.id, attempt: j.attempt, inputSha: j.inputSha, status: 'DONE', summary: 'fixture completed' };
        if (j.kind === 'plan') {
          Object.assign(rep, recReport(r.candidate), { jobId: j.id, attempt: j.attempt });
        } else if (j.kind === 'worker') {
          assert.ok(Array.isArray(j.recoveryEvidence) && j.recoveryEvidence.length === 1);
          assert.equal(j.recoveryEvidence[0].matchedOldTask, true);
          const a = s.agents.find((x) => x.name === name);
          const file = j.scope[0];
          fs.mkdirSync(path.dirname(path.join(a.cwd, file)), { recursive: true });
          fs.writeFileSync(path.join(a.cwd, file), `fixture ${file}`);
          git(a.cwd, 'add', file);
          git(
            a.cwd,
            '-c', `user.name=${a.name}`,
            '-c', 'user.email=agent@local.invalid',
            'commit',
            '-m', 'fixture repair',
            '-m', Object.entries(j.trailers).map(([k, v]) => `${k}: ${v}`).join('\n')
          );
          Object.assign(rep, { commit: head(a.cwd), tests: [{ command: 'fixture check', exitCode: 0 }] });
        } else {
          throw Error(`unexpected job ${j.kind}`);
        }
        atomicWrite(j.reportPath, rep);
      },
    },
  });

  mock.module(new URL('../src/quota.mjs', import.meta.url).href, {
    namedExports: {
      ...q,
      probeQuotas: async () => [{ name: 'fixture', supported: true, remaining: 90, provider: 'codex', telemetryType: 'account_quota' }],
    },
  });

  const { engine } = await import('../src/engine.mjs');
  const save = db.save.bind(db);
  db.save = (state, ev, d) => {
    save(state, ev, d);
    if (ev === 'lead-focused-consult-window') leadWorking = false;
    if (state.stage === 'REVIEW_PREP') process.emit('SIGINT');
  };
  const timeout = setTimeout(() => process.emit('SIGINT'), 12000);
  try {
    await engine(db, s, cfg, { pollMs: 5 });
  } finally {
    clearTimeout(timeout);
  }

  assert.equal(s.stage, 'REVIEW_PREP');
  assert.equal(s.phases.length, 2);
  assert.equal(s.jobs.done.integrated, true);
  assert.equal(s.jobs.blocked.status, 'superseded');
  assert.equal(s.replanHistory.length, 1);
  assert.equal(s.replanHistory[0].source, automatic ? 'strategist' : 'operator');
  assert.equal(s.batch.tasks.every((x) => x.integrated), true);
  assert.equal(git(r.project, 'rev-parse', r.workerBranch), r.saved);
  assert.ok(fs.existsSync(path.join(r.candidatePath, 'app/root.html')));
  assert.ok(fs.existsSync(path.join(r.candidatePath, 'tests/root.test')));
  assert.equal(interrupts.includes('test-lead'), false);
  assert.equal(prompts.length, 3);
  assert.ok(db.events(100).some((e) => e.event === 'lead-focused-consult-window'));
  assert.ok(db.events(100).some((e) => e.event === 'legacy-lead-attention-cleared'));
  assert.ok(db.events(100).some((e) => e.event === 'scope-replanned'));
  assert.ok(clean(r.candidatePath));
});
