import fs from 'node:fs';
import path from 'node:path';
import { stdin as input } from 'node:process';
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
import { buildPresetRoles, describePreset, distributeCodexProfiles, recommendAvailablePresets, ROLE_IDS } from './presets.mjs';
import { detectSuggestedChecks } from './detect-checks.mjs';
import { formatRoleTable, promptText, selectMenu } from './ui.mjs';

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
  const accountsRoot = expandHome('~/.codex-accounts');
  if (fs.existsSync(accountsRoot)) {
    try {
      const entries = fs.readdirSync(accountsRoot, { withFileTypes: true })
        .filter((e) => e.isDirectory())
        .map((e) => e.name)
        .sort();
      for (const name of entries) {
        if (!found.includes(name)) found.push(name);
      }
    } catch {}
  }
  return found.sort();
}

function registerDiscoveredCodexProfiles(profiles, names) {
  let changed = false;
  for (const name of names) {
    if (!name || name === 'default') continue;
    const key = `codex:${name}`;
    const dir = expandHome(`~/.codex-accounts/${name}`);
    if (fs.existsSync(dir) && !profiles.profiles[key]) {
      profiles.profiles[key] = { codexHome: dir };
      changed = true;
    }
  }
  return changed;
}

async function pickModelForProvider(adapter, currentModel, env = process.env) {
  const opts = [{ value: '__default__', label: 'provider-default (use CLI configured default)' }];
  if (adapter.capabilities.modelsList) {
    console.log(`Fetching available models for ${adapter.displayName}...`);
    const list = adapter.listModels({}, env, { timeout: 30000 });
    for (const m of list.models || []) {
      opts.push({
        value: m.id,
        label: `${m.id}${m.label && m.label !== m.id ? `  — ${m.label}` : ''}`,
      });
    }
  }
  opts.push({ value: '__custom__', label: 'Enter custom model ID manually...' });
  const defIdx = Math.max(0, opts.findIndex((o) => o.value === (currentModel || '__default__')));
  const picked = await selectMenu(`Select model for ${adapter.displayName}:`, opts, defIdx);
  if (picked === '__default__') return null;
  if (picked === '__custom__') {
    const custom = await promptText('Custom model ID (blank for provider-default)', currentModel || '');
    return custom || null;
  }
  return picked;
}

async function editPrimaryRole(roleId, current, installedPrimaryIds, profiles, env) {
  const providerId = await selectMenu(
    `Provider for '${roleId}':`,
    installedPrimaryIds.map((id) => ({ value: id, label: getProvider(id).displayName })),
    Math.max(0, installedPrimaryIds.indexOf(current?.provider))
  );
  const adapter = getProvider(providerId);

  let profile = current?.provider === providerId ? (current?.profile || 'default') : 'default';
  if (adapter.capabilities.profileIsolation) {
    const known = discoverCodexProfiles(profiles);
    if (known.length) {
      const pOpts = [
        { value: 'default', label: 'default (system CODEX_HOME)' },
        ...known.map((name) => ({ value: name, label: name })),
        { value: '__custom__', label: 'Enter custom profile name...' },
      ];
      const picked = await selectMenu(
        `Profile for '${roleId}' (${adapter.displayName}):`,
        pOpts,
        Math.max(0, pOpts.findIndex((o) => o.value === profile))
      );
      profile = picked === '__custom__'
        ? await promptText(`Custom profile name for '${roleId}'`, profile)
        : picked;
    } else {
      profile = await promptText(`Profile name for '${roleId}' (${adapter.displayName})`, profile);
    }
    if (profile !== 'default' && !profiles.profiles[`${providerId}:${profile}`]) {
      const candidateDir = expandHome(`~/.codex-accounts/${profile}`);
      if (fs.existsSync(candidateDir)) {
        profiles.profiles[`${providerId}:${profile}`] = { codexHome: candidateDir };
      } else {
        const dirAns = await promptText(`CODEX_HOME path for profile '${profile}' (leave blank for default)`, '');
        if (dirAns) profiles.profiles[`${providerId}:${profile}`] = { codexHome: expandHome(dirAns) };
      }
    }
  }

  const model = await pickModelForProvider(adapter, current?.provider === providerId ? current?.model : null, env);

  const effortOpts = [
    { value: 'provider-default', label: 'provider-default' },
    ...adapter.capabilities.supportedEfforts.map((e) => ({ value: e, label: e })),
  ];
  const curEff = current?.provider === providerId ? (current?.effort || 'provider-default') : 'provider-default';
  const effort = await selectMenu(
    `Reasoning effort for '${roleId}' (${adapter.displayName}):`,
    effortOpts,
    Math.max(0, effortOpts.findIndex((o) => o.value === curEff))
  );

  return { provider: providerId, profile, model, effort };
}

