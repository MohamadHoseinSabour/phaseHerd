import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash, randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { atomicWrite, normalizePathCmp, win, isMac } from './core.mjs';

export function globalStateRoot() {
  if (process.env.PHASEHERD_HOME) return path.resolve(process.env.PHASEHERD_HOME);
  if (win) return path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'PhaseHerd');
  if (isMac) return path.join(os.homedir(), 'Library', 'Application Support', 'PhaseHerd');
  return path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'), 'phaseherd');
}

export function legacyV3Root() {
  return path.join(process.env.LOCALAPPDATA || os.homedir(), '.herdr-team-v3');
}

export const projectKey = (p) =>
  createHash('sha256').update(normalizePathCmp(p)).digest('hex').slice(0, 20);

export const projectStateRoot = (p) => path.join(globalStateRoot(), 'projects', projectKey(p));
export const currentPointerPath = (p) => path.join(projectStateRoot(p), 'current.json');

export function detectLegacyRuns(projectDir) {
  const found = [];
  const v2 = path.join(projectDir, 'Herdr-Team', 'runs', 'current.json');
  if (fs.existsSync(v2)) {
    found.push({ version: 2, pointer: v2, note: 'Legacy Herdr-Team V2 run detected. Finish/archive it before starting a PhaseHerd run.' });
  }
  const v3 = path.join(legacyV3Root(), 'projects', projectKey(projectDir), 'current.json');
  if (fs.existsSync(v3)) {
    found.push({ version: 3, pointer: v3, note: 'Legacy Herdr-Team V3 run detected. PhaseHerd never mutates V3 state in place; inspect or archive V3 before starting a new run.' });
  }
  return found;
}

function inspectLockFile(lockFile) {
  try {
    const data = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
    let alive = false;
    if (Number.isInteger(data.pid)) {
      try {
        process.kill(data.pid, 0);
        alive = true;
      } catch (e) {
        if (e.code !== 'ESRCH') alive = true;
      }
    }
    return { path: lockFile, ...data, alive };
  } catch {
    return { path: lockFile, alive: null, error: 'Unreadable lock file' };
  }
}

export function listActiveControllers() {
  const root = globalStateRoot();
  const found = [];
  const legacyLock = path.join(root, 'controller.lock');
  if (fs.existsSync(legacyLock)) found.push(inspectLockFile(legacyLock));
  const locksDir = path.join(root, 'locks');
  if (fs.existsSync(locksDir)) {
    for (const f of fs.readdirSync(locksDir)) {
      if (f.endsWith('.lock')) found.push(inspectLockFile(path.join(locksDir, f)));
    }
  }
  const projectsDir = path.join(root, 'projects');
  if (fs.existsSync(projectsDir)) {
    for (const key of fs.readdirSync(projectsDir)) {
      const pLock = path.join(projectsDir, key, 'controller.lock');
      if (fs.existsSync(pLock)) found.push(inspectLockFile(pLock));
    }
  }
  return found;
}

