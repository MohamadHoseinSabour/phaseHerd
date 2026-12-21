import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { PACKAGE_ROOT } from '../src/core.mjs';
import { createDefaultConfig } from '../src/config.mjs';
import { Store } from '../src/store.mjs';
import { MOCK_HERDR_SOURCE } from './mock-herdr.mjs';
import { writeMockShim } from './shims.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phaseherd-guard-'));
const binDir = path.join(dir, 'bin');
let db;
let child;

try {
  writeMockShim(binDir, 'herdr', MOCK_HERDR_SOURCE);
  writeMockShim(
    binDir,
    'agy',
    `console.log(JSON.stringify({ status: 'SUCCESS', command: { name: 'usage', data: { groups: [{ buckets: [{ remaining_fraction: 0.05 }] }] } } }));`
  );
  writeMockShim(
    binDir,
    'codex',
    `const r = require('readline').createInterface({ input: process.stdin });
     r.on('line', l => {
       const m = JSON.parse(l);
       if (m.id === 1) console.log(JSON.stringify({ id: 1, result: {} }));
       if (m.id === 2) console.log(JSON.stringify({ id: 2, result: { rateLimits: { primary: { usedPercent: 20 } } } }));
     });`
  );

  const mockState = path.join(dir, 'herdr.json');
  fs.writeFileSync(
    mockState,
    JSON.stringify({
      counter: 1,
      panes: [{ pane_id: 'p1', terminal_id: 'term1', agent: 'opencode', agent_status: 'working', name: 'w1' }],
      prompts: [],
      interrupts: [],
    })
  );

  db = new Store(dir, true);
  db.save(
    {
      seq: 0,
      version: 4,
      runId: 'guard',
      stateDir: dir,
      kit: PACKAGE_ROOT,
      project: dir,
      stage: 'WORK',
      jobs: {},
      agents: [{ role: 'worker', name: 'w1', paneId: 'p1', terminalId: 'term1', expected: 'opencode' }],
      phases: [],
      manualPause: false,
    },
    'initialized'
  );

  const cfg = createDefaultConfig({ preset: 'recommended', quotaPolicy: 'strict' });
  const profiles = { version: 1, profiles: { 'codex:gpt-01': { codexHome: dir }, 'codex:gpt-02': { codexHome: dir } } };

  child = spawn(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      "import {Store} from './src/store.mjs';import {engine} from './src/engine.mjs';const d=new Store(process.env.DIR);await engine(d,d.load(),JSON.parse(process.env.CFG),{pollMs:100,profiles:JSON.parse(process.env.PROF)});d.close();",
    ],
    {
      cwd: PACKAGE_ROOT,
      env: {
        ...process.env,
        PATH: `${binDir}${path.delimiter}${process.env.PATH}`,
        MOCK_HERDR_STATE: mockState,
        DIR: dir,
        CFG: JSON.stringify(cfg),
        PROF: JSON.stringify(profiles),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    }
  );

  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Error('Guard test timeout')), 12000);
    child.stdout.on('data', (b) => {
      if (b.toString().includes('Quota low or unknown')) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.on('exit', (code) => reject(Error(`Guard engine exited early: ${code}`)));
    child.stderr.on('data', (b) => process.stderr.write(b));
  });

  child.kill('SIGTERM');
  await new Promise((r) => child.once('exit', r));
  child = null;

  const result = JSON.parse(fs.readFileSync(mockState, 'utf8'));
  assert.equal(result.prompts.length, 0);
  assert.deepEqual(result.interrupts, ['w1']);
  assert.ok(db.events(100).some((e) => e.event === 'interrupt-requested'));

  console.log('PASS guard: exactly 5% remaining blocks dispatch and sends one verified soft interrupt');
} finally {
  if (child) child.kill('SIGTERM');
  db?.close();
  fs.rmSync(dir, { recursive: true, force: true });
}
