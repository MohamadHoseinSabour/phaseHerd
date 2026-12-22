import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { PACKAGE_ROOT, atomicWrite, clean, git, head, readJson } from '../src/core.mjs';
import { createDefaultConfig, projectConfigPath, saveProjectConfig } from '../src/config.mjs';
import { Store, currentPointerPath } from '../src/store.mjs';
import {
  effectiveMaxReviewRounds,
  reopenPhaseTransactional,
  summarizeRunStatus,
  validateReopenPhase,
} from '../src/recovery.mjs';

function makeFixture({ findings, verdict = 'NOT APPROVED', stage = 'COMPLETE', reviewShaOverride = null, withFinalFiles = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ph-reopen-'));
  const home = path.join(dir, 'home');
  const project = path.join(dir, 'project');
  fs.mkdirSync(project, { recursive: true });
  fs.mkdirSync(home, { recursive: true });

  git(project, 'init', '-b', 'main');
  git(project, 'config', 'user.name', 'fixture');
  git(project, 'config', 'user.email', 'fixture@local.invalid');
  fs.writeFileSync(path.join(project, 'base.txt'), 'baseline');
  git(project, 'add', '.');
  git(project, 'commit', '-m', 'baseline');
  const baseline = head(project);

  const runId = 'ph-reopen-test';
  const prevHome = process.env.PHASEHERD_HOME;
  process.env.PHASEHERD_HOME = home;
  let stateDir;
  try {
    const pointer = currentPointerPath(project);
    stateDir = path.join(path.dirname(pointer), 'runs', runId);
    for (const d of ['worktrees', 'reports', 'jobs', 'memory']) {
      fs.mkdirSync(path.join(stateDir, d), { recursive: true });
    }
    const cfg = createDefaultConfig({ preset: 'codex-opencode', quotaPolicy: 'conservative' });
    cfg.maxReviewRounds = 3;
    cfg.fastFixEnabled = true;
    saveProjectConfig(project, cfg);

    const candidatePath = path.join(stateDir, 'worktrees', 'integration');
    const candidateBranch = `phaseherd/${runId}/integration`;
    git(project, 'worktree', 'add', '-b', candidateBranch, candidatePath, baseline);

    // Approved p01 and p02 commits
    fs.writeFileSync(path.join(candidatePath, 'p01.txt'), 'phase 1');
    git(candidatePath, 'add', 'p01.txt');
    git(candidatePath, 'commit', '-m', 'phase 1');
    const p01Sha = head(candidatePath);
    git(project, 'tag', `phaseherd/${runId}/phase-p01`, p01Sha);

    fs.writeFileSync(path.join(candidatePath, 'p02.txt'), 'phase 2');
    git(candidatePath, 'add', 'p02.txt');
    git(candidatePath, 'commit', '-m', 'phase 2');
    const phaseBase = head(candidatePath);
    git(project, 'tag', `phaseherd/${runId}/phase-p02`, phaseBase);

    // Current p03 work on candidate (revision 3)
    fs.writeFileSync(path.join(candidatePath, 'content.md'), 'minor defect line');
    git(candidatePath, 'add', 'content.md');
    git(candidatePath, 'commit', '-m', 'phase 3 candidate');
    const candidate = head(candidatePath);

    // Worker worktree with preserved commit
    const workerPath = path.join(stateDir, 'worktrees', 'w01');
    const workerBranch = `phaseherd/${runId}/w01`;
    git(project, 'worktree', 'add', '-b', workerBranch, workerPath, candidate);

    const finalObj = {
      verdict,
      candidate,
      branch: candidateBranch,
      phases: [
        { id: 'p01', title: 'Phase 1', base: baseline, sha: p01Sha, tag: `phaseherd/${runId}/phase-p01` },
        { id: 'p02', title: 'Phase 2', base: p01Sha, sha: phaseBase, tag: `phaseherd/${runId}/phase-p02` },
      ],
      paused: 'Review round limit reached; next phase blocked',
    };

    const s = {
      version: 4,
      runId,
      project,
      kit: PACKAGE_ROOT,
      stateDir,
      baseline,
      phaseBase,
      candidate,
      candidatePath,
      candidateBranch,
      roadmap: [
        { id: 'p01', title: 'Phase 1', objective: 'Init', acceptance: ['ok'] },
        { id: 'p02', title: 'Phase 2', objective: 'Core', acceptance: ['ok'] },
        { id: 'p03', title: 'Phase 3', objective: 'Content', acceptance: ['clean content'] },
        { id: 'p04', title: 'Phase 4', objective: 'Follow-up', acceptance: ['ok'] },
      ],
      phaseIndex: 2,
      revision: 3,
      phases: finalObj.phases,
      stage,
      manualPause: false,
      paused: 'Review round limit reached; next phase blocked',
      seq: 10,
      heartbeat: Date.now(),
      profiles: cfg.workerProfiles,
      maxWorkers: cfg.maxWorkers,
      protectedPaths: cfg.protectedPaths,
      agents: [],
      reviewHistory: [
        {
          phase: 'p03',
          revision: 3,
          sha: reviewShaOverride || candidate,
          report: {
            jobId: 'p-p03-r3-review',
            attempt: 1,
            inputSha: reviewShaOverride || candidate,
            status: 'CHANGES_REQUIRED',
            summary: 'One minor content defect remains',
            findings,
          },
        },
      ],
      jobs: {
        'p-p03-r3-task-t1': {
          id: 'p-p03-r3-task-t1',
          kind: 'worker',
          status: 'accepted',
          integrated: true,
          integrationSha: candidate,
          report: { commit: candidate, tests: [] },
        },
        'p-p03-r3-review': {
          id: 'p-p03-r3-review',
          kind: 'review',
          status: 'accepted',
          attempt: 1,
          inputSha: candidate,
          report: { status: 'CHANGES_REQUIRED', findings },
        },
        final: {
          id: 'final',
          kind: 'final',
          status: 'accepted',
          attempt: 1,
          inputSha: candidate,
          report: { status: 'DONE', summary: 'Premature NOT APPROVED report' },
        },
      },
      final: stage === 'COMPLETE' ? finalObj : undefined,
    };

    const db = new Store(stateDir, true);
    db.save(s, 'fixture-complete');
    db.close();
    atomicWrite(pointer, { project, stateDir, runId, version: 4 });

    if (withFinalFiles) {
      atomicWrite(path.join(stateDir, 'final.json'), finalObj);
      fs.writeFileSync(path.join(stateDir, 'final-report.html'), '<html><body>NOT APPROVED</body></html>', 'utf8');
      atomicWrite(path.join(stateDir, 'reports', 'final-a1.json'), {
        jobId: 'final',
        attempt: 1,
        inputSha: candidate,
        status: 'DONE',
        summary: 'Historical NOT APPROVED report',
      });
    }

    return { dir, home, project, stateDir, runId, baseline, p01Sha, phaseBase, candidate, candidatePath, candidateBranch, workerPath, workerBranch, cfg };
  } finally {
    if (prevHome === undefined) delete process.env.PHASEHERD_HOME;
    else process.env.PHASEHERD_HOME = prevHome;
  }
}

const cli = path.join(PACKAGE_ROOT, 'bin', 'phaseherd.mjs');
const runCli = (env, ...args) =>
  spawnSync(process.execPath, [cli, ...args], {
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });

// 1. CLI reopen-phase on COMPLETE / NOT APPROVED (plain finding -> PLAN)
{
  const f = makeFixture({ findings: ['Fix minor typo in content.md footer'] });
  try {
    const dbBefore = new Store(f.stateDir);
    const sBefore = dbBefore.load();
    assert.equal(summarizeRunStatus(sBefore).code, 'complete_not_approved');
    dbBefore.close();

    // Missing target rejected cleanly
    const bad = runCli({ PHASEHERD_HOME: f.home }, 'recover', 'reopen-phase', '--project', f.project);
    assert.notEqual(bad.status, 0);
    assert.match(bad.stderr, /requires a target ID/i);

    const res = runCli({ PHASEHERD_HOME: f.home }, 'recover', 'reopen-phase', 'p03', '--project', f.project);
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /Reopened run 'ph-reopen-test' at phase 'p03' \(r3 -> r4/);
    assert.match(res.stdout, /phaseherd resume/);

    const db = new Store(f.stateDir);
    try {
      const s = db.load();
      assert.equal(s.runId, f.runId); // same run, no new run created
      assert.equal(s.stage, 'PLAN');
      assert.equal(s.revision, 4);
      assert.equal(effectiveMaxReviewRounds(s, f.cfg, 'p03'), 4);
      assert.equal(effectiveMaxReviewRounds(s, f.cfg, 'p04'), 3); // other phases unaffected
      assert.equal(s.candidate, f.candidate); // NOT reset to baseline or phaseBase
      assert.equal(s.phaseBase, f.phaseBase);
      assert.equal(s.baseline, f.baseline);
      assert.equal(s.phases.length, 2);
      assert.equal(s.final, undefined);
      assert.deepEqual(s.findings, ['Fix minor typo in content.md footer']);
      assert.equal(s.paused, null);
      assert.equal(s.manualPause, false);
      assert.equal(s.jobs.final, undefined); // stale final job removed from active key
      assert.equal(s.jobs['final-superseded-1'].status, 'superseded');
      assert.equal(s.jobs['final-superseded-1'].originalId, 'final');
      assert.equal(s.jobs['p-p03-r3-task-t1'].integrated, true);
      assert.equal(s.finalHistory.length, 1);
      assert.equal(s.finalHistory[0].verdict, 'NOT APPROVED');
      assert.equal(s.reopenHistory.length, 1);
      assert.equal(s.reopenHistory[0].candidate, f.candidate);
      assert.equal(summarizeRunStatus(s).code, 'working');

      // Backup exists and passes PRAGMA quick_check
      const bkPath = s.reopenHistory[0].backupPath;
      assert.ok(fs.existsSync(bkPath));
      const bkDb = new DatabaseSync(bkPath, { readOnly: true });
      const qc = bkDb.prepare('PRAGMA quick_check').get();
      bkDb.close();
      assert.equal(Object.values(qc)[0], 'ok');

      // Old final files moved to archive (no stale final-report.html in stateDir root)
      assert.equal(fs.existsSync(path.join(f.stateDir, 'final.json')), false);
      assert.equal(fs.existsSync(path.join(f.stateDir, 'final-report.html')), false);
      const archDir = s.reopenHistory[0].archiveDir;
      assert.ok(fs.existsSync(path.join(archDir, 'final.json')));
      assert.ok(fs.existsSync(path.join(archDir, 'final-report.html')));

      // Original per-attempt report preserved untouched
      assert.ok(fs.existsSync(path.join(f.stateDir, 'reports', 'final-a1.json')));
      assert.equal(readJson(path.join(f.stateDir, 'reports', 'final-a1.json')).summary, 'Historical NOT APPROVED report');

      // Git candidate, approved tags, and worker worktree untouched
      assert.equal(head(f.candidatePath), f.candidate);
      assert.equal(head(f.workerPath), f.candidate);
      assert.ok(clean(f.candidatePath));
      assert.equal(git(f.project, 'rev-parse', `refs/tags/phaseherd/${f.runId}/phase-p01`), f.p01Sha);
      assert.equal(git(f.project, 'rev-parse', `refs/tags/phaseherd/${f.runId}/phase-p02`), f.phaseBase);

      // controller.json projection matches authoritative SQLite state
      const proj = readJson(path.join(f.stateDir, 'controller.json'));
      assert.equal(proj.stage, 'PLAN');
      assert.equal(proj.revision, 4);
    } finally {
      db.close();
    }

    // status CLI exposes new fields
    const st = runCli({ PHASEHERD_HOME: f.home }, 'status', '--project', f.project);
    assert.equal(st.status, 0, st.stderr);
    const stJson = JSON.parse(st.stdout);
    assert.equal(stJson.revision, 4);
    assert.equal(stJson.candidate, f.candidate);
    assert.equal(stJson.reviewRoundExtensions.p03, 1);
    assert.equal(stJson.reopenHistory.length, 1);
    assert.equal(stJson.finalHistory.length, 1);
  } finally {
    fs.rmSync(f.dir, { recursive: true, force: true });
  }
}

// 2. Structured finding with scopeComplete: true routes to Fast Fix WORK
{
  const f = makeFixture({
    findings: [{ message: 'Correct heading text in content.md', scope: ['content.md'], scopeComplete: true }],
  });
  try {
    const db = new Store(f.stateDir);
    try {
      const s = db.load();
      const res = reopenPhaseTransactional(db, s, f.cfg, 'p03');
      assert.equal(res.stage, 'WORK');
      assert.equal(res.fastFix, true);
      assert.equal(s.batch.tasks.length, 1);
      assert.equal(s.batch.tasks[0].jobId, 'p-p03-r4-task-fastfix-r4');
      assert.deepEqual(s.batch.tasks[0].scope, ['content.md']);
      assert.equal(s.candidate, f.candidate);
    } finally {
      db.close();
    }
  } finally {
    fs.rmSync(f.dir, { recursive: true, force: true });
  }
}

// 3. Safety rejections (fail closed with zero mutations)
{
  const approved = makeFixture({ findings: ['ignored'], verdict: 'APPROVED' });
  try {
    const db = new Store(approved.stateDir);
    assert.throws(() => validateReopenPhase(db.load(), approved.cfg, 'p03'), /APPROVED/);
    db.close();
  } finally {
    fs.rmSync(approved.dir, { recursive: true, force: true });
  }

  const wrongPhase = makeFixture({ findings: ['fix'] });
  try {
    const db = new Store(wrongPhase.stateDir);
    const s = db.load();
    assert.throws(() => validateReopenPhase(s, wrongPhase.cfg, 'p02'), /does not match current phase/);
    assert.throws(() => validateReopenPhase(s, wrongPhase.cfg, 'p04'), /does not match current phase/);
    s.mergeIntent = { job: 'j1', from: wrongPhase.phaseBase, commit: wrongPhase.candidate };
    assert.throws(() => validateReopenPhase(s, wrongPhase.cfg, 'p03'), /Pending merge intent/);
    delete s.mergeIntent;
    s.stage = 'WORK';
    assert.throws(() => validateReopenPhase(s, wrongPhase.cfg, 'p03'), /Cannot reopen phase from stage 'WORK'/);
    // Dirty candidate worktree rejected
    s.stage = 'COMPLETE';
    fs.writeFileSync(path.join(wrongPhase.candidatePath, 'untracked.txt'), 'keep');
    assert.throws(() => validateReopenPhase(s, wrongPhase.cfg, 'p03'), /dirty/);
    db.close();
  } finally {
    fs.rmSync(wrongPhase.dir, { recursive: true, force: true });
  }

  const shaMismatch = makeFixture({ findings: ['fix'], reviewShaOverride: '0'.repeat(40) });
  try {
    const db = new Store(shaMismatch.stateDir);
    assert.throws(() => validateReopenPhase(db.load(), shaMismatch.cfg, 'p03'), /does not match current integration candidate/);
    db.close();
  } finally {
    fs.rmSync(shaMismatch.dir, { recursive: true, force: true });
  }

  // Rollback when store.save fails: archived files & in-memory state restored
  const rollback = makeFixture({ findings: ['fix'] });
  try {
    const db = new Store(rollback.stateDir);
    const s = db.load();
    const origSave = db.save.bind(db);
    db.save = () => { throw Error('simulated disk error'); };
    assert.throws(() => reopenPhaseTransactional(db, s, rollback.cfg, 'p03'), /simulated disk error/);
    db.save = origSave;
    assert.equal(s.stage, 'COMPLETE');
    assert.equal(s.revision, 3);
    assert.ok(s.jobs.final);
    assert.ok(fs.existsSync(path.join(rollback.stateDir, 'final.json')));
    assert.ok(fs.existsSync(path.join(rollback.stateDir, 'final-report.html')));
    db.close();
  } finally {
    fs.rmSync(rollback.dir, { recursive: true, force: true });
  }
}

// 4. Queueing behavior when controller lock is held by a live process
{
  const f = makeFixture({ findings: ['fix'], stage: 'REVIEW_LIMIT', withFinalFiles: false });
  try {
    atomicWrite(path.join(f.stateDir, 'controller.lock'), {
      pid: process.pid,
      host: os.hostname(),
      startedAt: new Date().toISOString(),
      scope: 'project',
      project: f.project,
    });
    const res = runCli({ PHASEHERD_HOME: f.home }, 'recover', 'reopen-phase', 'p03', '--project', f.project);
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /Active controller detected; queued 'reopen-phase'/);
    const db = new Store(f.stateDir);
    assert.equal(db.pending()[0].action, 'reopen-phase');
    assert.equal(db.pending()[0].target, 'p03');
    db.close();
  } finally {
    fs.rmSync(f.dir, { recursive: true, force: true });
  }
}

// 5. Status classification for REVIEW_LIMIT
{
  const s = {
    stage: 'REVIEW_LIMIT',
    roadmap: [{ id: 'p03' }],
    phaseIndex: 0,
    revision: 3,
    reviewLimit: { maxReviewRounds: 3 },
    jobs: {},
    phases: [],
  };
  const summary = summarizeRunStatus(s);
  assert.equal(summary.code, 'waiting_authorization');
  assert.match(summary.label, /review-round/i);
}

console.log('PASS reopen: COMPLETE/NOT APPROVED reopen, backup integrity, archive preservation, stale final-job prevention, Fast Fix & PLAN routing, safety rejections, rollback, live-lock queueing');
