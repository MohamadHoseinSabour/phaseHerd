import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { PACKAGE_ROOT, atomicWrite, clean, git, head, readJson } from '../src/core.mjs';
import { createDefaultConfig, validateConfig } from '../src/config.mjs';
import { Store } from '../src/store.mjs';
import { buildFastFixPlan, phasePlan } from '../src/plan.mjs';
import { sanitizeDashboardState } from '../src/dashboard.mjs';
import {
  buildRecoveryEvidence,
  canUseWorkerBase,
  classifyBlocker,
  detectScopeConflict,
  installRecoveryPlan,
  prepareWorkerBase,
  requestScopeReplan,
  summarizeRunStatus,
  validateRecoveryPlan,
} from '../src/recovery.mjs';

const cfg = {
  maxWorkers: 2,
  maxTasksPerPhase: 20,
  maxRetries: 2,
  maxScopeReplansPerPhase: 2,
  workerProfiles: [{ id: 'standard', provider: 'opencode', model: 'opencode/deepseek-v4.1-flash-free' }],
  protectedPaths: ['.phaseherd', 'private/settings'],
  quota: { policy: 'conservative', stopRemainingPercent: 5, dispatchRemainingPercent: 8, pollSeconds: 30 },
};

const task = (id, scope, deps = []) => ({
  id,
  objective: `Complete ${id}`,
  scope,
  dependsOn: deps,
  profile: 'standard',
});

const fixtureState = () => ({
  stage: 'WORK',
  runId: 'ph-test',
  roadmap: [{ id: 'p03', title: 'Landing', acceptance: ['Actual root route'] }],
  phaseIndex: 0,
  revision: 1,
  candidate: 'a'.repeat(40),
  protectedPaths: cfg.protectedPaths,
  jobs: {
    done: { id: 'done', kind: 'worker', status: 'accepted', integrated: true, integrationSha: 'c'.repeat(40) },
    blocked: { id: 'blocked', kind: 'worker', status: 'sent', attempt: 2, issue: 'Worker changed files beyond declared scope: app/root.html' },
  },
  batch: {
    workerCount: 1,
    tasks: [
      { ...task('done', ['app/header.html']), integrated: true, jobId: 'done' },
      { ...task('old', ['tests']), integrated: false, jobId: 'blocked' },
    ],
  },
});

const recReport = (s) => ({
  jobId: 'plan',
  status: 'DONE',
  inputSha: s.candidate,
  workerCount: 1,
  tasks: [task('wire', ['app/root.html']), task('validate', ['tests/root.test'], ['wire'])],
  coverage: [{ oldTask: 'old', newTasks: ['wire', 'validate'] }],
});

// 1. Blocker classification & scope-conflict detection
{
  const p = cfg.protectedPaths;
  assert.equal(classifyBlocker({ kind: 'worker', issue: 'Invalid report/evidence: Worker changed protected paths: .phaseherd/config.json' }, null, p).kind, 'protected_path');
  assert.equal(detectScopeConflict({ kind: 'worker', issue: 'Invalid report/evidence: Worker changed protected paths: private/settings/a.env' }, null, p), false);
  assert.equal(detectScopeConflict({ kind: 'worker', issue: 'Blocked', }, { status: 'BLOCKED', blocker: { kind: 'scope', requiredPaths: ['private/settings/a.env'] } }, p), false);
  assert.equal(detectScopeConflict({ kind: 'worker', issue: 'Invalid report/evidence: Worker changed files beyond declared scope: app/root.html' }, null, p), true);
  assert.equal(detectScopeConflict({ kind: 'worker', issue: 'Blocked' }, { status: 'BLOCKED', summary: 'Need edit', blocker: { kind: 'scope', requiredPaths: ['app/root.html'] } }, p), true);
  assert.equal(detectScopeConflict({ kind: 'worker', issue: 'Blocked' }, { status: 'BLOCKED', summary: 'Missing upstream API', blocker: { kind: 'dependency' } }, p), true);
  assert.equal(classifyBlocker({ kind: 'worker', issue: 'PostgreSQL / Docker unavailable' }, null, p).kind, 'environment');
  assert.equal(classifyBlocker({ kind: 'worker', issue: 'Quota reserve buffer active' }, null, p).kind, 'quota');
  assert.equal(classifyBlocker({ kind: 'worker', issue: 'Human approval required for migration' }, null, p).kind, 'human_approval');
  assert.equal(classifyBlocker({ kind: 'worker', issue: 'Session missing', issueKind: 'session' }, null, p).kind, 'session');
  assert.equal(classifyBlocker({ kind: 'worker', issue: 'Job exceeded timeout', issueKind: 'timeout' }, null, p).kind, 'timeout');
  assert.equal(classifyBlocker({ kind: 'worker', issue: 'Delivery uncertain', issueKind: 'uncertain' }, null, p).kind, 'uncertain_side_effect');
  assert.equal(classifyBlocker({ kind: 'worker', issue: 'Idle without a valid completion report', issueKind: 'idle' }, null, p).kind, 'idle_no_report');
  assert.equal(classifyBlocker({ kind: 'worker', issue: 'Provider error 503' }, null, p).kind, 'provider_failure');
}

