import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { PACKAGE_ROOT, git, win } from '../src/core.mjs';
import { createDefaultConfig } from '../src/config.mjs';
import { Store } from '../src/store.mjs';
import { initialAgents, projection } from '../src/provision.mjs';
import { engine } from '../src/engine.mjs';
import { MOCK_HERDR_SOURCE } from './mock-herdr.mjs';
import { writeMockShim } from './shims.mjs';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'phaseherd-engine-'));
const project = path.join(temp, 'project');
const stateDir = path.join(temp, 'run');
const binDir = path.join(temp, 'bin');
const prevPath = process.env.PATH;
const prevMock = process.env.MOCK_HERDR_STATE;
let db;
let success = false;

try {
  for (const x of [project, stateDir, binDir, path.join(stateDir, 'worktrees')]) {
    fs.mkdirSync(x, { recursive: true });
  }
  git(project, 'init');
  git(project, 'config', 'user.name', 'Test');
  git(project, 'config', 'user.email', 'test@local.invalid');
  fs.writeFileSync(path.join(project, 'README.md'), 'baseline\n');
  git(project, 'add', '.');
  git(project, 'commit', '-m', 'initial');
  const baseline = git(project, 'rev-parse', 'HEAD');

  writeMockShim(binDir, 'herdr', MOCK_HERDR_SOURCE);
  writeMockShim(
    binDir,
    'agy',
    `console.log(JSON.stringify({ status: 'SUCCESS', command: { name: 'usage', data: { groups: [{ buckets: [{ remaining_fraction: 0.8 }] }] } } }));`
  );
  writeMockShim(
    binDir,
    'codex',
    `const r = require('readline').createInterface({ input: process.stdin });
     r.on('line', l => {
       const m = JSON.parse(l);
       if (m.id === 1) console.log(JSON.stringify({ id: 1, result: {} }));
       if (m.id === 2) console.log(JSON.stringify({ id: 2, result: { rateLimits: { primary: { usedPercent: 20 }, secondary: { usedPercent: 10 } } } }));
     });`
  );

  const mockState = path.join(temp, 'herdr.json');
  fs.writeFileSync(mockState, JSON.stringify({ counter: 0, panes: [], prompts: [], interrupts: [], crashed: false }));
  process.env.PATH = `${binDir}${path.delimiter}${prevPath}`;
  process.env.MOCK_HERDR_STATE = mockState;

  // Test with recommended multi-provider preset using temp mock profiles (no real accounts touched!)
  const cfg = createDefaultConfig({ preset: 'recommended', quotaPolicy: 'strict' });
  // Disable deterministic first-idle retry here so this test exercises the Supervisor LLM escalation path directly.
  Object.assign(cfg, {
    deterministicIdleRetry: false,
    leadStrictIdleGuard: true,
    idleGraceSeconds: 0.1,
    blockedGraceSeconds: 0.1,
    leadIdleGraceSeconds: 0.1,
    jobTimeoutMinutes: 1,
    verificationTimeoutMinutes: 1,
    maxWorkers: 3,
    maxFilesPerReviewSlice: 2,
    verificationCommands: [
      { exe: process.execPath, args: ['-e', "for(const f of ['a.js','b.js','c.js','d.js','e.js'])require('fs').accessSync(f)"] },
    ],
    phaseChecks: {},
  });
  cfg.quota.pollSeconds = 30;
  cfg.quota.agyCreditsDisabledConfirmed = true;
  const mockProfiles = {
    version: 1,
    profiles: {
      'codex:gpt-01': { codexHome: temp },
      'codex:gpt-02': { codexHome: path.join(temp, 'acc2') },
    },
  };
  fs.mkdirSync(path.join(temp, 'acc2'), { recursive: true });

  const initialState = {
    version: 4,
    runId: 'ph-mock',
    project,
    kit: PACKAGE_ROOT,
    stateDir,
    baseline,
    candidate: baseline,
    candidatePath: path.join(stateDir, 'worktrees', 'integration'),
    candidateBranch: 'phaseherd/mock/integration',
    supervisorPath: path.join(stateDir, 'worktrees', 'supervisor'),
    supervisorBranch: 'phaseherd/mock/supervisor',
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
  initialState.agents = initialAgents(initialState, cfg, mockProfiles);
  db = new Store(stateDir, true);
  db.save(initialState, 'initialized');
  projection(initialState);
  db.close();
  db = null;

  // Crash injection: on Windows process.kill(pid, 'SIGKILL') terminates the node child cleanly (status != 0 or signal SIGKILL).
  const child = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      "process.env.MOCK_CONTROLLER_PID=String(process.pid);import {Store} from './src/store.mjs';import {engine} from './src/engine.mjs';const db=new Store(process.env.MOCK_DIR);await engine(db,db.load(),JSON.parse(process.env.MOCK_CFG),{pollMs:60,profiles:JSON.parse(process.env.MOCK_PROFILES)});db.close();",
    ],
    {
      cwd: PACKAGE_ROOT,
      env: {
        ...process.env,
        MOCK_DIR: stateDir,
        MOCK_CFG: JSON.stringify(cfg),
        MOCK_PROFILES: JSON.stringify(mockProfiles),
        MOCK_CRASH: '1',
      },
      encoding: 'utf8',
      timeout: 60000,
    }
  );
  if (win) {
    assert.ok(child.status !== 0 || child.signal === 'SIGKILL', `Expected crash termination, got status=${child.status} signal=${child.signal}`);
  } else {
    assert.equal(child.signal, 'SIGKILL', `${child.stdout} ${child.stderr}`);
  }

  db = new Store(stateDir);
  let s = db.load();
  assert.equal(s.jobs['p-one-r1-task-a'].status, 'intent');
  assert.equal(s.jobs['p-one-r1-task-a'].attempt, 1);
  assert.ok(fs.existsSync(path.join(stateDir, 'reports', 'p-one-r1-task-a-a1.json')));

  // Resume controller — must accept stored report for task a without re-dispatching it!
  await engine(db, s, cfg, { pollMs: 60, profiles: mockProfiles });
  s = db.load();
  assert.equal(s.stage, 'COMPLETE');
  assert.equal(s.final.verdict, 'APPROVED');
  assert.equal(s.phases.length, 2);
  assert.equal(s.reviewHistory.length, 3);
  assert.equal(s.reviewHistory[0].report.status, 'CHANGES_REQUIRED');
  assert.equal(s.jobs['p-one-r1-task-b'].attempt, 2);
  assert.equal(s.jobs['p-one-r1-task-a'].attempt, 1);
  assert.equal(s.agents.filter((a) => a.role === 'worker').length, 2);

  // Original checkout untouched, candidate integrated, checkpoint tag & SQLite backup created
  assert.equal(git(project, 'rev-parse', 'HEAD'), baseline);
  assert.equal(git(s.candidatePath, 'rev-parse', 'HEAD'), s.final.candidate);
  assert.equal(git(project, 'rev-parse', 'refs/tags/phaseherd/ph-mock/phase-one'), s.phases[0].sha);
  assert.ok(fs.existsSync(path.join(stateDir, 'checkpoints', 'phase-one.sqlite')));
  assert.ok(fs.existsSync(path.join(stateDir, 'final-report.html')));

  // Verify provenance trailers used real provider name ('OpenCode')
  assert.equal(s.jobs['p-one-r1-task-a'].trailers.Provider, 'OpenCode');
  const record = JSON.parse(fs.readFileSync(mockState, 'utf8'));
  assert.equal(record.prompts.filter((x) => x.id === 'p-one-r1-task-a').length, 1);
  assert.equal(record.prompts.filter((x) => x.agent.endsWith('-lead') && ['intro', 'final'].includes(x.kind)).length, 2);
  assert.equal(record.prompts.filter((x) => x.kind === 'supervise').length, 1);
  assert.ok(record.interrupts.some((x) => x.endsWith('-lead')));
  assert.ok(record.prompts.findIndex((x) => x.id === 'p-two-r1-plan') > record.prompts.findIndex((x) => x.id === 'p-one-r2-review'));
  assert.ok(db.events(500).some((e) => e.event === 'slice-reviewed'));
  assert.ok(db.events(500).some((e) => e.event === 'targeted-retry'));
  assert.ok(db.events(500).some((e) => e.event === 'lead-idle-guard-interrupt'));

  // Idempotent restart on completed run
  await engine(db, s, cfg, { pollMs: 60, profiles: mockProfiles });
  assert.equal(db.load().stage, 'COMPLETE');

  console.log('PASS engine: dynamic workers + DAG, lead idle guard, crash recovery, duplicate prevention, supervisor retry, review slices, rejection/repair, phase gates, checkpoints, provenance, idempotent restart');
  success = true;
} finally {
  process.env.PATH = prevPath;
  if (prevMock === undefined) delete process.env.MOCK_HERDR_STATE;
  else process.env.MOCK_HERDR_STATE = prevMock;
  db?.close();
  if (success) fs.rmSync(temp, { recursive: true, force: true });
  else console.log('Fixture retained for inspection:', temp);
}
