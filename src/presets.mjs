import { PREFERRED_FREE_MODEL } from './providers/opencode.mjs';

export const PRESET_IDS = [
  'recommended',
  'codex-opencode',
  'antigravity-opencode',
  'claude-opencode',
  'custom',
];

export const ROLE_IDS = ['lead', 'strategist', 'supervisor', 'reviewer', 'worker'];

export function distributeCodexProfiles(profileNames = []) {
  const list = [...new Set((profileNames || []).filter((x) => typeof x === 'string' && x.trim()))];
  if (list.length === 0) {
    return { lead: 'default', reviewer: 'default', strategist: 'default', supervisor: 'default' };
  }
  if (list.length === 1) {
    return { lead: list[0], reviewer: list[0], strategist: list[0], supervisor: list[0] };
  }
  if (list.length === 2) {
    // Keep Lead and Reviewer on separate accounts; pair lightweight Supervisor with Lead, Strategist with Reviewer.
    return { lead: list[0], supervisor: list[0], reviewer: list[1], strategist: list[1] };
  }
  return {
    lead: list[0],
    reviewer: list[1],
    strategist: list[2],
    supervisor: list[3] || list[2],
  };
}

export function buildPresetRoles(presetId, { workerModel = PREFERRED_FREE_MODEL, codexLeadProfile = 'gpt-01', codexReviewerProfile = 'gpt-02', codexSingleProfile = 'default', codexProfilesMap = null } = {}) {
  switch (presetId) {
    case 'recommended':
      return {
        lead: { provider: 'codex', profile: codexLeadProfile, model: null, effort: 'high' },
        strategist: { provider: 'antigravity', profile: 'default', model: null, effort: 'medium' },
        supervisor: { provider: 'antigravity', profile: 'default', model: null, effort: 'low' },
        reviewer: { provider: 'codex', profile: codexReviewerProfile, model: null, effort: 'high' },
        worker: { provider: 'opencode', profile: 'default', model: workerModel, effort: 'provider-default' },
      };
    case 'codex-opencode': {
      const m = codexProfilesMap || {
        lead: codexSingleProfile,
        strategist: codexSingleProfile,
        supervisor: codexSingleProfile,
        reviewer: codexSingleProfile,
      };
      return {
        lead: { provider: 'codex', profile: m.lead, model: null, effort: 'high' },
        strategist: { provider: 'codex', profile: m.strategist, model: null, effort: 'medium' },
        supervisor: { provider: 'codex', profile: m.supervisor, model: null, effort: 'low' },
        reviewer: { provider: 'codex', profile: m.reviewer, model: null, effort: 'high' },
        worker: { provider: 'opencode', profile: 'default', model: workerModel, effort: 'provider-default' },
      };
    }
    case 'antigravity-opencode':
      return {
        lead: { provider: 'antigravity', profile: 'default', model: null, effort: 'high' },
        strategist: { provider: 'antigravity', profile: 'default', model: null, effort: 'medium' },
        supervisor: { provider: 'antigravity', profile: 'default', model: null, effort: 'low' },
        reviewer: { provider: 'antigravity', profile: 'default', model: null, effort: 'high' },
        worker: { provider: 'opencode', profile: 'default', model: workerModel, effort: 'provider-default' },
      };
    case 'claude-opencode':
      return {
        lead: { provider: 'claude', profile: 'default', model: null, effort: 'high' },
        strategist: { provider: 'claude', profile: 'default', model: null, effort: 'medium' },
        supervisor: { provider: 'claude', profile: 'default', model: null, effort: 'low' },
        reviewer: { provider: 'claude', profile: 'default', model: null, effort: 'high' },
        worker: { provider: 'opencode', profile: 'default', model: workerModel, effort: 'provider-default' },
      };
    default:
      return null;
  }
}

export function describePreset(id) {
  const map = {
    recommended: {
      id: 'recommended',
      name: 'Recommended Multi-Provider (Codex GPT-01/GPT-02 + Antigravity + OpenCode)',
      description: 'Original author preset: separate Codex profiles for Tech Lead and Reviewer, Antigravity for Strategist and Supervisor, OpenCode free models for Workers.',
      requires: ['codex (2 profiles)', 'antigravity', 'opencode'],
      defaultQuotaPolicy: 'strict',
    },
    'codex-opencode': {
      id: 'codex-opencode',
      name: 'Codex + OpenCode',
      description: 'Single Codex account across primary roles (with isolated sessions per role, including independent reviewer) and OpenCode free models for Workers.',
      requires: ['codex (1 profile)', 'opencode'],
      defaultQuotaPolicy: 'strict',
    },
    'antigravity-opencode': {
      id: 'antigravity-opencode',
      name: 'Antigravity + OpenCode',
      description: 'Single Antigravity account across primary roles (isolated sessions) and OpenCode free models for Workers.',
      requires: ['antigravity', 'opencode'],
      defaultQuotaPolicy: 'strict',
    },
    'claude-opencode': {
      id: 'claude-opencode',
      name: 'Claude Code + OpenCode',
      description: 'Claude Code across primary roles (isolated sessions) and OpenCode free models for Workers. Uses conservative quota policy because Claude Code CLI has no percentage quota telemetry.',
      requires: ['claude', 'opencode'],
      defaultQuotaPolicy: 'conservative',
    },
    custom: {
      id: 'custom',
      name: 'Custom Configuration',
      description: 'Choose any installed provider, profile, model, and supported reasoning effort per role.',
      requires: ['at least 1 primary provider', 'opencode'],
      defaultQuotaPolicy: 'conservative',
    },
  };
  return map[id] || null;
}

export function recommendAvailablePresets({ installedProviders = {}, codexProfiles = [] } = {}) {
  const hasCodex = Boolean(installedProviders.codex);
  const hasAgy = Boolean(installedProviders.antigravity);
  const hasClaude = Boolean(installedProviders.claude);
  const hasOpencode = Boolean(installedProviders.opencode);
  const available = [];
  if (hasCodex && hasAgy && hasOpencode && codexProfiles.length >= 2) available.push('recommended');
  if (hasCodex && hasOpencode) available.push('codex-opencode');
  if (hasAgy && hasOpencode) available.push('antigravity-opencode');
  if (hasClaude && hasOpencode) available.push('claude-opencode');
  if ((hasCodex || hasAgy || hasClaude) && hasOpencode) available.push('custom');
  return available;
}
