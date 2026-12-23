import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { atomicWrite, clean, git, head, PACKAGE_ROOT } from '../src/core.mjs';
import { Store } from '../src/store.mjs';
import { reopenPhaseTransactional } from '../src/recovery.mjs';

function makeRepo(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ph-reopen-eng-'));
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
  const baseline = head(project);

  const stateDir = path.join(dir, 'state');
  for (const d of ['jobs', 'reports', 'memory', 'worktrees']) fs.mkdirSync(path.join(stateDir, d), { recursive: true });
  const candidatePath = path.join(stateDir, 'worktrees', 'integration');
  const workerPath = path.join(stateDir, 'worktrees', 'w01');
  const candidateBranch = 'phaseherd/test/integration';
  const workerBranch = 'phaseherd/test/w01';
  git(project, 'worktree', 'add', '-b', candidateBranch, candidatePath, baseline);

  fs.writeFileSync(path.join(candidatePath, 'p01.txt'), 'p01');
  git(candidatePath, 'add', 'p01.txt');
  git(candidatePath, 'commit', '-m', 'p01');
  const p01Sha = head(candidatePath);
  git(project, 'tag', 'phaseherd/test/phase-p01', p01Sha);

  fs.writeFileSync(path.join(candidatePath, 'content.md'), 'minor defect');
  git(candidatePath, 'add', 'content.md');
  git(candidatePath, 'commit', '-m', 'p03 candidate r3');
  const candidate = head(candidatePath);

  git(project, 'worktree', 'add', '-b', workerBranch, workerPath, candidate);
  return { dir, project, stateDir, baseline, p01Sha, candidate, candidatePath, candidateBranch, workerPath, workerBranch, cleanup };
}

