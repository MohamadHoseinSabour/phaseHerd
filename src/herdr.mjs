import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { normalizePathCmp, run, runSoft, resolveBin, sleep, win } from './core.mjs';

export function herdrBin(env = process.env) {
  return resolveBin('herdr', env);
}

export function herdrExec(...args) {
  const opts = args.length && typeof args[args.length - 1] === 'object' && !Array.isArray(args[args.length - 1])
    ? args.pop()
    : {};
  const raw = run('herdr', args, opts);
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, raw: '' };
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed.error) throw Error(`Herdr ${args.slice(0, 2).join(' ')} failed: ${parsed.error?.message || 'error'}`);
      return parsed.result || parsed;
    } catch (e) {
      if (e.message.startsWith('Herdr ')) throw e;
    }
  }
  return { ok: true, raw: trimmed };
}

export function herdrCall(...args) {
  const opts = args.length && typeof args[args.length - 1] === 'object' && !Array.isArray(args[args.length - 1])
    ? args.pop()
    : {};
  const raw = run('herdr', args, opts);
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw Error(`Herdr ${args.slice(0, 2).join(' ')} returned invalid JSON`);
  }
  if (parsed.error || !parsed.result) {
    throw Error(`Herdr ${args.slice(0, 2).join(' ')} failed: ${parsed.error?.message || 'missing result'}`);
  }
  return parsed.result;
}

export function detectHerdr(env = process.env) {
  const bin = herdrBin(env);
  if (!bin) return { installed: false, version: null, connected: false, error: 'herdr executable not found on PATH' };
  const ver = runSoft(bin, ['--version'], { env, timeout: 10000 });
  const version = ver.ok ? (ver.stdout.match(/([0-9]+\.[0-9]+[^\s]*)/)?.[1] || ver.stdout) : null;
  const ws = runSoft(bin, ['workspace', 'list'], { env, timeout: 10000 });
  let connected = false;
  let error = null;
  if (ws.ok) {
    try {
      const j = JSON.parse(ws.stdout);
      connected = !j.error && !!j.result;
      if (!connected) error = j.error?.message || 'Herdr workspace list returned error';
    } catch {
      error = 'Herdr workspace list returned non-JSON output';
    }
  } else {
    error = ws.error || ws.stderr || 'Herdr server not reachable';
  }
  return { installed: true, bin, version, connected, error };
}

