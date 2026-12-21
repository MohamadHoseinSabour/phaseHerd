import { resolveBin, runSoft, safeToken, win } from '../core.mjs';
import { integrationStatus } from '../herdr.mjs';

export const PREFERRED_FREE_MODEL = 'opencode/deepseek-v4.1-flash-free';

// Fallback pattern only when verbose cost metadata is unavailable.
const EXPLICIT_FREE_RE = /^opencode\/(?:[a-zA-Z0-9._-]+-free|big-pickle)$/;

export function isExplicitFreeModelId(modelId) {
  return typeof modelId === 'string' && EXPLICIT_FREE_RE.test(modelId.trim());
}

export function parseOpenCodeModelsVerbose(output) {
  const models = [];
  const text = String(output || '');
  const blocks = text.split(/\r?\n(?=opencode\/)/);
  for (const block of blocks) {
    const nl = block.indexOf('\n');
    if (nl < 0) continue;
    const id = block.slice(0, nl).trim();
    if (!id.startsWith('opencode/')) continue;
    try {
      const meta = JSON.parse(block.slice(nl + 1).trim());
      const costIn = meta?.cost?.input;
      const costOut = meta?.cost?.output;
      const isFree = costIn === 0 && costOut === 0;
      models.push({
        id,
        name: meta.name || id,
        status: meta.status || 'unknown',
        free: isFree,
        cost: meta.cost || null,
        limit: meta.limit || null,
        variants: meta.variants && typeof meta.variants === 'object' ? Object.keys(meta.variants) : [],
      });
    } catch {
      // Skip unparseable block
    }
  }
  return models;
}

export function parseOpenCodeModelsPlain(output) {
  const models = [];
  for (const raw of String(output || '').split(/\r?\n/)) {
    const id = raw.trim();
    if (!id.startsWith('opencode/')) continue;
    models.push({
      id,
      name: id,
      status: 'unknown',
      free: isExplicitFreeModelId(id),
      cost: null,
      limit: null,
      variants: [],
    });
  }
  return models;
}

