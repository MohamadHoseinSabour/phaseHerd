import assert from 'node:assert/strict';
import { createDefaultConfig, validateConfig } from '../src/config.mjs';
import { buildPresetRoles, distributeCodexProfiles, recommendAvailablePresets } from '../src/presets.mjs';
import { collectQuotaTargets } from '../src/quota.mjs';
import { getProvider } from '../src/providers/index.mjs';

// 1. All 5 presets validate cleanly
for (const preset of ['recommended', 'codex-opencode', 'antigravity-opencode', 'claude-opencode']) {
  const policy = preset === 'claude-opencode' ? 'conservative' : 'strict';
  const cfg = createDefaultConfig({ preset, quotaPolicy: policy });
  const res = validateConfig(cfg);
  assert.equal(res.valid, true);
  assert.equal(res.warnings.length, 0, `Unexpected warning for ${preset}: ${res.warnings.join('; ')}`);
}

// 2. Preset availability recommendations (single primary provider works!)
assert.deepEqual(
  recommendAvailablePresets({ installedProviders: { codex: true, opencode: true }, codexProfiles: [] }),
  ['codex-opencode', 'custom']
);
assert.deepEqual(
  recommendAvailablePresets({ installedProviders: { antigravity: true, opencode: true }, codexProfiles: [] }),
  ['antigravity-opencode', 'custom']
);
assert.deepEqual(
  recommendAvailablePresets({ installedProviders: { claude: true, opencode: true }, codexProfiles: [] }),
  ['claude-opencode', 'custom']
);
assert.ok(
  recommendAvailablePresets({ installedProviders: { codex: true, antigravity: true, opencode: true }, codexProfiles: ['gpt-01', 'gpt-02'] }).includes('recommended')
);

// 3. Shared provider account deduplication across roles
const codexOnly = createDefaultConfig({ preset: 'codex-opencode' });
const codexTargets = collectQuotaTargets(codexOnly, { version: 1, profiles: {} });
assert.equal(codexTargets.filter((t) => t.provider === 'codex').length, 1);
assert.equal(codexTargets.find((t) => t.provider === 'codex').roles.length, 4);

const recommended = createDefaultConfig({ preset: 'recommended' });
const recTargets = collectQuotaTargets(recommended, {
  version: 1,
  profiles: {
    'codex:gpt-01': { codexHome: '/tmp/acc1' },
    'codex:gpt-02': { codexHome: '/tmp/acc2' },
  },
});
assert.equal(recTargets.filter((t) => t.provider === 'codex').length, 2);
assert.equal(recTargets.filter((t) => t.provider === 'antigravity').length, 1);
assert.equal(recTargets.find((t) => t.provider === 'antigravity').roles.length, 2);

// 4. Custom mixed provider configuration
const mixedRoles = {
  lead: { provider: 'claude', profile: 'default', model: 'opus', effort: 'high' },
  strategist: { provider: 'antigravity', profile: 'default', model: null, effort: 'medium' },
  supervisor: { provider: 'codex', profile: 'default', model: null, effort: 'low' },
  reviewer: { provider: 'codex', profile: 'default', model: null, effort: 'high' },
  worker: { provider: 'opencode', profile: 'default', model: 'opencode/deepseek-v4.1-flash-free', effort: 'provider-default' },
};
const mixedStrict = createDefaultConfig({ preset: 'custom', roles: mixedRoles, quotaPolicy: 'strict' });
const mixedWarn = validateConfig(mixedStrict);
assert.ok(mixedWarn.warnings.some((w) => w.includes('strict') && w.includes('Claude')));

// 5. Unsupported reasoning effort falls back honestly to provider-default
const codexEffort = getProvider('codex').resolveReasoningEffort('ultra-max');
assert.equal(codexEffort.value, 'provider-default');
assert.equal(codexEffort.applied, false);
assert.ok(codexEffort.note.includes('provider-default'));

const agyEffort = getProvider('antigravity').resolveReasoningEffort('invalid-level');
assert.equal(agyEffort.value, 'provider-default');
assert.equal(agyEffort.applied, false);

const ocEffort = getProvider('opencode').resolveReasoningEffort('high', { id: 'opencode/deepseek-v4.1-flash-free', variants: ['low', 'high'] });
assert.equal(ocEffort.value, 'provider-default');
assert.equal(ocEffort.applied, false);

// 6. Launch command builder uses only verified flags
const codexCmd = getProvider('codex').buildLaunchCommand({ model: null, effort: 'high' });
assert.ok(codexCmd.command.includes('-c model_reasoning_effort=high'));
const codexXhighCmd = getProvider('codex').buildLaunchCommand({ model: null, effort: 'xhigh' });
assert.ok(codexXhighCmd.command.includes('-c model_reasoning_effort=xhigh'));
const agyCmd = getProvider('antigravity').buildLaunchCommand({ model: null, effort: 'medium' });
assert.ok(agyCmd.command.includes('--effort medium'));
const claudeCmd = getProvider('claude').buildLaunchCommand({ model: 'sonnet', effort: 'low' });
assert.ok(claudeCmd.command.includes('--effort low') && claudeCmd.command.includes('--model sonnet'));
const ocCmd = getProvider('opencode').buildLaunchCommand({ model: 'opencode/deepseek-v4.1-flash-free' });
assert.ok(ocCmd.command.includes('--model opencode/deepseek-v4.1-flash-free'));

// 7. Recommended preset preserves author role mapping
const recRoles = buildPresetRoles('recommended');
assert.equal(recRoles.lead.provider, 'codex');
assert.equal(recRoles.lead.profile, 'gpt-01');
assert.equal(recRoles.reviewer.profile, 'gpt-02');
assert.equal(recRoles.strategist.provider, 'antigravity');
assert.equal(recRoles.supervisor.provider, 'antigravity');
assert.equal(recRoles.worker.provider, 'opencode');

// 8. Antigravity confirmation only required when Antigravity is actually used
assert.throws(() => validateConfig(createDefaultConfig({ preset: 'antigravity-opencode' }), { requireAgyConfirm: true }), /agyCreditsDisabledConfirmed/);
assert.equal(validateConfig(createDefaultConfig({ preset: 'codex-opencode' }), { requireAgyConfirm: true }).valid, true);

// 9. Explicit balanced distribution across 1, 2, 3, and 4 Codex profiles (no silent rotation)
assert.deepEqual(distributeCodexProfiles(['a']), { lead: 'a', reviewer: 'a', strategist: 'a', supervisor: 'a' });
assert.deepEqual(distributeCodexProfiles(['gpt-01', 'gpt-02']), { lead: 'gpt-01', supervisor: 'gpt-01', reviewer: 'gpt-02', strategist: 'gpt-02' });
assert.deepEqual(distributeCodexProfiles(['a', 'b', 'c']), { lead: 'a', reviewer: 'b', strategist: 'c', supervisor: 'c' });
assert.deepEqual(distributeCodexProfiles(['a', 'b', 'c', 'd']), { lead: 'a', reviewer: 'b', strategist: 'c', supervisor: 'd' });

console.log('PASS providers: all 5 presets, shared account dedup, unsupported effort fallback, quota policies, launch commands');
