import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { acquireLock, atomicWrite, git, head, readJson } from '../src/core.mjs';
import { commitWithProvenanceHelper, writeReportHelper } from '../src/helpers.mjs';
import { detectOpenCodeCooldown } from '../src/engine.mjs';
import { summarizeOperationalState } from '../src/recovery.mjs';
import { createDefaultConfig } from '../src/config.mjs';
import { Store } from '../src/store.mjs';
import { reconcileTeam } from '../src/reconcile.mjs';
import { writeMockShim } from './shims.mjs';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'phaseherd-v130-stress-'));
const prevPath = process.env.PATH;
const prevMock = process.env.MOCK_HERDR_STATE;

try {
  // ── 1. Windows transient EPERM / EBUSY retry in atomicWrite ──
  const targetFile = path.join(temp, 'state.json');
  let attempts = 0;
  atomicWrite(targetFile, { ok: true, msg: 'فارسی' }, {
    retries: 5,
    renameFn: (src, dst) => {
      attempts++;
      if (attempts <= 3) {
        const err = new Error('transient lock');
        err.code = attempts === 2 ? 'EBUSY' : 'EPERM';
        throw err;
      }
      fs.renameSync(src, dst);
    },
  });
  assert.equal(attempts, 4);
  assert.equal(readJson(targetFile).msg, 'فارسی');
  // Exhausted retries clean up orphan .tmp files cleanly
  assert.throws(() => {
    atomicWrite(path.join(temp, 'fail.json'), { bad: true }, {
      retries: 1,
      renameFn: () => {
        const err = new Error('locked forever');
        err.code = 'EPERM';
        throw err;
      },
    });
  }, /locked forever/);
  assert.equal(fs.readdirSync(temp).filter((f) => f.includes('.tmp-')).length, 0);

  // ── 2. Deterministic write-report & commit helpers (no PS5.1 bugs, no wrong author) ──
  const repo = path.join(temp, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  git(repo, 'init');
  git(repo, 'config', 'user.name', 'Wrong Human Name');
  git(repo, 'config', 'user.email', 'human@example.invalid');
  fs.writeFileSync(path.join(repo, 'src.js'), 'export const a = 1;\n');
  git(repo, 'add', 'src.js');
  git(repo, 'commit', '-m', 'base');
  const baseSha = head(repo);

  fs.writeFileSync(path.join(repo, 'src.js'), 'export const a = 2;\n');
  git(repo, 'add', 'src.js');
  const specPath = path.join(temp, 'worker-spec.json');
  const repPath = path.join(temp, 'worker-report.json');
  atomicWrite(specPath, {
    id: 'p-p01-r1-task-t1',
    kind: 'worker',
    attempt: 1,
    inputSha: baseSha,
    agent: 'ph-test-w02',
    worktree: repo,
    scope: ['src.js'],
    reportPath: repPath,
    trailers: {
      Agent: 'ph-test-w02',
      Provider: 'OpenCode',
      Model: 'opencode/deepseek-v4.1-flash-free',
      'Reasoning-Effort': 'provider-default',
      Phase: 'p01',
      Task: 'p-p01-r1-task-t1',
      Attempt: '1',
    },
  });

  // Scope violation rejected before committing
  fs.writeFileSync(path.join(repo, 'outside.js'), 'bad\n');
  git(repo, 'add', 'outside.js');
  assert.throws(() => commitWithProvenanceHelper({ specPath, message: 'bad' }), /exceed declared task scope/i);
  git(repo, 'reset', 'HEAD', 'outside.js');
  fs.unlinkSync(path.join(repo, 'outside.js'));

  const committed = commitWithProvenanceHelper({ specPath, message: 'Update a to 2 (فارسی)' });
  assert.equal(committed.author, 'ph-test-w02');
  assert.equal(git(repo, 'show', '-s', '--format=%an', committed.commit), 'ph-test-w02');
  const msg = git(repo, 'show', '-s', '--format=%B', committed.commit);
  assert.ok(msg.includes('Agent: ph-test-w02'));
  assert.ok(msg.includes('Provider: OpenCode'));
  assert.ok(msg.includes('Task: p-p01-r1-task-t1'));

  // write-report unwraps PS5.1 wrapper AND writes clean UTF-8 without BOM
  const draftPath = path.join(temp, 'draft.json');
  fs.writeFileSync(draftPath, '\uFEFF' + JSON.stringify({
    status: 'DONE',
    summary: 'انجام شد',
    commit: committed.commit,
    tests: [{ value: [{ command: 'node --check src.js', exitCode: 0 }], Count: 1 }],
  }));
  const wr = writeReportHelper({ specPath, inputPath: draftPath });
  assert.equal(wr.status, 'DONE');
  const rawBytes = fs.readFileSync(repPath, 'utf8');
  assert.equal(rawBytes.startsWith('\uFEFF'), false);
  const parsedRep = JSON.parse(rawBytes);
  assert.ok(Array.isArray(parsedRep.tests) && parsedRep.tests.length === 1);
  assert.equal(parsedRep.summary, 'انجام شد');

  // Review write-report enforces passing tests on APPROVED
  const revSpec = path.join(temp, 'rev-spec.json');
  const revRep = path.join(temp, 'rev-rep.json');
  atomicWrite(revSpec, { id: 'p-p01-r1-review', kind: 'review', attempt: 1, inputSha: baseSha, reportPath: revRep });
  assert.throws(
    () => writeReportHelper({ specPath: revSpec, rawJson: JSON.stringify({ status: 'APPROVED', summary: 'ok', findings: [], tests: [{ command: 't', exitCode: 1 }] }) }),
    /nonempty passing tests/i
  );

  // ── 3. OpenCode Free usage exceeded cooldown detection ──
  const cd1 = detectOpenCodeCooldown('Free usage exceeded. Automatic retry countdown: 21 minutes 32 seconds.');
  assert.ok(cd1 && cd1.provider === 'opencode');
  assert.ok(cd1.cooldownMs >= 21 * 60000 && cd1.cooldownMs <= 22 * 60000);
  const cd2 = detectOpenCodeCooldown('Normal build output: compiled 12 files cleanly.');
  assert.equal(cd2, null);

  // ── 4. Environment blocker maps cleanly to `waiting_environment` ──
  const envState = summarizeOperationalState({
    stage: 'REVIEW',
    roadmap: [{ id: 'p03' }],
    phaseIndex: 0,
    phases: [],
    agents: [],
    jobs: {
      r1: { id: 'r1', kind: 'review', status: 'sent', issue: 'Full review blocked: Docker daemon unavailable, PostgreSQL 127.0.0.1:5432 refused connection' },
    },
  });
  assert.equal(envState.code, 'waiting_environment');
  assert.ok(envState.labelFa.includes('محیطی'));

  // ── 5. Lock wait clears exiting controller race (`stop -> resume`) ──
  const lockDir = path.join(temp, 'lock-race');
  fs.mkdirSync(lockDir, { recursive: true });
  const holder = spawn(process.execPath, ['-e', 'setTimeout(() => process.exit(0), 600)'], { stdio: 'ignore' });
  atomicWrite(path.join(lockDir, 'controller.lock'), { pid: holder.pid, host: os.hostname(), startedAt: new Date().toISOString() });
  const rel = acquireLock(lockDir, 'controller.lock', { scope: 'project' }, { waitMs: 3000 });
  rel();

  // ── 6. Instant crash after `codex resume` retires stale sessionId & falls back fresh ──
  const binDir = path.join(temp, 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  const mockState = path.join(temp, 'herdr-crash.json');
  fs.writeFileSync(mockState, JSON.stringify({
    workspaces: [{ workspace_id: 'w1' }],
    panes: [{ pane_id: 'w1:p1', tab_id: 'w1:t1', workspace_id: 'w1', cwd: repo, terminal_id: 't1', agent: null, agent_status: 'unknown', terminal_title_stripped: 'powershell.exe' }],
    runs: [],
    listCalls: 0,
    crashedOnce: false,
  }));
  writeMockShim(binDir, 'herdr', `
const fs = require('fs');
const a = process.argv.slice(2);
const stFile = process.env.MOCK_HERDR_STATE;
const st = JSON.parse(fs.readFileSync(stFile, 'utf8'));
const save = () => fs.writeFileSync(stFile, JSON.stringify(st));
let result = {};
if (a[0] === 'workspace' && a[1] === 'list') result = { workspaces: st.workspaces };
else if (a[0] === 'pane' && a[1] === 'list') result = { panes: st.panes };
else if (a[0] === 'pane' && a[1] === 'run') {
  const p = st.panes[0];
  st.runs.push(a[3]);
  if (a[3].includes('resume stale-sid')) {
    p.agent = 'codex';
    p.agent_status = 'idle';
    p.terminal_id = 't-ephemeral';
    st.crashedOnce = true;
    st.listCalls = 0;
  } else {
    p.agent = 'codex';
    p.agent_status = 'idle';
    p.terminal_id = 't-healthy';
    p.agent_session = { value: 'fresh-sid-ok' };
    st.crashedOnce = false;
  }
  save();
  process.exit(0);
} else if (a[0] === 'agent' && a[1] === 'list') {
  if (st.crashedOnce) {
    st.listCalls++;
    if (st.listCalls >= 2) {
      // Simulate CLI crashing right after initial registration!
      st.panes[0].agent = null;
      st.panes[0].agent_status = 'unknown';
      st.crashedOnce = false;
    }
  }
  save();
  result = { agents: st.panes.filter(p => p.agent) };
} else if (a[0] === 'agent' && a[1] === 'rename') {
  st.panes[0].name = a[3];
  result = { ok: true };
}
save();
console.log(JSON.stringify({ result }));
`);
  process.env.PATH = `${binDir}${path.delimiter}${prevPath}`;
  process.env.MOCK_HERDR_STATE = mockState;

  const rDb = new Store(path.join(temp, 'rec-db'), true);
  const rState = {
    version: 4,
    runId: 'ph-crash',
    project: repo,
    kit: temp,
    stateDir: path.join(temp, 'rec-db'),
    workspaceId: 'w1',
    stage: 'WORK',
    jobs: {},
    agents: [{
      role: 'lead',
      name: 'ph-crash-lead',
      label: 'Lead',
      cwd: repo,
      provider: 'codex',
      expected: 'codex',
      command: 'codex.cmd -c model_reasoning_effort=high',
      sessionId: 'stale-sid',
      paneId: 'w1:p1',
      terminalId: 't-old',
      provision: 'started',
    }],
    seq: 1,
  };
  rDb.save(rState, 'init');
  const rec = await reconcileTeam(rState, createDefaultConfig(), (ev, d) => rDb.save(rState, ev, d), {
    allowRestart: true,
    pollAttempts: 3,
    pollDelayMs: 30,
  });
  const afterSt = JSON.parse(fs.readFileSync(mockState, 'utf8'));
  assert.equal(rec.restarted.length, 1);
  assert.equal(rec.restarted[0].freshFallback, true);
  assert.ok(rState.agents[0].retiredSessionIds.includes('stale-sid'));
  assert.equal(rState.agents[0].sessionId, 'fresh-sid-ok');
  assert.equal(afterSt.runs.length, 2);
  rDb.close();

  console.log('PASS v130-stress: EPERM/EBUSY atomicWrite retry & cleanup, helper commit & write-report (UTF-8 no BOM, scope guard, PS5.1 unwrap), OpenCode cooldown detection, waiting_environment state, stop->resume lock wait, instant codex-resume crash fallback');
} finally {
  process.env.PATH = prevPath;
  if (prevMock === undefined) delete process.env.MOCK_HERDR_STATE;
  else process.env.MOCK_HERDR_STATE = prevMock;
  try { fs.rmSync(temp, { recursive: true, force: true }); } catch {}
}
