import fs from 'node:fs';
import path from 'node:path';
import { atomicWrite, expandHome, must, readJson, safeToken } from './core.mjs';
import { globalStateRoot } from './store.mjs';
import { getProvider } from './providers/index.mjs';
import { PREFERRED_FREE_MODEL, isExplicitFreeModelId } from './providers/opencode.mjs';
import { buildPresetRoles, ROLE_IDS } from './presets.mjs';

export const CONFIG_VERSION = 1;
export const PROJECT_CONFIG_DIR = '.phaseherd';
export const PROJECT_CONFIG_FILE = 'config.json';

export const projectConfigPath = (projectDir) =>
  path.join(projectDir, PROJECT_CONFIG_DIR, PROJECT_CONFIG_FILE);

export const profilesPath = () => path.join(globalStateRoot(), 'profiles.json');

export const DEFAULT_EXCLUDES = [
  '.phaseherd',
  'node_modules',
  '.venv',
  'venv',
  'vendor',
  'dist',
  'build',
  'target',
  'coverage',
  '.git',
];

export const DEFAULT_PROTECTED_PATHS = [
  '.phaseherd',
  'Herdr-Team',
  'Herdr-Team-V3',
];

const SECRET_KEY_RE = /(api[_-]?key|token|secret|password|credential|bearer|private[_-]?key|auth[_-]?json)/i;

export function createDefaultConfig({
  preset = 'codex-opencode',
  roles = null,
  workerModel = PREFERRED_FREE_MODEL,
  quotaPolicy = 'strict',
  dashboardPort = 47631,
  reportLanguage = 'en',
} = {}) {
  const chosenRoles = roles || buildPresetRoles(preset, { workerModel }) || buildPresetRoles('codex-opencode', { workerModel });
  return {
    version: CONFIG_VERSION,
    preset,
    roles: chosenRoles,
    workerProfiles: [
      {
        id: 'standard',
        provider: chosenRoles.worker?.provider || 'opencode',
        model: chosenRoles.worker?.model || workerModel,
        effort: chosenRoles.worker?.effort || 'provider-default',
        variant: null,
        mode: 'tui',
      },
    ],
    maxWorkers: 6,
    maxPhases: 30,
    maxTasksPerPhase: 20,
    maxReviewRounds: 3,
    maxRetries: 2,
    fastFixEnabled: true,
    deterministicIdleRetry: true,
    idleGraceSeconds: 30,
    blockedGraceSeconds: 90,
    jobTimeoutMinutes: 45,
    leadIdleGraceSeconds: 30,
    leadConsultMinutes: 5,
    leadDirectConsult: true,
    leadDirectConsultMinutes: 20,
    leadStrictIdleGuard: false,
    proactiveLeadBriefs: true,
    reviewStrictness: 'balanced', // 'strict' | 'balanced' | 'mvp'
    autoReconcile: true,
    autoScopeReplan: true,
    maxScopeReplansPerPhase: 2,
    contextCheckSeconds: 60,
    contextRotatePercent: 85,
    maxFilesPerReviewSlice: 20,
    maxLinesPerReviewSlice: 1200,
    quota: {
      policy: quotaPolicy, // 'strict' | 'conservative'
      onExhausted: 'pause_all', // 'pause_all' | 'wait_provider' | 'continue_independent'
      autoResume: false,
      providerBackoffSeconds: 30,
      accountPools: {}, // e.g. { codex: ['gpt-01', 'gpt-02'] } — explicit opt-in only
      loadBalanceStrategy: 'highest_remaining', // 'highest_remaining' | 'round_robin'
      rebalanceThresholdPercent: 15,
      stopRemainingPercent: 5,
      dispatchRemainingPercent: 8,
      pollSeconds: 30,
      maxUsageErrorRetries: 1,
      agyCreditsDisabledConfirmed: false,
    },
    verificationTimeoutMinutes: 15,
    verificationCommands: [],
    phaseChecks: {},
    dashboardPort,
    previewBranch: 'pre-main',
    reportLanguage, // 'en' | 'fa'
    codeMemory: {
      ctags: null,
      serenaEnabled: false,
      maxFiles: 20000,
      exclude: [...DEFAULT_EXCLUDES],
    },
    protectedPaths: [...DEFAULT_PROTECTED_PATHS],
  };
}

