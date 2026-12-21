import { resolveBin, runSoft, safeToken } from '../core.mjs';
import { integrationStatus } from '../herdr.mjs';

export function parseClaudeAuth(raw) {
  const j = typeof raw === 'string' ? JSON.parse(raw) : raw;
  const loggedIn = Boolean(j?.loggedIn);
  return {
    authenticated: loggedIn,
    status: loggedIn ? 'ready' : 'auth_required',
    authMethod: j?.authMethod || 'none',
    apiProvider: j?.apiProvider || null,
    detail: loggedIn
      ? `Authenticated (${j.authMethod || 'unknown method'})`
      : 'Not logged in',
    remediation: loggedIn ? null : 'Run: claude auth login',
  };
}

export const claudeAdapter = {
  id: 'claude',
  displayName: 'Anthropic Claude Code',
  herdrAgentName: 'claude',
  herdrIntegrationKey: 'claude',
  isPrimary: true,
  capabilities: {
    modelsList: false,
    reasoningEffort: true,
    supportedEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    quotaTelemetry: false,
    quotaType: 'unknown',
    contextWindow: false,
    profileIsolation: false,
    sessionRecovery: 'herdr_pane',
    sessionResume: true,
    sessionResumeCommand: 'claude --resume <id>',
    safeInterrupt: 'herdr_esc',
  },

  detectInstallation(env = process.env) {
    const bin = resolveBin('claude', env);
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
    if (!installed) return { authenticated: false, status: 'missing', detail: 'Claude Code CLI not installed' };
    const r = runSoft(bin, ['auth', 'status'], { env, timeout: 12000 });
    if (!r.stdout) {
      return {
        authenticated: false,
        status: 'unverified',
        detail: r.stderr || r.error || 'Unable to check Claude Code auth status',
        remediation: 'Run: claude auth login',
      };
    }
    try {
      return parseClaudeAuth(r.stdout);
    } catch {
      return {
        authenticated: false,
        status: 'unverified',
        detail: 'Unrecognized output from claude auth status',
        remediation: 'Run: claude auth login',
      };
    }
  },

  listModels() {
    return {
      supported: false,
      models: [],
      note: 'Claude Code accepts model aliases (e.g. sonnet, opus) or full model IDs via --model; leave unset for CLI default.',
    };
  },

  resolveReasoningEffort(requested) {
    if (!requested || requested === 'provider-default') {
      return { value: 'provider-default', applied: false, flagValue: null, note: 'Using provider-configured default effort.' };
    }
    if (this.capabilities.supportedEfforts.includes(requested)) {
      return { value: requested, applied: true, flagValue: requested, note: null };
    }
    return {
      value: 'provider-default',
      applied: false,
      flagValue: null,
      note: `Effort '${requested}' is not in verified Claude Code set (${this.capabilities.supportedEfforts.join(', ')}); falling back to provider-default.`,
    };
  },

  buildLaunchCommand({ model = null, effort = null } = {}) {
    const exe = 'claude';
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
    const args = ['--resume', safeId, ...base.args];
    return { command: [base.exe, ...args].join(' '), exe: base.exe, args, effortInfo: base.effortInfo };
  },

  buildProfileEnv() {
    return {};
  },

  accountKey() {
    return 'claude:default';
  },

  async readQuota() {
    return {
      provider: this.id,
      accountKey: this.accountKey(),
      telemetryType: 'unknown',
      supported: false,
      remaining: null,
      rows: [],
      error: 'Claude Code CLI does not expose account percentage quota telemetry. Use conservative quota policy or block in strict mode.',
    };
  },

  checkIntegration(_profile = {}, env = process.env) {
    return integrationStatus(this.herdrIntegrationKey, env);
  },

  formatError(err) {
    return err?.message || String(err);
  },
};