export function integrationStatus(integrationKey, env = process.env) {
  if (!integrationKey) return { supported: false, installed: false, current: false, detail: 'No Herdr integration key' };
  const res = runSoft('herdr', ['integration', 'status'], { env, timeout: 15000 });
  if (!res.ok) {
    return { supported: true, installed: false, current: false, detail: res.error || res.stderr || 'Unable to query Herdr integrations' };
  }
  const re = new RegExp(`^${integrationKey.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}:\\s*([^\\r\\n]+)`, 'mi');
  const match = res.stdout.match(re);
  if (!match) {
    return { supported: true, installed: false, current: false, detail: `Integration '${integrationKey}' not listed by Herdr` };
  }
  const line = match[1].trim();
  const current = /^current\s*\(/i.test(line);
  const notInstalled = /^not installed/i.test(line);
  return {
    supported: true,
    installed: !notInstalled,
    current,
    detail: line,
    remediation: current ? null : `Run: herdr integration install ${integrationKey}`,
  };
}

export const liveFor = (a, list) =>
  a && a.terminalId && list.find(
    (l) => l.pane_id === a.paneId && l.agent === a.expected && l.terminal_id === a.terminalId && l.name === a.name
  );

export const ready = (l) => !!l && ['idle', 'done'].includes(l.agent_status);

export function extractSessionId(entry) {
  const val = entry?.agent_session?.value;
  if (typeof val !== 'string') return null;
  const trimmed = val.trim();
  if (!trimmed || !/^[a-zA-Z0-9_.:@-]{3,160}$/.test(trimmed)) return null;
  return trimmed;
}

export function sameCwd(a, b) {
  if (!a || !b || typeof a !== 'string' || typeof b !== 'string') return false;
  try {
    return normalizePathCmp(a) === normalizePathCmp(b);
  } catch {
    return false;
  }
}

const SHELL_TITLE_RE = /(?:powershell(?:\.exe)?|pwsh(?:\.exe)?|cmd\.exe|windows\\system32\\cmd|bash|zsh|fish|\/sh\b|^sh$)/i;

export function isShellPane(pane) {
  if (!pane) return false;
  if (pane.agent) return false;
  if (pane.agent_status && pane.agent_status !== 'unknown') return false;
  const title = String(pane.terminal_title_stripped || pane.terminal_title || '').trim();
  if (!title) return true;
  return SHELL_TITLE_RE.test(title);
}

export function listWorkspaces() {
  try {
    const res = herdrCall('workspace', 'list');
    return Array.isArray(res.workspaces) ? res.workspaces : [];
  } catch {
    return null;
  }
}

export function listPanes(workspaceId = null) {
  try {
    const args = ['pane', 'list'];
    if (workspaceId) args.push('--workspace', workspaceId);
    const res = herdrCall(...args);
    return Array.isArray(res.panes) ? res.panes : [];
  } catch {
    return [];
  }
}

export function listAgents() {
  return herdrCall('agent', 'list').agents || [];
}

export function captureSessionId(agentState, liveEntry) {
  const sid = extractSessionId(liveEntry);
  if (!sid || !agentState || agentState.sessionId === sid) return false;
  if (Array.isArray(agentState.retiredSessionIds) && agentState.retiredSessionIds.includes(sid)) {
    return false;
  }
  agentState.sessionId = sid;
  return true;
}

export function sendSoftInterrupt(agentName) {
  return herdrExec('agent', 'send-keys', agentName, 'esc');
}

export function sendPrompt(agentName, text) {
  return herdrCall('agent', 'prompt', agentName, text);
}

export function readVisible(agentName, lines = 12) {
  const res = runSoft('herdr', ['agent', 'read', agentName, '--source', 'visible', '--lines', String(lines)], { timeout: 5000 });
  return res.ok ? res.stdout : '';
}

export function utf8Env(baseEnv = process.env) {
  return {
    ...baseEnv,
    PYTHONUTF8: '1',
    PYTHONIOENCODING: 'utf-8',
    LC_ALL: baseEnv.LC_ALL || 'en_US.UTF-8',
    LANG: baseEnv.LANG || 'en_US.UTF-8',
  };
}

// Safely probes whether the installed Herdr binary accepts `[ui] pane_transforms = ["bidi"]`
// using a temporary config file. Never modifies the user's real Herdr config.
export function checkHerdrBidiSupport(env = process.env) {
  const bin = herdrBin(env);
  if (!bin) return { supported: false, reason: 'Herdr not installed' };
  const tmpFile = path.join(os.tmpdir(), `phaseherd-herdr-bidi-${process.pid}-${Date.now()}.toml`);
  try {
    fs.writeFileSync(tmpFile, '[ui]\npane_transforms = ["bidi"]\n', 'utf8');
    const res = runSoft(bin, ['config', 'check'], {
      env: { ...env, HERDR_CONFIG_PATH: tmpFile },
      timeout: 8000,
    });
    const combined = `${res.stdout}\n${res.stderr}`;
    if (res.ok && !/unknown config key/i.test(combined)) {
      return {
        supported: true,
        configSnippet: '[ui]\npane_transforms = ["bidi"]',
        reason: 'Installed Herdr accepts ui.pane_transforms = ["bidi"] for RTL reordering inside panes.',
      };
    }
    return {
      supported: false,
      reason: 'Installed Herdr version does not support ui.pane_transforms = ["bidi"] (grid terminals may still split/reverse Persian). Use phaseherd dashboard (RTL) and final-report.html for shaped Persian text.',
    };
  } catch (e) {
    return { supported: false, reason: `Unable to probe Herdr BiDi option: ${e.message}` };
  } finally {
    try { fs.unlinkSync(tmpFile); } catch {}
  }
}

export async function ensureHerdrRunning({ env = process.env, timeoutMs = 30000, pollMs = 1000 } = {}) {
  const initial = detectHerdr(env);
  if (!initial.installed) {
    throw Error('Herdr is not installed on PATH. Install from https://herdr.dev first.');
  }
  if (initial.connected) return { started: false, info: initial };

  const childEnv = utf8Env(env);
  if (win) {
    const wt = resolveBin('wt', childEnv);
    const launchArgs = wt
      ? ['new-tab', '--title', 'Herdr', 'cmd.exe', '/k', 'chcp 65001 >nul && herdr']
      : ['/c', 'start', 'Herdr', 'cmd.exe', '/k', 'chcp 65001 >nul && herdr'];
    const exe = wt || (process.env.ComSpec || 'cmd.exe');
    const child = spawn(exe, launchArgs, {
      env: childEnv,
      detached: true,
      stdio: 'ignore',
      windowsHide: false,
    });
    child.unref();
  } else {
    const child = spawn('herdr', ['server'], {
      env: childEnv,
      detached: true,
      stdio: 'ignore',
    });
    child.unref();
  }

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await sleep(pollMs);
    const check = detectHerdr(env);
    if (check.connected) return { started: true, info: check };
  }
  throw Error('Herdr was launched but did not become reachable before timeout. Check the Herdr window and retry.');
}