test('engine: review limit enters recoverable REVIEW_LIMIT, reopen authorizes r4 with fresh independent review and fresh final-r2 job', async (t) => {
  const r = makeRepo(t);
  const db = new Store(r.stateDir, true);
  r.cleanup.close = () => db.close();

  const cfg = {
    maxWorkers: 1,
    maxTasksPerPhase: 20,
    maxRetries: 1,
    maxReviewRounds: 3,
    fastFixEnabled: true,
    workerProfiles: [{ id: 'standard', provider: 'opencode', model: 'opencode/deepseek-v4.1-flash-free' }],
    protectedPaths: ['.phaseherd'],
    quota: { policy: 'conservative', stopRemainingPercent: 5, dispatchRemainingPercent: 8, pollSeconds: 30 },
    codeMemory: { maxFiles: 2000 },
    leadIdleGraceSeconds: 30,
    leadConsultMinutes: 5,
    leadDirectConsult: true,
    leadDirectConsultMinutes: 20,
    jobTimeoutMinutes: 45,
    idleGraceSeconds: 30,
    blockedGraceSeconds: 90,
    contextCheckSeconds: 60,
    verificationTimeoutMinutes: 5,
    verificationCommands: [{ exe: process.execPath, args: ['-e', 'process.exit(0)'] }],
    phaseChecks: {},
  };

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

  const baseIdxPath = path.join(r.stateDir, 'memory', 'phase-p03-base.json');
  atomicWrite(baseIdxPath, { sha: r.p01Sha, mode: 'fallback', symbols: [], files: 1, skipped: [] });
  const dupPath = path.join(r.stateDir, 'memory', 'p-p03-r3-review.json');
  atomicWrite(dupPath, { base: r.p01Sha, candidate: r.candidate, duplicates: [] });
  atomicWrite(path.join(r.stateDir, 'request.json'), { objective: 'fixture', acceptance: ['clean content'] });

  const s = {
    version: 4,
    stage: 'REVIEW',
    runId: 'test',
    project: r.project,
    stateDir: r.stateDir,
    kit: PACKAGE_ROOT,
    baseline: r.baseline,
    phaseBase: r.p01Sha,
    candidate: r.candidate,
    candidatePath: r.candidatePath,
    candidateBranch: r.candidateBranch,
    roadmap: [
      { id: 'p01', title: 'Phase 1', objective: 'Init', acceptance: ['ok'] },
      { id: 'p03', title: 'Phase 3', objective: 'Content', acceptance: ['clean content'] },
    ],
    phaseIndex: 1,
    revision: 3,
    phases: [{ id: 'p01', title: 'Phase 1', base: r.baseline, sha: r.p01Sha, tag: 'phaseherd/test/phase-p01' }],
    reviewHistory: [],
    duplicateReport: dupPath,
    protectedPaths: cfg.protectedPaths,
    manualPause: false,
    paused: null,
    seq: 5,
    memory: { sha: r.candidate },
    agents: [
      mk('lead', r.project),
      mk('strategist', r.candidatePath),
      mk('reviewer', r.candidatePath),
      mk('supervisor', r.candidatePath),
      mk('worker', r.workerPath, { name: 'test-w01', branch: r.workerBranch, assignedProfile: 'standard', mode: 'tui' }),
    ],
    jobs: {},
  };

  // Seed a historical NOT APPROVED final artifact to verify final-r2 is used later
  s.finalHistory = [{
    archivedAt: new Date().toISOString(),
    verdict: 'NOT APPROVED',
    candidate: r.candidate,
    archivedJobKey: 'final-superseded-1',
  }];
  s.jobs['final-superseded-1'] = { id: 'final', originalId: 'final', kind: 'final', status: 'superseded' };
  db.save(s, 'fixture');

  const h = await import('../src/herdr.mjs');
  const q = await import('../src/quota.mjs');
  const dispatched = [];
  let quotaRemaining = 85;
  let sawReviewLimit = false;
  let blockedByQuota = false;

  mock.module(new URL('../src/herdr.mjs', import.meta.url).href, {
    namedExports: {
      ...h,
      listAgents: () =>
        s.agents.map((a) => ({
          name: a.name,
          agent: a.expected,
          terminal_id: a.terminalId,
          pane_id: a.paneId,
          agent_status: 'idle',
        })),
      sendSoftInterrupt: () => {},
      readVisible: () => '',
      sendPrompt: (name, prompt) => {
        const m = prompt.match(/^Controller job (.+) attempt (\d+)\./);
        assert.ok(m);
        const j = JSON.parse(fs.readFileSync(path.join(r.stateDir, 'jobs', `${m[1]}-a${m[2]}.json`), 'utf8'));
        dispatched.push(j.id);
        if (j.id === 'p-p03-r3-review') {
          atomicWrite(j.reportPath, {
            jobId: j.id,
            attempt: j.attempt,
            inputSha: j.inputSha,
            status: 'CHANGES_REQUIRED',
            summary: 'One minor content defect',
            findings: [{ message: 'Fix minor defect in content.md', scope: ['content.md'], scopeComplete: true }],
            tests: [{ command: 'review check', exitCode: 0 }],
            duplicateDispositions: [],
          });
        } else if (j.id === 'p-p03-r4-task-fastfix-r4') {
          // Verify resumed from current candidate, NOT baseline
          assert.equal(j.inputSha, r.candidate);
          const a = s.agents.find((x) => x.name === name);
          fs.writeFileSync(path.join(a.cwd, 'content.md'), 'clean content');
          git(a.cwd, 'add', 'content.md');
          git(
            a.cwd,
            '-c', `user.name=${a.name}`,
            '-c', 'user.email=agent@local.invalid',
            'commit',
            '-m', 'fix minor content defect',
            '-m', Object.entries(j.trailers).map(([k, v]) => `${k}: ${v}`).join('\n')
          );
          atomicWrite(j.reportPath, {
            jobId: j.id,
            attempt: j.attempt,
            inputSha: j.inputSha,
            status: 'DONE',
            summary: 'Fixed content defect',
            commit: head(a.cwd),
            tests: [{ command: 'check', exitCode: 0 }],
          });
        } else if (j.id === 'p-p03-r4-review') {
          // Independent review MUST run on the new candidate SHA
          assert.notEqual(j.inputSha, r.candidate);
          atomicWrite(j.reportPath, {
            jobId: j.id,
            attempt: j.attempt,
            inputSha: j.inputSha,
            status: 'APPROVED',
            summary: 'All defects fixed',
            findings: [],
            tests: [{ command: 'review check', exitCode: 0 }],
            duplicateDispositions: [],
          });
        } else if (j.kind === 'final') {
          assert.equal(j.id, 'final-r2'); // MUST NOT reuse 'final'
          fs.writeFileSync(path.join(r.stateDir, 'final-report.html'), '<html><body>APPROVED</body></html>', 'utf8');
          atomicWrite(j.reportPath, {
            jobId: j.id,
            attempt: j.attempt,
            inputSha: j.inputSha,
            status: 'DONE',
            summary: 'Final APPROVED summary',
          });
        } else {
          throw Error(`Unexpected job: ${j.id} (${j.kind})`);
        }
      },
    },
  });

  mock.module(new URL('../src/quota.mjs', import.meta.url).href, {
    namedExports: {
      ...q,
      probeQuotas: async () => [{ name: 'fixture', supported: true, remaining: quotaRemaining, provider: 'codex', telemetryType: 'account_quota' }],
    },
  });

  const { engine } = await import('../src/engine.mjs');
  const origSave = db.save.bind(db);
  db.save = (state, ev, d) => {
    origSave(state, ev, d);
    if (ev === 'stage' && d.stage === 'REVIEW_LIMIT') {
      sawReviewLimit = true;
      assert.equal(fs.existsSync(path.join(r.stateDir, 'final.json')), false);
      // Enqueue operator reopen-phase command on the live controller
      db.enqueue('reopen-phase', 'p03');
    }
    if (ev === 'phase-reopened') {
      assert.equal(state.revision, 4);
      assert.equal(state.candidate, r.candidate);
      assert.equal(state.phaseBase, r.p01Sha);
      assert.equal(state.stage, 'WORK');
    }
    if (ev === 'stage' && d.stage === 'COMPLETE') {
      // Nothing left to do; engine returns on its own
    }
  };

  const timeout = setTimeout(() => process.emit('SIGINT'), 15000);
  try {
    await engine(db, s, cfg, { pollMs: 5 });
  } finally {
    clearTimeout(timeout);
  }

  assert.equal(sawReviewLimit, true);
  assert.equal(s.stage, 'COMPLETE');
  assert.equal(s.final.verdict, 'APPROVED');
  assert.equal(s.phases.length, 2);
  assert.equal(s.revision, 4);
  assert.deepEqual(
    dispatched.filter((id) => !id.startsWith('brief-')),
    ['p-p03-r3-review', 'p-p03-r4-task-fastfix-r4', 'p-p03-r4-review', 'final-r2']
  );
  assert.ok(db.events(200).some((e) => e.event === 'phase-reopened'));
  assert.ok(clean(r.candidatePath));
  assert.ok(fs.existsSync(path.join(r.stateDir, 'final.json')));
  assert.equal(JSON.parse(fs.readFileSync(path.join(r.stateDir, 'final.json'), 'utf8')).verdict, 'APPROVED');
  void blockedByQuota;

  // Verify quota guard still blocks a reopened run from dispatching when quota is low
  const db2 = new Store(r.stateDir, false);
  const s2 = db2.load();
  const updatedCandidate = head(r.candidatePath);
  s2.stage = 'REVIEW_LIMIT';
  s2.phases = [{ id: 'p01', title: 'Phase 1', base: r.baseline, sha: r.p01Sha, tag: 'phaseherd/test/phase-p01' }];
  s2.revision = 3;
  s2.candidate = updatedCandidate;
  s2.phaseBase = r.p01Sha;
  s2.final = undefined;
  s2.reviewHistory.push({
    phase: 'p03',
    revision: 3,
    sha: updatedCandidate,
    report: { jobId: 'p-p03-r3-review', status: 'CHANGES_REQUIRED', findings: [{ message: 'fix', scope: ['content.md'], scopeComplete: true }] },
  });
  reopenPhaseTransactional(db2, s2, cfg, 'p03', { verifyGit: true });
  quotaRemaining = 3; // below stopRemainingPercent=5
  const beforeLen = dispatched.length;
  const origSave2 = db2.save.bind(db2);
  db2.save = (state, ev, d) => {
    origSave2(state, ev, d);
    if (ev === 'attention' && /Quota low/i.test(d.reason || '')) {
      blockedByQuota = true;
      process.emit('SIGINT');
    }
  };
  await engine(db2, s2, cfg, { pollMs: 5 });
  assert.equal(blockedByQuota, true);
  assert.equal(dispatched.length, beforeLen); // NO dispatch while quota low
  db2.close();
});