export class Store {
  constructor(dir, create = false) {
    this.dir = dir;
    this.file = path.join(dir, 'state.sqlite');
    if (!create && !fs.existsSync(this.file)) {
      throw Error(`Run state database missing: ${this.file}`);
    }
    fs.mkdirSync(dir, { recursive: true });
    this.db = new DatabaseSync(this.file, { timeout: 5000 });
    this.db.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA synchronous=FULL;
      PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS state (
        id INTEGER PRIMARY KEY CHECK(id=1),
        seq INTEGER NOT NULL,
        data TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS events (
        seq INTEGER PRIMARY KEY,
        at TEXT NOT NULL,
        event TEXT NOT NULL,
        detail TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS heartbeat (
        id INTEGER PRIMARY KEY CHECK(id=1),
        at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS commands (
        id TEXT PRIMARY KEY,
        at TEXT NOT NULL,
        action TEXT NOT NULL,
        target TEXT,
        status TEXT NOT NULL DEFAULT 'pending',
        result TEXT
      );
    `);
  }

  touch() {
    this.db.prepare('INSERT INTO heartbeat VALUES(1,?) ON CONFLICT(id) DO UPDATE SET at=excluded.at').run(Date.now());
  }

  heartbeat() {
    return this.db.prepare('SELECT at FROM heartbeat WHERE id=1').get()?.at || null;
  }

  load() {
    const r = this.db.prepare('SELECT data FROM state WHERE id=1').get();
    return r ? JSON.parse(r.data) : null;
  }

  save(s, event, detail = {}) {
    const prev = s.seq || 0;
    s.seq = prev + 1;
    s.heartbeat = Date.now();
    try {
      this.db.exec('BEGIN IMMEDIATE');
      this.db
        .prepare('INSERT INTO state VALUES(1,?,?) ON CONFLICT(id) DO UPDATE SET seq=excluded.seq,data=excluded.data')
        .run(s.seq, JSON.stringify(s));
      this.db
        .prepare('INSERT INTO events VALUES(?,?,?,?)')
        .run(s.seq, new Date().toISOString(), event, JSON.stringify(detail));
      this.db.exec('COMMIT');
    } catch (e) {
      try { this.db.exec('ROLLBACK'); } catch {}
      s.seq = prev;
      throw e;
    }
    // Read-only JSON projection for agents; SQLite is authoritative.
    atomicWrite(path.join(this.dir, 'controller.json'), s);
  }

  project(s) {
    atomicWrite(path.join(this.dir, 'controller.json'), s);
  }

  events(n = 100) {
    const limit = Math.max(1, Math.min(500, n));
    return this.db
      .prepare('SELECT seq,at,event,detail FROM events ORDER BY seq DESC LIMIT ?')
      .all(limit)
      .reverse()
      .map((x) => ({ ...x, detail: JSON.parse(x.detail) }));
  }

  enqueue(action, target = null) {
    if (!['pause', 'stop', 'resume', 'retry', 'rebind', 'recover-agents', 'sync-preview', 'verify-retry', 'lead-consult', 'escalate-task', 'replan-task', 'reopen-phase', 'set-review-limit', 'set-strictness', 'clear-cooldown', 'approve-auth', 'deny-auth'].includes(action)) {
      throw Error(`Invalid control action: ${action}`);
    }
    if (['retry', 'rebind', 'verify-retry', 'escalate-task', 'replan-task', 'reopen-phase', 'set-review-limit', 'set-strictness', 'approve-auth', 'deny-auth'].includes(action) && (!target || typeof target !== 'string' || target.length > 150)) {
      throw Error(`A valid target is required for '${action}'`);
    }
    const id = randomBytes(12).toString('hex');
    this.db.prepare('INSERT INTO commands(id,at,action,target) VALUES(?,?,?,?)').run(id, new Date().toISOString(), action, target);
    return id;
  }

  pending() {
    return this.db.prepare("SELECT * FROM commands WHERE status='pending' ORDER BY at,id").all();
  }

  complete(id, result) {
    this.db.prepare("UPDATE commands SET status='done',result=? WHERE id=? AND status='pending'").run(result, id);
  }

  commands(n = 30) {
    return this.db.prepare('SELECT * FROM commands ORDER BY at DESC LIMIT ?').all(Math.max(1, Math.min(200, n)));
  }

  backup(label) {
    const dest = path.join(this.dir, 'checkpoints', `${label}.sqlite`);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    if (fs.existsSync(dest)) {
      let b;
      try {
        b = new DatabaseSync(dest, { readOnly: true });
        const q = b.prepare('PRAGMA quick_check').get();
        if (Object.values(q)[0] === 'ok') return dest;
      } catch {
      } finally {
        b?.close();
      }
      fs.renameSync(dest, `${dest}.invalid-${Date.now()}`);
    }
    this.db.prepare('VACUUM INTO ?').run(dest);
    return dest;
  }

  close() {
    this.db.close();
  }
}
