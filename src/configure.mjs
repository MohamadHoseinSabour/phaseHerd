import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import { atomicWrite, expandHome, readJson } from './core.mjs';
import {
  createDefaultConfig,
  exportSanitizedConfig,
  loadProfiles,
  loadProjectConfig,
  migrateV3TeamJson,
  profilesPath,
  projectConfigPath,
  saveProfiles,
  saveProjectConfig,
  validateConfig,
} from './config.mjs';
import { getProvider, listPrimaryProviders } from './providers/index.mjs';
import { PREFERRED_FREE_MODEL } from './providers/opencode.mjs';
import { buildPresetRoles, describePreset, recommendAvailablePresets, ROLE_IDS } from './presets.mjs';
import { detectSuggestedChecks } from './detect-checks.mjs';

function detectInstalledMap(env = process.env) {
  const map = {};
  for (const p of listPrimaryProviders()) map[p.id] = p.detectInstallation(env).installed;
  map.opencode = getProvider('opencode').detectInstallation(env).installed;
  return map;
}

function discoverCodexProfiles(profilesObj) {
  const found = [];
  for (const [k, v] of Object.entries(profilesObj.profiles || {})) {
    if (k.startsWith('codex:') && v?.codexHome && fs.existsSync(expandHome(v.codexHome))) {
      found.push(k.slice('codex:'.length));
    }
  }
  const g1 = expandHome('~/.codex-accounts/gpt-01');
  const g2 = expandHome('~/.codex-accounts/gpt-02');
  if (fs.existsSync(g1) && !found.includes('gpt-01')) found.push('gpt-01');
  if (fs.existsSync(g2) && !found.includes('gpt-02')) found.push('gpt-02');
  return found;
}

async function askChoice(rl, title, options, defaultIdx = 0) {
  console.log(`\n${title}`);
  options.forEach((o, idx) => {
    const marker = idx === defaultIdx ? ' (default)' : '';
    console.log(`  ${idx + 1}. ${o.label}${marker}`);
  });
  const ans = (await rl.question(`Select [1-${options.length}] (Enter for ${defaultIdx + 1}): `)).trim();
  if (!ans) return options[defaultIdx].value;
  const num = Number(ans);
  if (Number.isInteger(num) && num >= 1 && num <= options.length) return options[num - 1].value;
  const exact = options.find((o) => o.value === ans);
  return exact ? exact.value : options[defaultIdx].value;
}