// 2. Replan preserves integrated work, audit history, review revision & builds recoveryEvidence
{
  const s = fixtureState();
  assert.equal(requestScopeReplan(s, cfg, 'blocked'), true);
  assert.equal(requestScopeReplan(s, cfg, 'blocked'), false); // idempotent repeat
  assert.throws(() => requestScopeReplan(s, cfg, 'done'), /unfinished/);
  const oldBatch = structuredClone(s.batch);
  s.stage = 'RECOVERY_PLAN';
  s.replan = {
    ...s.replanRequest,
    revision: 1,
    candidate: s.candidate,
    remaining: [{
      ...s.batch.tasks[1],
      evidence: {
        branch: 'phaseherd/ph-test/w01',
        head: 'b'.repeat(40),
        clean: true,
        reportFile: 'reports/blocked-a2.json',
        scope: ['tests'],
        issue: 'Out of scope',
        report: { blocker: { kind: 'scope', requiredPaths: ['app/root.html'] } },
      },
    }],
  };
  installRecoveryPlan(s, cfg, recReport(s));
  assert.equal(s.stage, 'WORK');
  assert.equal(s.revision, 1);
  assert.equal(s.jobs.done.integrated, true);
  assert.equal(s.jobs.blocked.status, 'superseded');
  assert.equal(s.replanHistory.length, 1);
  assert.equal(s.replanHistory[0].preservedIntegrated.length, 1);
  assert.equal(s.replanHistory[0].preservedIntegrated[0].id, 'done');
  assert.equal(s.batch.tasks[0].jobId, 'p-p03-r1-replan1-task-wire');
  assert.deepEqual(s.batch.tasks[1].dependsOn, ['wire']);
  assert.equal(s.replanHistory[0].remaining[0].id, oldBatch.tasks[1].id);
  const ev = buildRecoveryEvidence(s, s.batch.tasks[0]);
  assert.equal(ev.length, 1);
  assert.equal(ev[0].matchedOldTask, true);
  assert.deepEqual(ev[0].evidence.blocker.requiredPaths, ['app/root.html']);
}

// 3. Reject missing coverage, duplicate coverage, unknown coverage, overlap without deps, cycles, protected parent dir, SHA mismatch
{
  const s = fixtureState();
  requestScopeReplan(s, cfg, 'blocked');
  s.stage = 'RECOVERY_PLAN';
  s.replan = { ...s.replanRequest, revision: 1, candidate: s.candidate, remaining: [s.batch.tasks[1]] };
  const r = recReport(s);
  assert.throws(() => validateRecoveryPlan(s, cfg, { ...r, coverage: [] }), /map every/);
  assert.throws(() => validateRecoveryPlan(s, cfg, { ...r, coverage: [{ oldTask: 'ghost', newTasks: ['wire'] }] }), /unknown task/);
  assert.throws(() => validateRecoveryPlan(s, cfg, { ...r, coverage: [{ oldTask: 'old', newTasks: ['wire'] }, { oldTask: 'old', newTasks: ['validate'] }] }), /Duplicate recovery/);
  assert.throws(() => validateRecoveryPlan(s, cfg, { ...r, tasks: [task('wire', ['private']), task('validate', ['tests'], ['wire'])] }), /protected/);
  assert.throws(() => phasePlan({ workerCount: 1, tasks: [task('a', ['app']), task('b', ['app/root.html'])] }, cfg), /dependency/);
  assert.throws(() => phasePlan({ workerCount: 1, tasks: [task('a', ['a'], ['b']), task('b', ['b'], ['a'])] }, cfg), /Cyclic/);
  assert.throws(() => validateRecoveryPlan(s, cfg, { ...r, inputSha: 'b'.repeat(40) }), /candidate changed/);
}

// 4. Bounded replan cap
{
  const s = fixtureState();
  s.replanHistory = [{ phase: 'p03', number: 1 }, { phase: 'p03', number: 2 }];
  assert.throws(() => requestScopeReplan(s, cfg, 'blocked'), /limit reached/);
}

