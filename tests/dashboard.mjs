import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { PACKAGE_ROOT } from '../src/core.mjs';
import { Store } from '../src/store.mjs';

async function runDashboardCase(reportLanguage, expectedDir) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), `phaseherd-dash-${reportLanguage}-`));
  let db;
  let child;
  try {
    db = new Store(temp, true);
    db.save(
      {
        seq: 0,
        runId: 'dash-test',
        stage: 'WORK',
        agents: [],
        jobs: {
          j1: { id: 'j1', kind: 'worker', agent: 'w1', status: 'sent', attempt: 1, body: 'SECRET_PROMPT_SHOULD_NOT_LEAK' },
        },
        phases: [],
        roadmap: [],
        manualPause: false,
      },
      'init'
    );
    db.touch();

    const probe = net.createServer();
    await new Promise((r) => probe.listen(0, '127.0.0.1', r));
    const port = probe.address().port;
    await new Promise((r) => probe.close(r));

    child = spawn(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        "import {Store} from './src/store.mjs';import {dashboard} from './src/dashboard.mjs';await dashboard(new Store(process.env.DIR),{dashboardPort:Number(process.env.PORT),reportLanguage:process.env.LANG},'mock');",
      ],
      {
        cwd: PACKAGE_ROOT,
        env: { ...process.env, DIR: temp, PORT: String(port), LANG: reportLanguage },
        stdio: ['ignore', 'pipe', 'pipe'],
      }
    );

    await new Promise((resolve, reject) => {
      let out = '';
      const timer = setTimeout(() => reject(Error('Dashboard startup timeout')), 10000);
      child.stdout.on('data', (b) => {
        out += b;
        if (out.includes('Dashboard:')) {
          clearTimeout(timer);
          resolve();
        }
      });
      child.on('exit', (code) => reject(Error(`Dashboard exited early: ${code}`)));
      child.stderr.on('data', (b) => process.stderr.write(b));
    });

    const base = `http://127.0.0.1:${port}`;
    const html = await (await fetch(base)).text();
    assert.match(html, new RegExp(`lang="${reportLanguage}" dir="${expectedDir}"`));
    const token = JSON.parse(html.match(/const token=("[a-f0-9]+");/)[1]);

    // Unauthorized GET /state must be rejected
    const unauthState = await fetch(`${base}/state`);
    assert.equal(unauthState.status, 403);

    // Authorized GET /state works and never leaks raw job prompt body
    const authState = await fetch(`${base}/state`, { headers: { 'X-Local-Token': token } });
    assert.equal(authState.status, 200);
    const bodyText = await authState.text();
    const parsed = JSON.parse(bodyText);
    assert.equal(parsed.stage, 'WORK');
    assert.ok(parsed.operationalState && typeof parsed.operationalState.code === 'string');
    assert.ok(parsed.operationalState.labelFa && typeof parsed.operationalState.labelFa === 'string');
    assert.ok(parsed.statusSummary && typeof parsed.statusSummary.code === 'string');
    assert.ok(!bodyText.includes('SECRET_PROMPT_SHOULD_NOT_LEAK'));

    // Unauthorized POST /control must be rejected
    const badCtrl = await fetch(`${base}/control`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: base },
      body: JSON.stringify({ action: 'pause' }),
    });
    assert.equal(badCtrl.status, 403);

    // Wrong origin rejected even with valid token
    const badOrigin = await fetch(`${base}/control`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'http://evil.invalid', 'X-Local-Token': token },
      body: JSON.stringify({ action: 'pause' }),
    });
    assert.equal(badOrigin.status, 403);

    // Authorized POST /control queues command (including replan-task)
    const goodCtrl = await fetch(`${base}/control`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: base, 'X-Local-Token': token },
      body: JSON.stringify({ action: 'pause' }),
    });
    assert.equal(goodCtrl.status, 200);
    assert.equal(db.pending()[0].action, 'pause');

    const stopCtrl = await fetch(`${base}/control`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: base, 'X-Local-Token': token },
      body: JSON.stringify({ action: 'stop' }),
    });
    assert.equal(stopCtrl.status, 200);
    assert.ok(db.pending().some((c) => c.action === 'stop'));

    const replanCtrl = await fetch(`${base}/control`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: base, 'X-Local-Token': token },
      body: JSON.stringify({ action: 'replan-task', target: 'j1' }),
    });
    assert.equal(replanCtrl.status, 200);
    assert.ok(db.pending().some((c) => c.action === 'replan-task' && c.target === 'j1'));
  } finally {
    if (child) {
      child.kill('SIGTERM');
      await new Promise((r) => child.once('exit', r));
    }
    db?.close();
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

await runDashboardCase('en', 'ltr');
await runDashboardCase('fa', 'rtl');
console.log('PASS dashboard: EN/LTR & FA/RTL, localhost token required on /state and /control, origin check, no prompt leaks');