export async function runConfigure({
  projectDir = process.cwd(),
  configFile = null,
  preset = null,
  exportPath = null,
  importPath = null,
  importV3Path = null,
  nonInteractive = false,
  env = process.env,
} = {}) {
  // Export sanitized config (no credentials)
  if (exportPath) {
    const cfg = loadProjectConfig(projectDir);
    const sanitized = exportSanitizedConfig(cfg);
    atomicWrite(path.resolve(exportPath), sanitized);
    console.log(`Exported sanitized configuration (no credentials) to ${path.resolve(exportPath)}`);
    return sanitized;
  }

  // Import V3 team.json safely without overwriting existing credentials
  if (importV3Path) {
    const v3 = readJson(path.resolve(importV3Path));
    const { config, suggestedProfiles } = migrateV3TeamJson(v3);
    const validation = validateConfig(config);
    saveProjectConfig(projectDir, config);
    const profiles = loadProfiles();
    for (const [k, v] of Object.entries(suggestedProfiles)) {
      if (!profiles.profiles[k]) profiles.profiles[k] = v;
    }
    saveProfiles(profiles);
    console.log(`Migrated V3 configuration to ${projectConfigPath(projectDir)}`);
    console.log(`Profile references registered in ${profilesPath()} (no raw tokens stored).`);
    for (const w of validation.warnings) console.log(`WARNING: ${w}`);
    return config;
  }

  // Import / non-interactive config file mode
  const fileSrc = importPath || configFile;
  if (fileSrc) {
    const incoming = readJson(path.resolve(fileSrc));
    const validation = validateConfig(incoming);
    saveProjectConfig(projectDir, incoming);
    console.log(`Validated and saved configuration to ${projectConfigPath(projectDir)}`);
    for (const w of validation.warnings) console.log(`WARNING: ${w}`);
    return incoming;
  }

  const installed = detectInstalledMap(env);
  const profiles = loadProfiles();
  const codexProfiles = discoverCodexProfiles(profiles);
  const availablePresets = recommendAvailablePresets({ installedProviders: installed, codexProfiles });

  // Direct preset non-interactive setup
  if (preset || nonInteractive) {
    const chosenPreset = preset || availablePresets[0] || 'codex-opencode';
    const oc = getProvider('opencode');
    const catalog = installed.opencode ? oc.listModels({}, env, { freeOnly: true, timeout: 45000 }) : { models: [] };
    const freeIds = (catalog.models || []).map((m) => m.id);
    const workerModel = freeIds.includes(PREFERRED_FREE_MODEL)
      ? PREFERRED_FREE_MODEL
      : (freeIds[0] || PREFERRED_FREE_MODEL);
    const info = describePreset(chosenPreset);
    const chosenSingle = codexProfiles[0] || 'default';
    const roles = buildPresetRoles(chosenPreset, {
      workerModel,
      codexLeadProfile: codexProfiles.includes('gpt-01') ? 'gpt-01' : 'default',
      codexReviewerProfile: codexProfiles.includes('gpt-02') ? 'gpt-02' : 'default',
      codexSingleProfile: chosenSingle,
    });
    const cfg = createDefaultConfig({
      preset: chosenPreset,
      roles,
      workerModel,
      quotaPolicy: info?.defaultQuotaPolicy || 'conservative',
    });
    let profilesChanged = false;
    if (chosenPreset === 'recommended' || (chosenPreset === 'codex-opencode' && chosenSingle !== 'default')) {
      for (const name of ['gpt-01', 'gpt-02']) {
        const dir = expandHome(`~/.codex-accounts/${name}`);
        if (fs.existsSync(dir) && !profiles.profiles[`codex:${name}`]) {
          profiles.profiles[`codex:${name}`] = { codexHome: dir };
          profilesChanged = true;
        }
      }
    }
    if (profilesChanged) saveProfiles(profiles);
    const validation = validateConfig(cfg, { profiles });
    saveProjectConfig(projectDir, cfg);
    console.log(`Configured preset '${chosenPreset}' at ${projectConfigPath(projectDir)}`);
    console.log(`Worker model: ${workerModel}${freeIds.length && !freeIds.includes(PREFERRED_FREE_MODEL) ? ' (preferred model unavailable; selected explicitly free alternative)' : ''}`);
    for (const w of validation.warnings) console.log(`WARNING: ${w}`);
    return cfg;
  }

  // Interactive wizard
  if (!input.isTTY) {
    throw Error('Interactive configuration requires a TTY. Use --preset <name> or --config <file.json>.');
  }
  const rl = readline.createInterface({ input, output });
  try {
    console.log('\nPhaseHerd Interactive Configuration');
    console.log('===================================');
    const installedPrimaryIds = listPrimaryProviders().filter((p) => installed[p.id]).map((p) => p.id);
    if (!installedPrimaryIds.length) {
      throw Error('No primary provider CLI detected (codex, agy, or claude). Install at least one first and run: phaseherd doctor');
    }
    if (!installed.opencode) {
      throw Error('OpenCode CLI not detected. Install OpenCode first and run: phaseherd doctor');
    }

    const oc = getProvider('opencode');
    console.log('Checking available free OpenCode models...');
    const catalog = oc.listModels({}, env, { freeOnly: true, timeout: 45000 });
    const freeModels = catalog.models || [];
    if (!freeModels.length) {
      console.log('Warning: Could not fetch free OpenCode models right now; using preferred model ID until validated.');
    }

    const presetOptions = (availablePresets.length ? availablePresets : ['custom']).map((id) => {
      const d = describePreset(id);
      return { value: id, label: `${d.name}` };
    });
    const chosenPreset = await askChoice(rl, 'Choose a configuration preset:', presetOptions, 0);

    let workerModel = PREFERRED_FREE_MODEL;
    if (freeModels.length) {
      const hasPref = freeModels.some((m) => m.id === PREFERRED_FREE_MODEL);
      if (!hasPref) {
        console.log(`\nNote: Preferred model '${PREFERRED_FREE_MODEL}' is NOT currently in the free catalog.`);
      }
      const defIdx = Math.max(0, freeModels.findIndex((m) => m.id === PREFERRED_FREE_MODEL));
      workerModel = await askChoice(
        rl,
        'Choose an explicitly free OpenCode model for Workers:',
        freeModels.map((m) => ({
          value: m.id,
          label: `${m.id}${m.variants?.length ? ` (variants: ${m.variants.join(', ')})` : ' (provider-default)'}${m.status === 'beta' ? ' [beta]' : ''}`,
        })),
        defIdx
      );
    }

    let roles;
    let quotaPolicy = describePreset(chosenPreset)?.defaultQuotaPolicy || 'conservative';

    if (chosenPreset !== 'custom') {
      roles = buildPresetRoles(chosenPreset, {
        workerModel,
        codexLeadProfile: codexProfiles.includes('gpt-01') ? 'gpt-01' : 'default',
        codexReviewerProfile: codexProfiles.includes('gpt-02') ? 'gpt-02' : 'default',
        codexSingleProfile: codexProfiles[0] || 'default',
      });
    } else {
      roles = {};
      for (const roleId of ROLE_IDS) {
        if (roleId === 'worker') {
          roles.worker = { provider: 'opencode', profile: 'default', model: workerModel, effort: 'provider-default' };
          continue;
        }
        const providerId = await askChoice(
          rl,
          `Select provider for role '${roleId}':`,
          installedPrimaryIds.map((id) => ({ value: id, label: getProvider(id).displayName })),
          0
        );
        const adapter = getProvider(providerId);
        let profile = 'default';
        if (adapter.capabilities.profileIsolation) {
          const ans = (await rl.question(`  Profile name for ${roleId} (Enter for 'default'): `)).trim();
          profile = ans || 'default';
          if (profile !== 'default' && !profiles.profiles[`${providerId}:${profile}`]) {
            const dirAns = (await rl.question(`  CODEX_HOME path for profile '${profile}' (leave blank for default): `)).trim();
            if (dirAns) {
              profiles.profiles[`${providerId}:${profile}`] = { codexHome: expandHome(dirAns) };
            }
          }
        }
        const effortOpts = [
          { value: 'provider-default', label: 'provider-default' },
          ...adapter.capabilities.supportedEfforts.map((e) => ({ value: e, label: e })),
        ];
        const defEffort = roleId === 'supervisor' ? 'low' : roleId === 'strategist' ? 'medium' : 'high';
        const defIdx = Math.max(0, effortOpts.findIndex((x) => x.value === defEffort));
        const effort = await askChoice(rl, `Select reasoning effort for '${roleId}' (${adapter.displayName}):`, effortOpts, defIdx);
        roles[roleId] = { provider: providerId, profile, model: null, effort };
      }
      const hasNoQuota = ROLE_IDS.filter((r) => r !== 'worker').some((r) => !getProvider(roles[r].provider).capabilities.quotaTelemetry);
      quotaPolicy = await askChoice(
        rl,
        'Choose quota protection policy:',
        [
          { value: 'strict', label: 'Strict (blocks dispatch if percentage quota telemetry is unavailable)' },
          { value: 'conservative', label: 'Conservative (5%/8% where measurable; bounded retries where unsupported)' },
        ],
        hasNoQuota ? 1 : 0
      );
    }

    const reportLanguage = await askChoice(
      rl,
      'Choose final report & dashboard language:',
      [
        { value: 'en', label: 'English (LTR)' },
        { value: 'fa', label: 'Persian / فارسی (RTL)' },
      ],
      0
    );

    const cfg = createDefaultConfig({ preset: chosenPreset, roles, workerModel, quotaPolicy, reportLanguage });
    const suggestions = detectSuggestedChecks(projectDir);
    if (suggestions.length) {
      const pick = await askChoice(
        rl,
        'Detected candidate verification commands (optional — select whether to enable):',
        [
          { value: 'none', label: 'Keep empty for now (configure manually later)' },
          { value: 'all', label: `Enable detected: ${suggestions.map((s) => s.label).join(', ')}` },
        ],
        0
      );
      if (pick === 'all') {
        cfg.verificationCommands = suggestions.map((s) => s.command);
      }
    }
    const validation = validateConfig(cfg, { profiles });
    saveProfiles(profiles);
    saveProjectConfig(projectDir, cfg);
    console.log(`\nSaved configuration to ${projectConfigPath(projectDir)}`);
    console.log(`Profile registry: ${profilesPath()} (no raw tokens stored)`);
    for (const w of validation.warnings) console.log(`WARNING: ${w}`);
    if (Object.values(cfg.roles).some((r) => r.provider === 'antigravity')) {
      console.log('\nAction required for Antigravity: verify "Use AI Credits" is OFF via /config in agy, then set quota.agyCreditsDisabledConfirmed=true in .phaseherd/config.json.');
    }
    return cfg;
  } finally {
    rl.close();
  }
}