export const opencodeAdapter = {
  id: 'opencode',
  displayName: 'OpenCode',
  herdrAgentName: 'opencode',
  herdrIntegrationKey: 'opencode',
  isPrimary: false,
  capabilities: {
    modelsList: true,
    reasoningEffort: false, // TUI --help does not advertise --variant; headless `opencode run` supports --variant.
    headlessMode: true,
    supportedEfforts: [],
    variantMetadataAvailable: true,
    quotaTelemetry: false,
    quotaType: 'free_model',
    contextWindow: true,
    profileIsolation: false,
    sessionRecovery: 'herdr_pane',
    sessionResume: true,
    sessionResumeCommand: 'opencode --session <id>',
    safeInterrupt: 'herdr_esc',
  },

  detectInstallation(env = process.env) {
    const bin = resolveBin('opencode', env);
    return { installed: !!bin, bin };
  },

  detectVersion(env = process.env) {
    const { installed, bin } = this.detectInstallation(env);
    if (!installed) return { version: null, error: 'Not installed' };
    const r = runSoft(bin, ['--version'], { env, timeout: 15000 });
    if (!r.ok) return { version: null, error: r.error || r.stderr };
    return { version: r.stdout.match(/([0-9]+\.[0-9]+\.[0-9][^\s]*)/)?.[1] || r.stdout, raw: r.stdout };
  },

  checkAuth(_profile = {}, env = process.env) {
    const { installed } = this.detectInstallation(env);
    if (!installed) return { authenticated: false, status: 'missing', detail: 'OpenCode CLI not installed' };
    return {
      authenticated: true,
      status: 'ready',
      detail: 'OpenCode free-model catalog uses no paid API key requirement',
    };
  },

  listModels(_profile = {}, env = process.env, { freeOnly = false, timeout = 60000 } = {}) {
    const { installed, bin } = this.detectInstallation(env);
    if (!installed) return { supported: true, models: [], error: 'OpenCode CLI not installed' };
    const verbose = runSoft(bin, ['models', 'opencode', '--verbose'], { env, timeout });
    let models = [];
    if (verbose.ok && verbose.stdout) {
      models = parseOpenCodeModelsVerbose(verbose.stdout);
    }
    if (!models.length) {
      const plain = runSoft(bin, ['models', 'opencode'], { env, timeout });
      if (!plain.ok) {
        return { supported: true, models: [], error: plain.error || plain.stderr || 'Failed to list OpenCode models' };
      }
      models = parseOpenCodeModelsPlain(plain.stdout);
    }
    return {
      supported: true,
      models: freeOnly ? models.filter((m) => m.free === true) : models,
    };
  },

  resolveReasoningEffort(requested, modelInfo = null, { mode = 'tui' } = {}) {
    if (!requested || requested === 'provider-default') {
      return { value: 'provider-default', applied: false, flagValue: null, note: 'Using provider-default variant.' };
    }
    const availableVariants = Array.isArray(modelInfo?.variants) ? modelInfo.variants : [];
    if (availableVariants.length && !availableVariants.includes(requested)) {
      return {
        value: 'provider-default',
        applied: false,
        flagValue: null,
        note: `Variant '${requested}' is not listed for ${modelInfo?.id || 'this model'} (available: ${availableVariants.join(', ')}); falling back to provider-default.`,
      };
    }
    if (mode === 'headless') {
      safeToken(requested, 'variant');
      return {
        value: requested,
        applied: true,
        flagValue: requested,
        note: null,
      };
    }
    return {
      value: 'provider-default',
      applied: false,
      flagValue: null,
      note: `OpenCode interactive TUI (--help) does not advertise a --variant flag; using provider-default for '${requested}'. Use worker profile mode="headless" to pass --variant via 'opencode run'.`,
    };
  },

  buildLaunchCommand({ model = PREFERRED_FREE_MODEL, effort = null, variant = null } = {}) {
    const exe = `opencode${win ? '.cmd' : ''}`;
    const safeModel = safeToken(model, 'model');
    const args = ['--model', safeModel];
    const requested = variant || effort;
    const effortInfo = this.resolveReasoningEffort(requested, null, { mode: 'tui' });
    return { command: [exe, ...args].join(' '), exe, args, effortInfo };
  },

  buildResumeCommand({ model = PREFERRED_FREE_MODEL, effort = null, variant = null, sessionId = null } = {}) {
    if (!sessionId) return null;
    const base = this.buildLaunchCommand({ model, effort, variant });
    const safeId = safeToken(sessionId, 'sessionId');
    const args = ['--session', safeId, ...base.args];
    return { command: [base.exe, ...args].join(' '), exe: base.exe, args, effortInfo: base.effortInfo };
  },

  buildHeadlessCommand({ model = PREFERRED_FREE_MODEL, effort = null, variant = null, prompt = '', title = null, sessionId = null, cwd = null, modelInfo = null } = {}) {
    const exe = `opencode${win ? '.cmd' : ''}`;
    const safeModel = safeToken(model, 'model');
    const requested = variant || effort;
    const effortInfo = this.resolveReasoningEffort(requested, modelInfo, { mode: 'headless' });
    const args = ['run', '--model', safeModel];
    if (effortInfo.applied && effortInfo.flagValue) {
      args.push('--variant', safeToken(effortInfo.flagValue, 'variant'));
    }
    if (cwd) args.push('--dir', cwd);
    if (title) args.push('--title', title);
    if (sessionId) args.push('--session', safeToken(sessionId, 'sessionId'));
    if (prompt) args.push(prompt);
    return { exe, args, effortInfo, command: [exe, ...args.slice(0, -1)].join(' ') };
  },

  buildProfileEnv() {
    return {};
  },

  accountKey() {
    return 'opencode:free';
  },

  async readQuota() {
    return {
      provider: this.id,
      accountKey: this.accountKey(),
      telemetryType: 'free_model',
      supported: false,
      remaining: null,
      rows: [],
      error: 'OpenCode does not expose account percentage quota telemetry. Enforcing explicit free-model-only policy and timeouts.',
    };
  },

  checkIntegration(_profile = {}, env = process.env) {
    return integrationStatus(this.herdrIntegrationKey, env);
  },

  formatError(err) {
    return err?.message || String(err);
  },
};