export function loadProfiles() {
  const p = profilesPath();
  if (!fs.existsSync(p)) return { version: 1, profiles: {} };
  const data = readJson(p);
  return { version: 1, profiles: data?.profiles && typeof data.profiles === 'object' ? data.profiles : {} };
}

export function saveProfiles(storeObj) {
  // Never store raw credentials/tokens in PhaseHerd profiles.
  assertNoSecrets(storeObj, 'profiles');
  atomicWrite(profilesPath(), { version: 1, profiles: storeObj.profiles || {} });
}

export function resolveRoleProfile(roleCfg, profilesObj = loadProfiles()) {
  if (!roleCfg) return {};
  const key = `${roleCfg.provider}:${roleCfg.profile || 'default'}`;
  const entry = profilesObj?.profiles?.[key] || profilesObj?.profiles?.[roleCfg.profile] || {};
  return { ...entry, id: roleCfg.profile || 'default', provider: roleCfg.provider };
}

export function assertNoSecrets(obj, label = 'configuration') {
  const walk = (val, p) => {
    if (val === null || val === undefined) return;
    if (typeof val === 'string') {
      if (/^(sk-[a-zA-Z0-9_-]{16,}|ghp_[a-zA-Z0-9]{20,}|xox[baprs]-[a-zA-Z0-9-]{16,}|AIza[0-9A-Za-z_-]{20,})/.test(val)) {
        throw Error(`Potential raw credential detected at ${label}.${p}. PhaseHerd never stores raw API keys or tokens.`);
      }
      return;
    }
    if (Array.isArray(val)) {
      val.forEach((item, idx) => walk(item, `${p}[${idx}]`));
      return;
    }
    if (typeof val === 'object') {
      for (const [k, v] of Object.entries(val)) {
        if (SECRET_KEY_RE.test(k) && typeof v === 'string' && v.trim().length > 0) {
          throw Error(`Disallowed secret-like field '${k}' at ${label}.${p}. Use CLI-managed sessions instead.`);
        }
        walk(v, p ? `${p}.${k}` : k);
      }
    }
  };
  walk(obj, '');
}

export function configUsesProvider(cfg, providerId) {
  if (!cfg?.roles) return false;
  if (Object.values(cfg.roles).some((r) => r?.provider === providerId)) return true;
  if (Array.isArray(cfg.workerProfiles) && cfg.workerProfiles.some((w) => (w.provider || 'opencode') === providerId)) return true;
  return false;
}

