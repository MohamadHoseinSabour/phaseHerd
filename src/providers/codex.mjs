import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { expandHome, resolveBin, runSoft, safeToken, win, spawnArgsFor, normalizePathCmp } from '../core.mjs';
import { integrationStatus } from '../herdr.mjs';

export function parseCodexRateLimits(result) {
  const l = result?.rateLimits;
  const buckets = result?.rateLimitsByLimitId;
  const all = [
    ...(l ? [l] : []),
    ...(buckets && typeof buckets === 'object' ? Object.values(buckets) : []),
  ];
  if (!all.length) throw Error('Missing Codex rate limits in app-server response');
  const rows = [];
  for (const v of all) {
    let found = 0;
    for (const key of ['primary', 'secondary']) {
      const w = v?.[key];
      if (w == null) continue;
      if (typeof w.usedPercent !== 'number' || !Number.isFinite(w.usedPercent) || w.usedPercent < 0 || w.usedPercent > 100) {
        throw Error('Invalid Codex usedPercent value');
      }
      rows.push({
        bucket: `${v.limitId || 'default'}/${key}`,
        remaining: 100 - w.usedPercent,
        reset: w.resetsAt ?? null,
      });
      found++;
    }
    if (!found) throw Error('Unknown Codex quota window format');
  }
  return rows;
}

function killProcessTree(child) {
  if (!child || !child.pid) return;
  try {
    if (win) {
      spawnSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
        timeout: 4000,
      });
    } else {
      child.kill('SIGTERM');
    }
  } catch {
    try { child.kill(); } catch {}
  }
}

function queryCodexQuotaOnce(codexHomeDir, env = process.env, timeoutMs = 25000) {
  return new Promise((resolve, reject) => {
    const childEnv = { ...env };
    if (codexHomeDir) childEnv.CODEX_HOME = expandHome(codexHomeDir);
    const bin = resolveBin('codex', childEnv);
    if (!bin) return reject(Error('codex CLI not found on PATH'));
    const spec = spawnArgsFor(bin, ['app-server']);
    const p = spawn(spec.exe, spec.args, {
      env: childEnv,
      stdio: ['pipe', 'pipe', 'ignore'],
      windowsHide: true,
      windowsVerbatimArguments: spec.windowsVerbatimArguments,
    });
    let buf = '';
    let done = false;
    const finish = (err, val) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { p.stdin.end(); } catch {}
      killProcessTree(p);
      err ? reject(err) : resolve(val);
    };
    const timer = setTimeout(() => finish(Error('Codex quota query timeout')), timeoutMs);
    const send = (o) => {
      try { p.stdin.write(JSON.stringify(o) + '\n'); } catch (e) { finish(e); }
    };
    p.on('error', (e) => finish(e));
    p.on('exit', () => finish(Error('Codex app-server exited before returning rate limits')));
    p.stdin.on('error', (e) => finish(e));
    p.stdout.setEncoding('utf8');
    p.stdout.on('data', (chunk) => {
      buf += chunk;
      if (buf.length > 4 * 1024 * 1024) return finish(Error('Oversized Codex app-server output'));
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 1);
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        if (msg.id === 1) {
          if (msg.error) return finish(Error('Codex app-server initialize rejected'));
          send({ method: 'initialized' });
          send({ id: 2, method: 'account/rateLimits/read' });
        }
        if (msg.id === 2) {
          if (msg.error) return finish(Error('Codex account/rateLimits/read rejected'));
          try { finish(null, parseCodexRateLimits(msg.result)); } catch (e) { finish(e); }
        }
      }
    });
    send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'phaseherd-quota', title: 'PhaseHerd Quota Probe', version: '1.0.0' } } });
  });
}

export async function queryCodexQuota(codexHomeDir, env = process.env) {
  let lastErr;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      return await queryCodexQuotaOnce(codexHomeDir, env, 25000);
    } catch (e) {
      lastErr = e;
      if (attempt === 0 && /timeout|exited before returning/i.test(e.message || '')) {
        await new Promise((r) => setTimeout(r, 800));
        continue;
      }
      throw e;
    }
  }
  throw lastErr;
}

function profileEnv(profile = {}, baseEnv = process.env) {
  const out = { ...baseEnv };
  if (profile?.codexHome) out.CODEX_HOME = expandHome(profile.codexHome);
  return out;
}