async function editWorkerProfile(existing, freeModels) {
  const id = existing?.id || (await promptText('Worker profile ID (e.g. fast, standard, deep)', 'standard'));
  let model = existing?.model || PREFERRED_FREE_MODEL;
  let modelInfo = null;
  if (freeModels.length) {
    const opts = freeModels.map((m) => ({
      value: m.id,
      label: `${m.id}${m.variants?.length ? `  (variants: ${m.variants.join(', ')})` : '  (provider-default)'}${m.status === 'beta' ? ' [beta]' : ''}`,
    }));
    model = await selectMenu(
      `Free OpenCode model for worker profile '${id}':`,
      opts,
      Math.max(0, opts.findIndex((o) => o.value === model))
    );
    modelInfo = freeModels.find((m) => m.id === model) || null;
  } else {
    model = await promptText(`Explicit free OpenCode model ID for '${id}'`, model);
  }

  const mode = await selectMenu(
    `Execution mode for worker profile '${id}':`,
    [
      { value: 'headless', label: 'headless (opencode run — unlocks real --variant effort, more resilient)' },
      { value: 'tui', label: 'tui (interactive Herdr pane — visible terminal, uses provider-default variant)' },
    ],
    existing?.mode === 'tui' ? 1 : 0
  );

  let variant = null;
  if (mode === 'headless') {
    const variants = modelInfo?.variants?.length ? modelInfo.variants : ['low', 'medium', 'high', 'max'];
    const vOpts = [
      { value: '__default__', label: 'provider-default' },
      ...variants.map((v) => ({ value: v, label: v })),
    ];
    const picked = await selectMenu(
      `Reasoning variant for '${id}' (${model}):`,
      vOpts,
      Math.max(0, vOpts.findIndex((o) => o.value === (existing?.variant || '__default__')))
    );
    variant = picked === '__default__' ? null : picked;
  }

  return {
    id,
    provider: 'opencode',
    model,
    effort: variant || 'provider-default',
    variant,
    mode,
  };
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
  if (exportPath) {
    const cfg = loadProjectConfig(projectDir);
    const sanitized = exportSanitizedConfig(cfg);
    atomicWrite(path.resolve(exportPath), sanitized);
    console.log(`Exported sanitized configuration (no credentials) to ${path.resolve(exportPath)}`);
    return sanitized;
  }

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
    console.log('\n' + formatRoleTable(config));
    for (const w of validation.warnings) console.log(`WARNING: ${w}`);
    return config;
  }

  const fileSrc = importPath || configFile;
  if (fileSrc) {
    const incoming = readJson(path.resolve(fileSrc));
    const validation = validateConfig(incoming);
    saveProjectConfig(projectDir, incoming);
    console.log(`Validated and saved configuration to ${projectConfigPath(projectDir)}`);
    console.log('\n' + formatRoleTable(incoming));
    for (const w of validation.warnings) console.log(`WARNING: ${w}`);
    return incoming;
  }

  const installed = detectInstalledMap(env);
  const profiles = loadProfiles();
  const codexProfiles = discoverCodexProfiles(profiles);
  const availablePresets = recommendAvailablePresets({ installedProviders: installed, codexProfiles });

  // Non-interactive preset mode
  if (preset || nonInteractive) {
    const chosenPreset = preset || availablePresets[0] || 'codex-opencode';
    const oc = getProvider('opencode');
    const catalog = installed.opencode ? oc.listModels({}, env, { freeOnly: true, timeout: 45000 }) : { models: [] };
    const freeIds = (catalog.models || []).map((m) => m.id);
    const workerModel = freeIds.includes(PREFERRED_FREE_MODEL) ? PREFERRED_FREE_MODEL : (freeIds[0] || PREFERRED_FREE_MODEL);
    const info = describePreset(chosenPreset);
    const chosenSingle = codexProfiles[0] || 'default';
    const codexProfilesMap = chosenPreset === 'codex-opencode' && codexProfiles.length > 1
      ? distributeCodexProfiles(codexProfiles)
      : null;
    const roles = buildPresetRoles(chosenPreset, {
      workerModel,
      codexLeadProfile: codexProfiles[0] || 'gpt-01',
      codexReviewerProfile: codexProfiles[1] || codexProfiles[0] || 'gpt-02',
      codexSingleProfile: chosenSingle,
      codexProfilesMap,
    });
    const cfg = createDefaultConfig({
      preset: chosenPreset,
      roles,
      workerModel,
      quotaPolicy: info?.defaultQuotaPolicy || 'conservative',
    });
    if (registerDiscoveredCodexProfiles(profiles, codexProfiles)) {
      saveProfiles(profiles);
    }
    const validation = validateConfig(cfg, { profiles });
    saveProjectConfig(projectDir, cfg);
    console.log(`Configured preset '${chosenPreset}' at ${projectConfigPath(projectDir)}`);
    console.log('\n' + formatRoleTable(cfg));
    for (const w of validation.warnings) console.log(`WARNING: ${w}`);
    return cfg;
  }

  // Interactive visual terminal configurator
  if (!input.isTTY) {
    throw Error('Interactive configuration requires a TTY. Use --preset <name> or --config <file.json>.');
  }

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
  console.log('Loading available free OpenCode models...');
  const catalog = oc.listModels({}, env, { freeOnly: true, timeout: 45000 });
  const freeModels = catalog.models || [];
  if (!freeModels.length) {
    console.log('Warning: Could not fetch free OpenCode models right now.');
  }

  const existingCfg = fs.existsSync(projectConfigPath(projectDir)) ? loadProjectConfig(projectDir) : null;
  const presetOptions = (availablePresets.length ? availablePresets : ['custom']).map((id) => ({
    value: id,
    label: describePreset(id).name,
  }));
  if (existingCfg) {
    presetOptions.unshift({ value: '__keep__', label: `Keep current config (preset: ${existingCfg.preset}) and customize` });
  }
  const chosenPreset = await selectMenu('Choose a starting preset:', presetOptions, 0);

  let cfg;
  if (chosenPreset === '__keep__' && existingCfg) {
    cfg = JSON.parse(JSON.stringify(existingCfg));
  } else {
    const defaultWorkerModel = freeModels.some((m) => m.id === PREFERRED_FREE_MODEL)
      ? PREFERRED_FREE_MODEL
      : (freeModels[0]?.id || PREFERRED_FREE_MODEL);
    const basePreset = chosenPreset === 'custom' ? (availablePresets[0] || 'codex-opencode') : chosenPreset;
    const chosenSingle = codexProfiles[0] || 'default';
    let codexProfilesMap = null;
    if (basePreset === 'codex-opencode' && codexProfiles.length > 1) {
      const dist = distributeCodexProfiles(codexProfiles);
      const modePick = await selectMenu(
        `Detected ${codexProfiles.length} Codex profiles (${codexProfiles.join(', ')}). How should roles be assigned?`,
        [
          {
            value: 'balanced',
            label: `Distribute explicitly across accounts (lead:${dist.lead}, supervisor:${dist.supervisor}, reviewer:${dist.reviewer}, strategist:${dist.strategist})`,
          },
          {
            value: 'single',
            label: `Keep all 4 roles on single profile '${chosenSingle}'`,
          },
        ],
        0
      );
      if (modePick === 'balanced') codexProfilesMap = dist;
    }
    const roles = buildPresetRoles(basePreset, {
      workerModel: defaultWorkerModel,
      codexLeadProfile: codexProfiles[0] || 'gpt-01',
      codexReviewerProfile: codexProfiles[1] || codexProfiles[0] || 'gpt-02',
      codexSingleProfile: chosenSingle,
      codexProfilesMap,
    });
    cfg = createDefaultConfig({
      preset: chosenPreset,
      roles,
      workerModel: defaultWorkerModel,
      quotaPolicy: describePreset(basePreset)?.defaultQuotaPolicy || 'conservative',
    });
    registerDiscoveredCodexProfiles(profiles, codexProfiles);
  }

  // Visual role-by-role customization loop (works for BOTH presets and custom!)
  let editing = chosenPreset === 'custom';
  if (!editing) {
    console.log('\nCurrent role assignments:\n');
    console.log(formatRoleTable(cfg));
    const customize = await selectMenu(
      'Would you like to customize any role, model, reasoning effort, or worker mode?',
      [
        { value: 'no', label: 'Keep these settings and continue' },
        { value: 'yes', label: 'Customize roles / models / reasoning efforts visually' },
      ],
      0
    );
    editing = customize === 'yes';
  }

  while (editing) {
    console.log('\nCurrent role assignments:\n');
    console.log(formatRoleTable(cfg));
    const menuItems = [
      ...ROLE_IDS.filter((r) => r !== 'worker').map((r) => ({
        value: `role:${r}`,
        label: `Edit ${r}  (${cfg.roles[r].provider} / ${cfg.roles[r].model || 'provider-default'} / ${cfg.roles[r].effort})`,
      })),
      ...cfg.workerProfiles.map((wp, idx) => ({
        value: `wp:${idx}`,
        label: `Edit worker:${wp.id}  (${wp.model} / ${wp.variant || 'provider-default'} / ${wp.mode || 'tui'})`,
      })),
      ...(cfg.workerProfiles.length < cfg.maxWorkers
        ? [{ value: 'wp:add', label: '+ Add another OpenCode free worker profile (e.g. fast/deep)' }]
        : []),
      { value: 'done', label: 'Done editing — continue' },
    ];
    const action = await selectMenu('Select an item to edit:', menuItems, menuItems.length - 1);
    if (action === 'done') break;
    if (action.startsWith('role:')) {
      const roleId = action.slice(5);
      cfg.roles[roleId] = await editPrimaryRole(roleId, cfg.roles[roleId], installedPrimaryIds, profiles, env);
      cfg.preset = 'custom';
    } else if (action === 'wp:add') {
      const newWp = await editWorkerProfile(null, freeModels);
      if (!cfg.workerProfiles.some((x) => x.id === newWp.id)) {
        cfg.workerProfiles.push(newWp);
      } else {
        console.log(`Worker profile '${newWp.id}' already exists; choose a different ID.`);
      }
    } else if (action.startsWith('wp:')) {
      const idx = Number(action.slice(3));
      cfg.workerProfiles[idx] = await editWorkerProfile(cfg.workerProfiles[idx], freeModels);
      if (idx === 0) {
        cfg.roles.worker = {
          provider: 'opencode',
          profile: 'default',
          model: cfg.workerProfiles[0].model,
          effort: cfg.workerProfiles[0].variant || 'provider-default',
        };
      }
    }
  }

  const hasNoQuota = ROLE_IDS.filter((r) => r !== 'worker').some((r) => !getProvider(cfg.roles[r].provider).capabilities.quotaTelemetry);
  cfg.quota.policy = await selectMenu(
    'Choose quota protection policy:',
    [
      { value: 'strict', label: 'strict (blocks dispatch if percentage quota telemetry is unavailable)' },
      { value: 'conservative', label: 'conservative (5%/8% where measurable; bounded retries where unsupported)' },
    ],
    hasNoQuota || cfg.quota.policy === 'conservative' ? 1 : 0
  );

  cfg.reportLanguage = await selectMenu(
    'Choose dashboard & final report language:',
    [
      { value: 'fa', label: 'Persian / فارسی (RTL)' },
      { value: 'en', label: 'English (LTR)' },
    ],
    cfg.reportLanguage === 'en' ? 1 : 0
  );

  const suggestions = detectSuggestedChecks(projectDir);
  if (suggestions.length && (!cfg.verificationCommands || cfg.verificationCommands.length === 0)) {
    const pick = await selectMenu(
      'Detected candidate verification commands (optional):',
      [
        { value: 'none', label: 'Keep empty for now (configure manually later)' },
        { value: 'all', label: `Enable detected: ${suggestions.map((s) => s.label).join(', ')}` },
      ],
      0
    );
    if (pick === 'all') cfg.verificationCommands = suggestions.map((s) => s.command);
  }

  const validation = validateConfig(cfg, { profiles });
  saveProfiles(profiles);
  saveProjectConfig(projectDir, cfg);
  console.log(`\nSaved configuration to ${projectConfigPath(projectDir)}`);
  console.log('\n' + formatRoleTable(cfg));
  console.log(`\nProfile registry: ${profilesPath()} (no raw tokens stored)`);
  for (const w of validation.warnings) console.log(`WARNING: ${w}`);
  if (Object.values(cfg.roles).some((r) => r.provider === 'antigravity')) {
    console.log('\nAction required for Antigravity: verify "Use AI Credits" is OFF via /config in agy, then set quota.agyCreditsDisabledConfirmed=true in .phaseherd/config.json.');
  }
  return cfg;
}