// 5. Fast Fix requires scopeComplete: true and checks protected parent paths
{
  const f = { message: 'fix caller', scope: ['app/root.html'] };
  assert.equal(buildFastFixPlan([f], cfg, 2), null);
  assert.ok(buildFastFixPlan([{ ...f, scopeComplete: true }], cfg, 2));
  assert.equal(buildFastFixPlan([{ ...f, scopeComplete: true, scope: ['private'] }], cfg, 2), null);
}

// 6. Status classification separates Lead attention from real project blocker
{
  const base = { stage: 'WORK', roadmap: [{ id: 'p01' }], phaseIndex: 0, jobs: {}, phases: [], manualPause: false };
  assert.equal(summarizeRunStatus(base).code, 'working');
  assert.equal(summarizeRunStatus({ ...base, manualPause: true }).code, 'waiting_authorization');
  assert.equal(summarizeRunStatus({ ...base, paused: 'Quota reserve buffer active (6%): no new dispatch.', leadAttention: 'Lead outside authorized job' }).code, 'waiting_quota');
  assert.equal(summarizeRunStatus({ ...base, paused: 'Quota reserve buffer active (6%): no new dispatch.', leadAttention: 'Lead notice' }).projectBlocker, 'Quota reserve buffer active (6%): no new dispatch.');
  assert.equal(summarizeRunStatus({ ...base, replanRequest: { target: 'j1' } }).code, 'replanning_task');
  assert.equal(summarizeRunStatus({ ...base, stage: 'RECOVERY_PLAN', replan: { target: 'j1' } }).code, 'replanning_task');
  assert.equal(summarizeRunStatus({ ...base, stage: 'REVIEW' }).code, 'waiting_review');
  assert.equal(summarizeRunStatus({ ...base, stage: 'PHASE_VERIFY' }).code, 'waiting_verification');
  assert.equal(summarizeRunStatus({ ...base, stage: 'FINAL_VERIFY', paused: 'Final verificationCommands is empty.' }).code, 'waiting_environment');
  assert.equal(summarizeRunStatus({ ...base, mergeIntent: { job: 'j1' } }).code, 'recovering_task');
  assert.equal(summarizeRunStatus({ ...base, batch: { tasks: [{ id: 'a', integrated: false, dependsOn: ['b'] }, { id: 'b', integrated: false, dependsOn: ['a'] }] } }).code, 'waiting_dependencies');
  assert.equal(summarizeRunStatus({ ...base, stage: 'COMPLETE', final: { verdict: 'APPROVED' } }).code, 'complete');
}

// 7. Backward compatibility: v1.0.0 config omitting new keys validates cleanly
{
  const v100Cfg = createDefaultConfig({ preset: 'codex-opencode' });
  delete v100Cfg.leadDirectConsult;
  delete v100Cfg.leadDirectConsultMinutes;
  delete v100Cfg.autoScopeReplan;
  delete v100Cfg.maxScopeReplansPerPhase;
  assert.equal(validateConfig(v100Cfg).valid, true);
  v100Cfg.maxScopeReplansPerPhase = 99;
  assert.throws(() => validateConfig(v100Cfg), /maxScopeReplansPerPhase/);
}

// 8. Real Git: preserve divergent branch, reject dirty/unexpected, resume interrupted branch switch
function makeRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ph-rec-'));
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
  fs.writeFileSync(path.join(candidatePath, 'accepted.txt'), 'accepted');
  git(candidatePath, 'add', '.');
  git(candidatePath, 'commit', '-m', 'accepted');
  const candidate = head(candidatePath);
  git(workerPath, 'merge', '--ff-only', candidate);
  fs.writeFileSync(path.join(workerPath, 'partial.txt'), 'preserve this');
  git(workerPath, 'add', '.');
  git(workerPath, 'commit', '-m', 'blocked partial');
  const saved = head(workerPath);
  return { dir, project, candidatePath, workerPath, candidateBranch, workerBranch, candidate, saved };
}

