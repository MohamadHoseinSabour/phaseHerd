import { resolveBin, runSoft, safeToken } from '../core.mjs';
import { integrationStatus } from '../herdr.mjs';

export function parseAgyUsage(raw) {
  const j = typeof raw === 'string' ? JSON.parse(raw) : raw;
  if (j.status !== 'SUCCESS' || j.command?.name !== 'usage' || !Array.isArray(j.command.data?.groups) || !j.command.data.groups.length) {
    throw Error('Unknown Antigravity quota schema');
  }
  return j.command.data.groups.flatMap((g) => {
    if (!Array.isArray(g.buckets) || !g.buckets.length) {
      throw Error('Missing Antigravity quota buckets');
    }
    return g.buckets.map((b) => {
      if (typeof b.remaining_fraction !== 'number' || !Number.isFinite(b.remaining_fraction) || b.remaining_fraction < 0 || b.remaining_fraction > 1) {
        throw Error('Invalid Antigravity remaining_fraction');
      }
      return {
        bucket: b.id || b.name || 'default',
        remaining: b.remaining_fraction * 100,
        reset: b.reset_time ?? null,
      };
    });
  });
}

export function parseAgyModels(output) {
  const models = [];
  for (const line of String(output || '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || /^fetching /i.test(trimmed)) continue;
    const parts = trimmed.split('\t');
    const id = parts[0]?.trim();
    if (!id || !/^[a-zA-Z0-9._-]+$/.test(id)) continue;
    models.push({ id, label: parts[1]?.trim() || id, free: null, variants: null });
  }
  return models;
}

export const antigravityAdapter = {
  id: 'antigravity',
  displayName: 'Google Antigravity CLI',
  herdrAgentName: 'agy',
  herdrIntegrationKey: 'antigravity-cli',
  isPrimary: true,
  capabilities: {
    modelsList: true,
    reasoningEffort: true,
    supportedEfforts: ['none', 'low', 'medium', 'high', 'xhigh', 'max'],
    quotaTelemetry: true,
    quotaType: 'account_quota',
    contextWindow: false,
    profileIsolation: false,
    sessionRecovery: 'herdr_pane',
    sessionResume: true,
    sessionResumeCommand: 'agy --conversation <id>',
    safeInterrupt: 'herdr_esc',
    requiresCreditsDisabledConfirmation: true,
  },

  detectInstallation(env = process.env) {
    const bin = resolveBin('agy', env);
    return { installed: !!bin, bin };
  },

  detectVersion(env = process.env) {
    const { installed, bin } = this.detectInstallation(env);
    if (!installed) return { version: null, error: 'Not installed' };
    const r = runSoft(bin, ['--version'], { env, timeout: 10000 });
    if (!r.ok) return { version: null, error: r.error || r.stderr };
    return { version: r.stdout.match(/([0-9]+\.[0-9]+\.[0-9][^\s]*)/)?.[1] || r.stdout, raw: r.stdout };
  },

  checkAuth(_profile = {}, env = process.env) {
    const { installed, bin } = this.detectInstallation(env);
    if (!installed) return { authenticated: false, status: 'missing', detail: 'Antigravity CLI not installed' };
    const r = runSoft(bin, ['usage', '--json'], { env, timeout: 18000 });
    if (!r.ok) {
      return {
        authenticated: false,
        status: 'auth_required',
        detail: r.stderr || r.error || 'Unable to query Antigravity usage',
        remediation: 'Run: agy login',
      };
    }
    try {
      parseAgyUsage(r.stdout);
      return { authenticated: true, status: 'ready', detail: 'Authenticated (usage telemetry accessible)' };
    } catch (e) {
      return {
        authenticated: false,
        status: 'auth_required',
        detail: e.message,
        remediation: 'Verify Antigravity session with: agy login',
      };
    }
  },

  listModels(_profile = {}, env = process.env) {
    const { installed, bin } = this.detectInstallation(env);
    if (!installed) return { supported: true, models: [], error: 'Not installed' };
    const r = runSoft(bin, ['models'], { env, timeout: 20000 });
    if (!r.ok) return { supported: true, models: [], error: r.error || r.stderr };
    return { supported: true, models: parseAgyModels(r.stdout) };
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
      note: `Reasoning effort '${requested}' is not supported by Antigravity CLI (${this.capabilities.supportedEfforts.join(', ')}); falling back to provider-default.`,
    };
  },

  buildLaunchCommand({ model = null, effort = null } = {}) {
    const exe = 'agy';
    const args = [];
    const resolvedEffort = this.resolveReasoningEffort(effort);
    if (resolvedEffort.applied && resolvedEffort.flagValue) {
      args.push('--effort', safeToken(resolvedEffort.flagValue, 'effort'));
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
    const args = ['--conversation', safeId, ...base.args];
    return { command: [base.exe, ...args].join(' '), exe: base.exe, args, effortInfo: base.effortInfo };
  },

  buildProfileEnv() {
    return {};
  },

  accountKey() {
    return 'antigravity:default';
  },

  async readQuota(_profile = {}, env = process.env) {
    const key = this.accountKey();
    const { installed, bin } = this.detectInstallation(env);
    if (!installed) {
      return { provider: this.id, accountKey: key, telemetryType: 'account_quota', supported: true, remaining: null, rows: [], error: 'Antigravity CLI not installed' };
    }
    const r = runSoft(bin, ['usage', '--json'], { env, timeout: 18000 });
    if (!r.ok) {
      return { provider: this.id, accountKey: key, telemetryType: 'account_quota', supported: true, remaining: null, rows: [], error: r.error || r.stderr };
    }
    try {
      const rows = parseAgyUsage(r.stdout);
      return {
        provider: this.id,
        accountKey: key,
        telemetryType: 'account_quota',
        supported: true,
        remaining: Math.min(...rows.map((x) => x.remaining)),
        rows,
        error: null,
      };
    } catch (e) {
      return { provider: this.id, accountKey: key, telemetryType: 'account_quota', supported: true, remaining: null, rows: [], error: this.formatError(e) };
    }
  },

  checkIntegration(_profile = {}, env = process.env) {
    return integrationStatus(this.herdrIntegrationKey, env);
  },

  formatError(err) {
    return err?.message || String(err);
  },
};
