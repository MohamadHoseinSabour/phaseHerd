import { codexAdapter } from './codex.mjs';
import { antigravityAdapter } from './antigravity.mjs';
import { claudeAdapter } from './claude.mjs';
import { opencodeAdapter } from './opencode.mjs';

const BUILTIN = [codexAdapter, antigravityAdapter, claudeAdapter, opencodeAdapter];
const registry = new Map(BUILTIN.map((a) => [a.id, a]));

export function registerProvider(adapter) {
  if (!adapter || typeof adapter.id !== 'string' || !adapter.id.trim()) {
    throw Error('Provider adapter must expose a non-empty string id');
  }
  const required = ['detectInstallation', 'detectVersion', 'checkAuth', 'resolveReasoningEffort', 'buildLaunchCommand', 'readQuota', 'accountKey'];
  for (const fn of required) {
    if (typeof adapter[fn] !== 'function') {
      throw Error(`Provider adapter '${adapter.id}' missing required method '${fn}'`);
    }
  }
  registry.set(adapter.id, adapter);
}

export function getProvider(id) {
  return registry.get(id) || null;
}

export function listProviders() {
  return [...registry.values()];
}

export function listPrimaryProviders() {
  return [...registry.values()].filter((p) => p.isPrimary);
}

export function providerDisplayName(id) {
  return getProvider(id)?.displayName || id;
}

export function providerCapabilitiesSummary() {
  return listProviders().map((p) => ({
    id: p.id,
    displayName: p.displayName,
    isPrimary: p.isPrimary,
    herdrIntegrationKey: p.herdrIntegrationKey,
    capabilities: p.capabilities,
  }));
}