export function validateConfig(cfg, { profiles = null, requireAgyConfirm = false } = {}) {
  must(cfg && typeof cfg === 'object', 'Configuration must be a JSON object');
  assertNoSecrets(cfg, 'config');
  must(cfg.version === CONFIG_VERSION, `Unsupported config version: ${cfg.version} (expected ${CONFIG_VERSION})`);
  must(cfg.roles && typeof cfg.roles === 'object', 'Missing roles configuration');

  const warnings = [];
  for (const roleId of ROLE_IDS) {
    const r = cfg.roles[roleId];
    must(r && typeof r === 'object', `Missing role configuration for '${roleId}'`);
    const adapter = getProvider(r.provider);
    must(adapter, `Unknown provider '${r.provider}' for role '${roleId}'`);
    if (roleId === 'worker') {
      must(r.provider === 'opencode', `Worker role must use 'opencode' for explicit free-model safety (got '${r.provider}')`);
    } else {
      must(adapter.isPrimary, `Primary role '${roleId}' requires a primary provider (codex, antigravity, or claude), got '${r.provider}'`);
    }
    if (r.model != null) {
      safeToken(r.model, `${roleId}.model`);
    }
    if (r.profile != null) {
      safeToken(r.profile, `${roleId}.profile`);
    }
    const effortInfo = adapter.resolveReasoningEffort(r.effort);
    if (effortInfo.note && r.effort && r.effort !== 'provider-default') {
      warnings.push(`Role '${roleId}' (${adapter.id}): ${effortInfo.note}`);
    }
  }

  must(Number.isInteger(cfg.maxWorkers) && cfg.maxWorkers >= 1 && cfg.maxWorkers <= 6, 'maxWorkers must be an integer 1..6');
  must(Array.isArray(cfg.workerProfiles) && cfg.workerProfiles.length > 0 && cfg.workerProfiles.length <= cfg.maxWorkers, 'workerProfiles must have 1..maxWorkers entries');
  const seenProfileIds = new Set();
  for (const wp of cfg.workerProfiles) {
    must(typeof wp.id === 'string' && /^[a-zA-Z0-9_-]{1,35}$/.test(wp.id), `Invalid workerProfile id: ${wp.id}`);
    must(!seenProfileIds.has(wp.id), `Duplicate workerProfile id: ${wp.id}`);
    seenProfileIds.add(wp.id);
    const providerId = wp.provider || 'opencode';
    must(providerId === 'opencode', `Worker profile '${wp.id}' must use 'opencode'`);
    must(isExplicitFreeModelId(wp.model), `Worker profile '${wp.id}' model '${wp.model}' is not an explicitly free OpenCode model ID. Paid fallback is forbidden.`);
    if (wp.variant != null) {
      must(typeof wp.variant === 'string' && /^[a-zA-Z0-9_-]+$/.test(wp.variant), `Invalid variant selector on workerProfile '${wp.id}'`);
    }
    if (wp.mode != null) {
      must(['tui', 'headless'].includes(wp.mode), `Invalid mode '${wp.mode}' on workerProfile '${wp.id}' (must be 'tui' or 'headless')`);
    }
  }

  must(cfg.quota && typeof cfg.quota === 'object', 'Missing quota configuration');
  must(['strict', 'conservative'].includes(cfg.quota.policy), "quota.policy must be 'strict' or 'conservative'");
  must(cfg.quota.onExhausted == null || ['pause_all', 'wait_provider', 'continue_independent'].includes(cfg.quota.onExhausted), "quota.onExhausted must be 'pause_all', 'wait_provider', or 'continue_independent'");
  must(cfg.quota.autoResume == null || typeof cfg.quota.autoResume === 'boolean', 'quota.autoResume must be boolean');
  must(cfg.quota.providerBackoffSeconds == null || (Number.isInteger(cfg.quota.providerBackoffSeconds) && cfg.quota.providerBackoffSeconds >= 5 && cfg.quota.providerBackoffSeconds <= 600), 'quota.providerBackoffSeconds must be 5..600');
  if (cfg.quota.accountPools != null) {
    must(typeof cfg.quota.accountPools === 'object' && !Array.isArray(cfg.quota.accountPools), 'quota.accountPools must be an object mapping provider -> profile IDs[]');
    for (const [provId, pool] of Object.entries(cfg.quota.accountPools)) {
      must(getProvider(provId), `Unknown provider '${provId}' in quota.accountPools`);
      must(Array.isArray(pool) && pool.length > 0 && pool.every((id) => typeof id === 'string' && id.trim().length > 0), `quota.accountPools.${provId} must be a non-empty array of profile IDs`);
      pool.forEach((id) => safeToken(id, `quota.accountPools.${provId}`));
    }
  }
  must(cfg.quota.loadBalanceStrategy == null || ['highest_remaining', 'round_robin'].includes(cfg.quota.loadBalanceStrategy), "quota.loadBalanceStrategy must be 'highest_remaining' or 'round_robin'");
  must(cfg.quota.rebalanceThresholdPercent == null || (Number.isFinite(cfg.quota.rebalanceThresholdPercent) && cfg.quota.rebalanceThresholdPercent >= 1 && cfg.quota.rebalanceThresholdPercent <= 50), 'quota.rebalanceThresholdPercent must be 1..50');
  if (cfg.previewBranch != null) {
    safeToken(cfg.previewBranch, 'previewBranch');
    must(!['main', 'master'].includes(cfg.previewBranch.toLowerCase()), "previewBranch must not be 'main' or 'master'");
  }
  must(Number.isFinite(cfg.quota.stopRemainingPercent) && cfg.quota.stopRemainingPercent >= 1 && cfg.quota.stopRemainingPercent < 100, 'quota.stopRemainingPercent must be 1..99');
  must(Number.isFinite(cfg.quota.dispatchRemainingPercent) && cfg.quota.dispatchRemainingPercent >= cfg.quota.stopRemainingPercent && cfg.quota.dispatchRemainingPercent < 100, 'quota.dispatchRemainingPercent must be >= stopRemainingPercent and < 100');
  must(Number.isInteger(cfg.quota.pollSeconds) && cfg.quota.pollSeconds >= 15 && cfg.quota.pollSeconds <= 120, 'quota.pollSeconds must be 15..120');

  must(Number.isInteger(cfg.maxReviewRounds) && cfg.maxReviewRounds >= 1 && cfg.maxReviewRounds <= 6, 'maxReviewRounds must be 1..6');
  must(cfg.leadDirectConsult == null || typeof cfg.leadDirectConsult === 'boolean', 'leadDirectConsult must be boolean');
  must(cfg.leadDirectConsultMinutes == null || (Number.isInteger(cfg.leadDirectConsultMinutes) && cfg.leadDirectConsultMinutes >= 1 && cfg.leadDirectConsultMinutes <= 60), 'leadDirectConsultMinutes must be 1..60');
  must(cfg.leadStrictIdleGuard == null || typeof cfg.leadStrictIdleGuard === 'boolean', 'leadStrictIdleGuard must be boolean');
  must(cfg.proactiveLeadBriefs == null || typeof cfg.proactiveLeadBriefs === 'boolean', 'proactiveLeadBriefs must be boolean');
  must(cfg.reviewStrictness == null || ['strict', 'balanced', 'mvp'].includes(cfg.reviewStrictness), "reviewStrictness must be 'strict', 'balanced', or 'mvp'");
  must(cfg.autoReconcile == null || typeof cfg.autoReconcile === 'boolean', 'autoReconcile must be boolean');
  must(cfg.autoScopeReplan == null || typeof cfg.autoScopeReplan === 'boolean', 'autoScopeReplan must be boolean');
  must(cfg.maxScopeReplansPerPhase == null || (Number.isInteger(cfg.maxScopeReplansPerPhase) && cfg.maxScopeReplansPerPhase >= 1 && cfg.maxScopeReplansPerPhase <= 5), 'maxScopeReplansPerPhase must be 1..5');
  must(Number.isInteger(cfg.maxRetries) && cfg.maxRetries >= 0 && cfg.maxRetries <= 3, 'maxRetries must be 0..3');
  must(Number.isInteger(cfg.maxPhases) && cfg.maxPhases >= 1 && cfg.maxPhases <= 100, 'maxPhases must be 1..100');
  must(Number.isInteger(cfg.maxTasksPerPhase) && cfg.maxTasksPerPhase >= 1 && cfg.maxTasksPerPhase <= 30, 'maxTasksPerPhase must be 1..30');

  const timeouts = [
    cfg.idleGraceSeconds,
    cfg.blockedGraceSeconds,
    cfg.jobTimeoutMinutes,
    cfg.verificationTimeoutMinutes,
    cfg.leadIdleGraceSeconds,
    cfg.leadConsultMinutes,
    cfg.contextCheckSeconds,
  ];
  must(timeouts.every((x) => Number.isFinite(x) && x > 0), 'All timeout and grace settings must be positive numbers');
  must(Number.isFinite(cfg.contextRotatePercent) && cfg.contextRotatePercent >= 70 && cfg.contextRotatePercent <= 95, 'contextRotatePercent must be 70..95');
  must(Number.isInteger(cfg.maxFilesPerReviewSlice) && cfg.maxFilesPerReviewSlice >= 1, 'maxFilesPerReviewSlice must be >= 1');
  must(Number.isInteger(cfg.maxLinesPerReviewSlice) && cfg.maxLinesPerReviewSlice >= 100, 'maxLinesPerReviewSlice must be >= 100');
  must(Number.isInteger(cfg.dashboardPort) && cfg.dashboardPort >= 1024 && cfg.dashboardPort <= 65535, 'dashboardPort must be 1024..65535');
  must(['en', 'fa'].includes(cfg.reportLanguage || 'en'), "reportLanguage must be 'en' or 'fa'");

  must(Array.isArray(cfg.protectedPaths) && cfg.protectedPaths.every((x) => typeof x === 'string' && x.length > 0), 'protectedPaths must be an array of non-empty strings');
  must(Array.isArray(cfg.verificationCommands) && cfg.phaseChecks && typeof cfg.phaseChecks === 'object', 'Invalid verification configuration');
  for (const list of [cfg.verificationCommands, ...Object.values(cfg.phaseChecks)]) {
    must(Array.isArray(list) && list.every((c) => typeof c.exe === 'string' && c.exe.trim() && Array.isArray(c.args) && c.args.every((a) => typeof a === 'string')), 'Verification commands must be { exe, args[] } entries');
  }

  // Warn if strict quota mode is configured with a primary provider that lacks percentage telemetry.
  const usedPrimaryNoQuota = Object.entries(cfg.roles)
    .filter(([roleId]) => roleId !== 'worker')
    .map(([, r]) => getProvider(r.provider))
    .filter((p) => p && !p.capabilities.quotaTelemetry);
  if (usedPrimaryNoQuota.length && cfg.quota.policy === 'strict') {
    const names = [...new Set(usedPrimaryNoQuota.map((p) => p.displayName))].join(', ');
    warnings.push(`quota.policy is 'strict', but ${names} does not expose account percentage telemetry. Dispatch will be blocked unless policy is changed to 'conservative'.`);
  }

  if (requireAgyConfirm && configUsesProvider(cfg, 'antigravity')) {
    must(cfg.quota.agyCreditsDisabledConfirmed === true, 'Antigravity is configured: disable "Use AI Credits" via /config in agy and set quota.agyCreditsDisabledConfirmed=true.');
  }

  if (profiles) {
    for (const [roleId, r] of Object.entries(cfg.roles)) {
      if (r.provider === 'codex' && r.profile && r.profile !== 'default') {
        const prof = resolveRoleProfile(r, profiles);
        if (!prof.codexHome) {
          warnings.push(`Codex profile '${r.profile}' for role '${roleId}' has no codexHome registered in ${profilesPath()}; default CODEX_HOME will be used.`);
        }
      }
    }
  }

  return { valid: true, warnings };
}