export const codexAdapter = {
  id: 'codex',
  displayName: 'OpenAI Codex CLI',
  herdrAgentName: 'codex',
  herdrIntegrationKey: 'codex',
  isPrimary: true,
  capabilities: {
    modelsList: false,
    reasoningEffort: true,
    supportedEfforts: ['low', 'medium', 'high', 'xhigh'],
    quotaTelemetry: true,
    quotaType: 'account_quota',
    contextWindow: false,
    profileIsolation: true,
    sessionRecovery: 'herdr_pane',
    sessionResume: true,
    sessionResumeCommand: 'codex resume <session-id>',
    safeInterrupt: 'herdr_esc',
  },

  detectInstallation(env = process.env) {
    const bin = resolveBin('codex', env);
    return { installed: !!bin, bin };
  },

  detectVersion(env = process.env) {
    const { installed, bin } = this.detectInstallation(env);
    if (!installed) return { version: null, error: 'Not installed' };
    const r = runSoft(bin, ['--version'], { env, timeout: 10000 });
    if (!r.ok) return { version: null, error: r.error || r.stderr };
    return { version: r.stdout.match(/([0-9]+\.[0-9]+\.[0-9][^\s]*)/)?.[1] || r.stdout, raw: r.stdout };
  },

  checkAuth(profile = {}, env = process.env) {
    const { installed, bin } = this.detectInstallation(env);
    if (!installed) return { authenticated: false, status: 'missing', detail: 'Codex CLI not installed' };
    const e = profileEnv(profile, env);
    const homeDir = profile?.codexHome ? expandHome(profile.codexHome) : null;
    if (homeDir && !fs.existsSync(homeDir)) {
      return { authenticated: false, status: 'missing_profile_dir', detail: `CODEX_HOME directory does not exist: ${homeDir}` };
    }
    const r = runSoft(bin, ['login', 'status'], { env: e, timeout: 10000 });
    if (r.ok && /logged in/i.test(r.stdout + ' ' + r.stderr)) {
      return { authenticated: true, status: 'ready', detail: r.stdout.split(/\r?\n/)[0] || 'Authenticated' };
    }
    // Secondary presence check without reading token contents.
    const checkDir = homeDir || path.join(expandHome('~'), '.codex');
    const authExists = fs.existsSync(path.join(checkDir, 'auth.json'));
    if (!r.ok && authExists) {
      return { authenticated: false, status: 'unverified', detail: `auth.json exists at ${checkDir}, but 'codex login status' failed: ${r.error || r.stderr}` };
    }
    return {
      authenticated: false,
      status: 'auth_required',
      detail: r.stderr || r.stdout || 'Not logged in',
      remediation: homeDir
        ? `Set CODEX_HOME="${homeDir}" and run: codex login`
        : 'Run: codex login',
    };
  },

  listModels() {
    return {
      supported: false,
      models: [],
      note: 'Codex CLI does not expose a model-list subcommand; leave model unset for CLI default or supply an explicit model ID.',
    };
  },

  resolveReasoningEffort(requested) {
    if (!requested || requested === 'provider-default') {
      return { value: 'provider-default', applied: false, flagValue: null, note: 'Using provider-configured default reasoning effort.' };
    }
    if (this.capabilities.supportedEfforts.includes(requested)) {
      return { value: requested, applied: true, flagValue: requested, note: null };
    }
    return {
      value: 'provider-default',
      applied: false,
      flagValue: null,
      note: `Reasoning effort '${requested}' is not in verified Codex CLI set (${this.capabilities.supportedEfforts.join(', ')}); falling back to provider-default.`,
    };
  },

  buildLaunchCommand({ model = null, effort = null } = {}) {
    const exe = `codex${win ? '.cmd' : ''}`;
    const args = [];
    const resolvedEffort = this.resolveReasoningEffort(effort);
    if (resolvedEffort.applied && resolvedEffort.flagValue) {
      args.push('-c', `model_reasoning_effort=${safeToken(resolvedEffort.flagValue, 'effort')}`);
    }
    if (model && model !== 'provider-configured-default') {
      args.push('--model', safeToken(model, 'model'));
    }
    return { command: [exe, ...args].join(' '), exe, args, effortInfo: resolvedEffort };
  },

  buildResumeCommand({ model = null, effort = null, sessionId = null } = {}) {
    if (!sessionId) return null;
    const base = this.buildLaunchCommand({ model, effort });
    const safeId = safeToken(sessionId, 'sessionId');
    const args = ['resume', safeId, ...base.args];
    return { command: [base.exe, ...args].join(' '), exe: base.exe, args, effortInfo: base.effortInfo };
  },

  buildProfileEnv(profile = {}) {
    const out = {};
    if (profile?.codexHome) out.CODEX_HOME = expandHome(profile.codexHome);
    return out;
  },

  accountKey(profile = {}) {
    const dir = profile?.codexHome ? expandHome(profile.codexHome) : path.join(expandHome('~'), '.codex');
    return `codex:${normalizePathCmp(dir)}`;
  },

  async readQuota(profile = {}, env = process.env) {
    const key = this.accountKey(profile);
    try {
      const rows = await queryCodexQuota(profile?.codexHome || null, env);
      return {
        provider: this.id,
        accountKey: key,
        telemetryType: 'account_quota',
        supported: true,
        remaining: Math.min(...rows.map((r) => r.remaining)),
        rows,
        error: null,
      };
    } catch (e) {
      return {
        provider: this.id,
        accountKey: key,
        telemetryType: 'account_quota',
        supported: true,
        remaining: null,
        rows: [],
        error: this.formatError(e),
      };
    }
  },

  checkIntegration(profile = {}, env = process.env) {
    return integrationStatus(this.herdrIntegrationKey, profileEnv(profile, env));
  },

  formatError(err) {
    return err?.message || String(err);
  },
};
