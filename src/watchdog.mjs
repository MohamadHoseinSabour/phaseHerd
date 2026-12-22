import fs from 'node:fs';
import path from 'node:path';
import { Store } from './store.mjs';
import { acquireLock, atomicWrite, sleep } from './core.mjs';
import { listAgents, liveFor, sendSoftInterrupt } from './herdr.mjs';

const dir = process.argv[2];
if (!dir) throw Error('State directory required');

const watchdogDir = path.join(dir, 'watchdog');
fs.mkdirSync(watchdogDir, { recursive: true });

let release;
let db;
try {
  release = acquireLock(watchdogDir);
  db = new Store(dir);
  const notified = new Set();
  for (;;) {
    const s = db.load();
    if (!s || s.stage === 'COMPLETE' || s.stopRequested) break;
    const beat = db.heartbeat() || s.heartbeat || 0;
    const stale = Date.now() - beat > 180000;
    if (!stale) notified.clear();
    if (stale) {
      try {
        const ls = listAgents();
        for (const a of s.agents || []) {
          const l = liveFor(a, ls);
          if (l?.agent_status === 'working' && !notified.has(a.terminalId)) {
            notified.add(a.terminalId);
            try { sendSoftInterrupt(a.name); } catch {}
          }
        }
      } catch {}
    }
    atomicWrite(path.join(watchdogDir, 'status.json'), {
      checkedAt: new Date().toISOString(),
      stale,
      softStopAttempted: [...notified],
      note: 'Best-effort only; cannot stop a dead host or unreachable Herdr.',
    });
    await sleep(10000);
  }
} catch (e) {
  console.error(e.message);
} finally {
  db?.close();
  release?.();
}