export function loadProjectConfig(projectDir) {
  const p = projectConfigPath(projectDir);
  must(fs.existsSync(p), `No PhaseHerd configuration found at ${p}. Run: phaseherd init`);
  return readJson(p);
}

export function saveProjectConfig(projectDir, cfg) {
  assertNoSecrets(cfg, 'config');
  atomicWrite(projectConfigPath(projectDir), cfg);
}

export function exportSanitizedConfig(cfg) {
  const copy = JSON.parse(JSON.stringify(cfg));
  assertNoSecrets(copy, 'export');
  // Strip host-specific confirmation flags or local paths if any
  if (copy.codeMemory?.ctags) copy.codeMemory.ctags = null;
  if (copy.quota) copy.quota.agyCreditsDisabledConfirmed = false;
  return copy;
}

export function migrateV3TeamJson(v3TeamObj) {
  const workerProfiles = (v3TeamObj.workerProfiles || [{ id: 'standard', model: PREFERRED_FREE_MODEL, variant: null }]).map((wp) => ({
    id: wp.id || 'standard',
    provider: 'opencode',
    model: wp.model || PREFERRED_FREE_MODEL,
    effort: wp.variant || wp.effort || 'provider-default',
    variant: wp.variant || null,
  }));
  const cfg = createDefaultConfig({
    preset: 'recommended',
    workerModel: workerProfiles[0]?.model || PREFERRED_FREE_MODEL,
    quotaPolicy: 'strict',
    dashboardPort: v3TeamObj.dashboardPort || 47631,
    reportLanguage: 'fa',
  });
  cfg.roles.lead.model = v3TeamObj.leadModel ?? null;
  cfg.roles.reviewer.model = v3TeamObj.reviewerModel ?? null;
  cfg.roles.strategist.model = v3TeamObj.strategistModel ?? null;
  cfg.roles.strategist.effort = v3TeamObj.strategistEffort || 'medium';
  cfg.roles.supervisor.model = v3TeamObj.supervisorModel ?? null;
  cfg.roles.supervisor.effort = v3TeamObj.supervisorEffort || 'low';
  cfg.workerProfiles = workerProfiles;
  cfg.maxWorkers = v3TeamObj.maxWorkers ?? 6;
  cfg.maxPhases = v3TeamObj.maxPhases ?? 30;
  cfg.maxTasksPerPhase = v3TeamObj.maxTasksPerPhase ?? 20;
  cfg.maxReviewRounds = v3TeamObj.maxReviewRounds ?? 3;
  cfg.maxRetries = v3TeamObj.maxRetries ?? 2;
  cfg.idleGraceSeconds = v3TeamObj.idleGraceSeconds ?? 30;
  cfg.blockedGraceSeconds = v3TeamObj.blockedGraceSeconds ?? 90;
  cfg.jobTimeoutMinutes = v3TeamObj.jobTimeoutMinutes ?? 45;
  cfg.leadIdleGraceSeconds = v3TeamObj.leadIdleGraceSeconds ?? 30;
  cfg.leadConsultMinutes = v3TeamObj.leadConsultMinutes ?? 5;
  cfg.contextCheckSeconds = v3TeamObj.contextCheckSeconds ?? 60;
  cfg.contextRotatePercent = v3TeamObj.contextRotatePercent ?? 85;
  cfg.maxFilesPerReviewSlice = v3TeamObj.maxFilesPerReviewSlice ?? 20;
  cfg.maxLinesPerReviewSlice = v3TeamObj.maxLinesPerReviewSlice ?? 1200;
  cfg.quota.stopRemainingPercent = v3TeamObj.stopRemainingPercent ?? 5;
  cfg.quota.dispatchRemainingPercent = v3TeamObj.dispatchRemainingPercent ?? 8;
  cfg.quota.pollSeconds = v3TeamObj.quotaPollSeconds ?? 30;
  cfg.quota.agyCreditsDisabledConfirmed = Boolean(v3TeamObj.agyCreditsDisabledConfirmed);
  cfg.verificationTimeoutMinutes = v3TeamObj.verificationTimeoutMinutes ?? 15;
  cfg.verificationCommands = v3TeamObj.verificationCommands || [];
  cfg.phaseChecks = v3TeamObj.phaseChecks || {};
  cfg.codeMemory = {
    ctags: v3TeamObj.codeMemory?.ctags ?? null,
    serenaEnabled: false,
    maxFiles: v3TeamObj.codeMemory?.maxFiles ?? 20000,
    exclude: [...DEFAULT_EXCLUDES],
  };
  cfg.protectedPaths = [...DEFAULT_PROTECTED_PATHS];

  const suggestedProfiles = {};
  if (v3TeamObj.leadCodexHome) suggestedProfiles['codex:gpt-01'] = { codexHome: expandHome(v3TeamObj.leadCodexHome) };
  if (v3TeamObj.reviewerCodexHome) suggestedProfiles['codex:gpt-02'] = { codexHome: expandHome(v3TeamObj.reviewerCodexHome) };

  return { config: cfg, suggestedProfiles };
}
