import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';

export const win = process.platform === 'win32';
export const isMac = process.platform === 'darwin';
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const must = (cond, msg) => { if (!cond) throw Error(msg); };
export const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export function packageVersion() {
  try {
    return JSON.parse(fs.readFileSync(path.join(PACKAGE_ROOT, 'package.json'), 'utf8')).version || '0.0.0';
  } catch {
    return '0.0.0';
  }
}

export const readJson = (p) => JSON.parse(fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, ''));

export function expandHome(p) {
  if (typeof p !== 'string' || !p.trim()) return '';
  if (p === '~') return os.homedir();
  if (p.startsWith('~/') || p.startsWith('~\\')) return path.join(os.homedir(), p.slice(2));
  return path.resolve(p);
}

export function safeToken(s, label = 'value') {
  if (typeof s !== 'string' || !/^[a-zA-Z0-9_./:@#-]+$/.test(s)) {
    throw Error(`Unsafe ${label} argument: ${JSON.stringify(s)}`);
  }
  return s;
}

export function quoteCmd(arg) {
  const s = String(arg);
  if (/^[a-zA-Z0-9_./:@#=-]+$/.test(s)) return s;
  return `"${s.replace(/"/g, '""')}"`;
}

export function atomicWrite(p, obj) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const tmp = `${p}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
  const fd = fs.openSync(tmp, 'wx');
  try {
    fs.writeFileSync(fd, JSON.stringify(obj, null, 2) + '\n', 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, p);
  if (!win) {
    try {
      const dfd = fs.openSync(path.dirname(p), 'r');
      try { fs.fsyncSync(dfd); } finally { fs.closeSync(dfd); }
    } catch {}
  }
}

export function appendJsonl(p, obj) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const fd = fs.openSync(p, 'a');
  try {
    fs.writeFileSync(fd, JSON.stringify(obj) + '\n', 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

export function resolveBin(name, env = process.env) {
  if (path.isAbsolute(name) && fs.existsSync(name)) return name;
  const pathVal = env.PATH || env.Path || '';
  const dirs = pathVal.split(path.delimiter).filter(Boolean);
  const exts = win
    ? (path.extname(name) ? [''] : ['.cmd', '.exe', '.bat', '.com'])
    : [''];
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, name + ext);
      try {
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
      } catch {}
    }
  }
  return null;
}

export function spawnArgsFor(bin, args = []) {
  if (win && /\.(cmd|bat)$/i.test(bin)) {
    const line = [quoteCmd(bin), ...args.map(quoteCmd)].join(' ');
    return {
      exe: process.env.ComSpec || 'cmd.exe',
      args: ['/d', '/s', '/c', `"${line}"`],
      windowsVerbatimArguments: true,
    };
  }
  return { exe: bin, args, windowsVerbatimArguments: false };
}

export function runSoft(exe, args = [], opts = {}) {
  const env = opts.env || process.env;
  const resolved = path.isAbsolute(exe) ? exe : (resolveBin(exe, env) || exe);
  const spec = spawnArgsFor(resolved, args);
  const res = spawnSync(spec.exe, spec.args, {
    cwd: opts.cwd,
    env,
    encoding: 'utf8',
    windowsHide: true,
    windowsVerbatimArguments: spec.windowsVerbatimArguments,
    timeout: opts.timeout || 30000,
    maxBuffer: opts.maxBuffer || 8 * 1024 * 1024,
  });
  return {
    ok: !res.error && res.status === 0,
    status: res.status,
    stdout: (res.stdout || '').trim(),
    stderr: (res.stderr || '').trim(),
    error: res.error?.message || (res.status !== 0 ? `exit ${res.status}` : null),
    bin: resolved,
  };
}

export function run(exe, args = [], opts = {}) {
  const res = runSoft(exe, args, opts);
  if (!res.ok) {
    const detail = res.error || res.stderr || 'unknown error';
    throw Error(`${exe} ${args.slice(0, 2).join(' ')} failed: ${detail}`);
  }
  return res.stdout;
}

export function git(cwd, ...args) {
  return run(win ? 'git.exe' : 'git', args, { cwd });
}

export function gitSoft(cwd, ...args) {
  return runSoft(win ? 'git.exe' : 'git', args, { cwd });
}

export const head = (cwd) => git(cwd, 'rev-parse', 'HEAD');
export const clean = (cwd) => !git(cwd, 'status', '--porcelain=v1', '--untracked-files=all');

export function normalizePathCmp(p) {
  const resolved = path.resolve(p);
  return win ? resolved.toLowerCase() : resolved;
}

export function acquireLock(dir, filename = 'controller.lock', meta = {}) {
  fs.mkdirSync(dir, { recursive: true });
  const p = path.join(dir, filename);
  for (let i = 0; i < 2; i++) {
    try {
      const fd = fs.openSync(p, 'wx');
      try {
        fs.writeFileSync(
          fd,
          JSON.stringify({ pid: process.pid, host: os.hostname(), startedAt: new Date().toISOString(), ...meta })
        );
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      return () => {
        try {
          if (readJson(p).pid === process.pid) fs.unlinkSync(p);
        } catch {}
      };
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      let old;
      try {
        old = readJson(p);
      } catch {
        throw Error(`Uncertain lock: inspect ${p}; never remove while any controller is running.`);
      }
      if (old.host !== os.hostname() || !Number.isInteger(old.pid)) {
        throw Error(`Lock belongs to an unknown host/process (${p}).`);
      }
      try {
        process.kill(old.pid, 0);
        const owner = old.accountKey ? ` for account '${old.accountKey}'` : old.project ? ` for project '${old.project}'` : '';
        throw Error(`Controller already running${owner} (PID ${old.pid}).`);
      } catch (x) {
        if (x.code !== 'ESRCH') throw x;
      }
      fs.unlinkSync(p);
    }
  }
  throw Error(`Cannot acquire lock: ${p}`);
}

export function accountLockFilename(accountKey) {
  const hash = createHash('sha256').update(String(accountKey)).digest('hex').slice(0, 16);
  return `account-${hash}.lock`;
}

// Acquire a per-project lock plus deadlock-free sorted per-account locks so unrelated projects
// using separate accounts can run concurrently while shared quota accounts remain serialized.
export function acquireRunLocks(globalRoot, projectStateDir, accountKeys = [], projectDir = null) {
  const locksDir = path.join(globalRoot, 'locks');
  const uniqueAccounts = [...new Set((accountKeys || []).filter((k) => typeof k === 'string' && k.length > 0 && k !== 'opencode:free'))].sort();
  const releases = [];
  try {
    releases.push(acquireLock(projectStateDir, 'controller.lock', { scope: 'project', project: projectDir }));
    for (const accountKey of uniqueAccounts) {
      releases.push(acquireLock(locksDir, accountLockFilename(accountKey), { scope: 'account', accountKey, project: projectDir }));
    }
    return () => {
      for (const rel of releases.reverse()) {
        try { rel(); } catch {}
      }
    };
  } catch (e) {
    for (const rel of releases.reverse()) {
      try { rel(); } catch {}
    }
    throw e;
  }
}