{
  const r = makeRepo();
  try {
    const a = { name: 'test-w01', cwd: r.workerPath, branch: r.workerBranch };
    const events = [];
    const s = { runId: 'test', candidate: r.candidate, seq: 1, replanHistory: [] };
    assert.equal(canUseWorkerBase(s, a), false);
    assert.throws(() => prepareWorkerBase(s, a, () => {}), /Unexpected divergent/);
    s.replanHistory = [{ remaining: [{ evidence: { branch: a.branch, head: r.saved } }] }];
    assert.equal(canUseWorkerBase(s, a), true);
    prepareWorkerBase(s, a, (ev) => { events.push(ev); s.seq++; });
    assert.deepEqual(events, ['worker-branch-switch-intent', 'worker-branch-preserved']);
    assert.equal(head(a.cwd), s.candidate);
    assert.equal(git(r.project, 'rev-parse', r.workerBranch), r.saved);
    assert.equal(git(r.project, 'show', `${r.saved}:partial.txt`), 'preserve this');
    fs.writeFileSync(path.join(a.cwd, 'dirty.txt'), 'keep');
    assert.equal(canUseWorkerBase(s, a), false);
    assert.throws(() => prepareWorkerBase(s, a, () => {}), /dirty/);
  } finally {
    fs.rmSync(r.dir, { recursive: true, force: true });
  }
}

{
  const r = makeRepo();
  try {
    const a = { name: 'test-w01', cwd: r.workerPath, branch: r.workerBranch };
    const x = { fromBranch: a.branch, fromSha: r.saved, toBranch: 'phaseherd/test/w01-resumed', toSha: r.candidate };
    a.baseSwitch = x;
    git(a.cwd, 'switch', '-c', x.toBranch, x.toSha);
    prepareWorkerBase({ runId: 'test', candidate: r.candidate, seq: 2 }, a, () => {});
    assert.equal(a.branch, x.toBranch);
    assert.equal(a.baseSwitch, undefined);
    assert.equal(git(r.project, 'rev-parse', r.workerBranch), r.saved);
  } finally {
    fs.rmSync(r.dir, { recursive: true, force: true });
  }
}

// 9. Real SQLite, dashboard sanitization, and Persian UTF-8 round-trip (including BOM)
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ph-utf8-'));
  const db = new Store(dir, true);
  try {
    const persian = 'گزارش وضعیت فارسی — بازبرنامه‌ریزی وظیفه مسدودشده';
    const s = fixtureState();
    s.roadmap[0].title = persian;
    s.leadAttention = 'مشورت مستقیم محدود فعال است';
    db.save(s, 'utf8-check', { note: persian });
    assert.equal(db.load().roadmap[0].title, persian);
    assert.equal(db.events(10)[0].detail.note, persian);
    const id = db.enqueue('replan-task', 'blocked');
    assert.equal(db.pending()[0].id, id);
    const bk = db.backup('before-scope-replan');
    assert.ok(fs.existsSync(bk));
    db.complete(id, 'OK');
    assert.equal(db.pending().length, 0);
    assert.throws(() => db.enqueue('replan-task'), /target/);

    const dash = sanitizeDashboardState(db.load(), db);
    assert.equal(dash.phase, persian);
    assert.equal(dash.leadAttention, 'مشورت مستقیم محدود فعال است');
    assert.equal(dash.statusSummary.code, 'recovering_task');
    assert.equal(dash.jobs.find((j) => j.id === 'blocked').blocker.kind, 'scope');

    // BOM + UTF-8 JSON round-trip
    const utfFile = path.join(dir, 'fa.json');
    atomicWrite(utfFile, { text: persian });
    assert.equal(readJson(utfFile).text, persian);
    fs.writeFileSync(utfFile, '\uFEFF' + JSON.stringify({ text: persian }), 'utf8');
    assert.equal(readJson(utfFile).text, persian);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// 10. CLI malformed arguments return clear messages (never ERR_INVALID_ARG_TYPE)
{
  const cli = path.join(PACKAGE_ROOT, 'bin', 'phaseherd.mjs');
  const runCli = (...args) => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8' });

  const badCases = [
    [['status', '--project'], /--project requires a value/i],
    [['status', '--project', '--json'], /--project requires a value/i],
    [['status', '--project='], /--project requires a non-empty value/i],
    [['recover'], /Usage: phaseherd recover/i],
    [['recover', 'bogus-action'], /Usage: phaseherd recover/i],
    [['recover', 'replan-task'], /requires a target ID/i],
    [['retry'], /Usage: phaseherd retry/i],
  ];
  for (const [args, re] of badCases) {
    const res = runCli(...args);
    assert.notEqual(res.status, 0, `Expected non-zero exit for ${args.join(' ')}`);
    assert.ok(!/ERR_INVALID_ARG_TYPE|type boolean \(true\)/i.test(res.stderr), `Raw TypeError leaked for ${args.join(' ')}: ${res.stderr}`);
    assert.match(res.stderr, re, `Unexpected stderr for ${args.join(' ')}: ${res.stderr}`);
  }
}

console.log('PASS recovery: blocker classification, scope replan validation, Git branch preservation, SQLite checkpoint, UTF-8/BOM round-trip, dashboard state, v1.0.0 config compat, CLI validation');
