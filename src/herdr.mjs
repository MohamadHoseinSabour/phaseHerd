import { run, runSoft, resolveBin } from './core.mjs';

export function herdrBin(env = process.env) {
  return resolveBin('herdr', env);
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

export function listAgents() {
  return herdrCall('agent', 'list').agents || [];
}

export function sendSoftInterrupt(agentName) {
  return herdrCall('agent', 'send-keys', agentName, 'esc');
}

export function sendPrompt(agentName, text) {
  return herdrCall('agent', 'prompt', agentName, text);
}

export function readVisible(agentName, lines = 12) {
  const res = runSoft('herdr', ['agent', 'read', agentName, '--source', 'visible', '--lines', String(lines)], { timeout: 5000 });
  return res.ok ? res.stdout : '';
}
