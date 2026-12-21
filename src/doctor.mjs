import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { expandHome, gitSoft, head, normalizePathCmp, resolveBin, runSoft, win } from './core.mjs';
import { checkHerdrBidiSupport, detectHerdr, integrationStatus } from './herdr.mjs';
import { listProviders, listPrimaryProviders, getProvider } from './providers/index.mjs';
import { PREFERRED_FREE_MODEL } from './providers/opencode.mjs';
import { loadProfiles, loadProjectConfig, projectConfigPath, resolveRoleProfile, validateConfig } from './config.mjs';
import { detectLegacyRuns, globalStateRoot, listActiveControllers } from './store.mjs';
import { detectOptionalCodeMemoryTools } from './memory.mjs';
import { detectSuggestedChecks } from './detect-checks.mjs';
import { formatRoleTable } from './ui.mjs';

export const STATUS = {
  READY: 'Ready',
  MISSING_REQUIRED: 'Missing required dependency',
  MISSING_OPTIONAL: 'Missing optional dependency',
  OUTDATED: 'Outdated',
  AUTH_REQUIRED: 'Authentication required',
  UNSUPPORTED: 'Unsupported capability',
  CONFIG_REQUIRED: 'Configuration required',
};

function checkItem(name, status, detail, remediation = null, meta = {}) {
  return { name, status, detail, remediation, ...meta };
}

export async function runDoctor({ projectDir = process.cwd(), env = process.env, skipNetwork = false } = {}) {
  const checks = [];
  const profiles = loadProfiles();

  // 1. OS
  const supportedOs = win || process.platform === 'linux' || process.platform === 'darwin';
  const osNote = win
    ? 'Windows (primary supported platform)'
    : `${process.platform} (${os.release()})`;
  checks.push(checkItem(
    'Operating system',
    supportedOs ? STATUS.READY : STATUS.UNSUPPORTED,
    osNote,
    supportedOs ? null : 'PhaseHerd primarily supports Windows PowerShell, with POSIX support on Linux/macOS.'
  ));

  // 2. Node.js runtime
  const nodeMajor = Number(process.versions.node.split('.')[0]);
  checks.push(checkItem(
    'Node.js runtime',
    nodeMajor >= 24 ? STATUS.READY : STATUS.OUTDATED,
    `v${process.versions.node} (required: >=24.0.0 for built-in node:sqlite)`,
    nodeMajor >= 24 ? null : 'Install Node.js 24 LTS or newer from https://nodejs.org/'
  ));

  // 3. Git installation & repo baseline
  const gitBin = resolveBin(win ? 'git.exe' : 'git', env);
  let gitRepoOk = false;
  if (!gitBin) {
    checks.push(checkItem('Git', STATUS.MISSING_REQUIRED, 'git not found on PATH', 'Install Git from https://git-scm.com/'));
  } else {
    const gv = runSoft(gitBin, ['--version'], { env, timeout: 5000 });
    checks.push(checkItem('Git', gv.ok ? STATUS.READY : STATUS.MISSING_REQUIRED, gv.stdout || 'unknown', gv.ok ? null : 'Reinstall Git.'));

    const top = gitSoft(projectDir, 'rev-parse', '--show-toplevel');
    if (!top.ok) {
      checks.push(checkItem('Git repository', STATUS.CONFIG_REQUIRED, `${projectDir} is not inside a Git repository`, 'Run git init and create an initial commit before starting PhaseHerd.'));
    } else if (normalizePathCmp(top.stdout) !== normalizePathCmp(projectDir)) {
      checks.push(checkItem('Git repository', STATUS.CONFIG_REQUIRED, `Current directory is inside repo ${top.stdout}, not repository root`, `Run PhaseHerd from repository root: ${top.stdout}`));
    } else {
      gitRepoOk = true;
      let baseline = null;
      try { baseline = head(projectDir); } catch {}
      checks.push(checkItem(
        'Git baseline commit',
        baseline ? STATUS.READY : STATUS.CONFIG_REQUIRED,
        baseline ? `HEAD ${baseline.slice(0, 12)}` : 'No commits yet on current branch',
        baseline ? null : 'Create an initial baseline commit before running PhaseHerd.'
      ));
    }
  }

  // 4. State directory permissions
  try {
    const sRoot = globalStateRoot();
    fs.mkdirSync(sRoot, { recursive: true });
    fs.accessSync(sRoot, fs.constants.R_OK | fs.constants.W_OK);
    checks.push(checkItem('Local state permissions', STATUS.READY, `Writable: ${sRoot}`));
  } catch (e) {
    checks.push(checkItem('Local state permissions', STATUS.MISSING_REQUIRED, `State directory not writable: ${e.message}`, 'Ensure current user has write access to PHASEHERD_HOME / LOCALAPPDATA.'));
  }

  // 5. Active controllers & legacy runs
  const active = listActiveControllers().filter((c) => c.alive);
  checks.push(checkItem(
    'Active controllers',
    active.length === 0 ? STATUS.READY : STATUS.CONFIG_REQUIRED,
    active.length === 0
      ? 'None running'
      : active.map((c) => `${c.scope || 'global'} lock PID ${c.pid}${c.accountKey ? ` (${c.accountKey})` : ''}`).join('; '),
    active.length === 0 ? null : 'Concurrent runs are allowed only when projects do not share quota accounts.'
  ));
  if (gitRepoOk) {
    const legacy = detectLegacyRuns(projectDir);
    if (legacy.length) {
      checks.push(checkItem(
        'Legacy Herdr-Team runs',
        STATUS.CONFIG_REQUIRED,
        legacy.map((l) => `V${l.version}: ${l.pointer}`).join('; '),
        'Archive legacy run pointers after finishing/stopping them before starting PhaseHerd.'
      ));
    }
  }

  // 6. Herdr connectivity
  const herdrInfo = detectHerdr(env);
  if (!herdrInfo.installed) {
    checks.push(checkItem('Herdr', STATUS.MISSING_REQUIRED, herdrInfo.error, 'Install Herdr from https://herdr.dev and start it before running workflows.'));
  } else {
    checks.push(checkItem('Herdr CLI', STATUS.READY, `v${herdrInfo.version || 'unknown'} (${herdrInfo.bin})`));
    checks.push(checkItem(
      'Herdr server connectivity',
      herdrInfo.connected ? STATUS.READY : STATUS.CONFIG_REQUIRED,
      herdrInfo.connected ? 'Connected to running Herdr server' : `Not reachable: ${herdrInfo.error}`,
      herdrInfo.connected ? null : 'Run `phaseherd start` (auto-launches Herdr with UTF-8) or start `herdr` manually.'
    ));
    const bidi = checkHerdrBidiSupport(env);
    checks.push(checkItem(
      'Herdr Persian/RTL BiDi transform',
      bidi.supported ? STATUS.READY : STATUS.UNSUPPORTED,
      bidi.reason,
      bidi.supported ? 'Optional: add ui.pane_transforms = ["bidi"] to your Herdr config.toml.' : 'Use reportLanguage="fa" in phaseherd dashboard / final-report.html for shaped Persian RTL.'
    ));
  }

  // 7. OpenCode + free model catalog
  const oc = getProvider('opencode');
  const ocInst = oc.detectInstallation(env);
  let freeModels = [];
  if (!ocInst.installed) {
    checks.push(checkItem('OpenCode', STATUS.MISSING_REQUIRED, 'opencode executable not found on PATH', 'Install OpenCode (https://opencode.ai) so free-model workers can run.'));
  } else {
    const ocVer = oc.detectVersion(env);
    checks.push(checkItem('OpenCode CLI', STATUS.READY, `v${ocVer.version || 'unknown'} (${ocInst.bin})`));
    if (herdrInfo.installed) {
      const integ = integrationStatus(oc.herdrIntegrationKey, env);
      checks.push(checkItem(
        'Herdr integration: opencode',
        integ.current ? STATUS.READY : (integ.installed ? STATUS.OUTDATED : STATUS.MISSING_REQUIRED),
        integ.detail,
        integ.remediation
      ));
    }
    if (!skipNetwork) {
      const catalog = oc.listModels({}, env, { freeOnly: true, timeout: 45000 });
      freeModels = catalog.models || [];
      if (catalog.error) {
        checks.push(checkItem('OpenCode free models', STATUS.CONFIG_REQUIRED, `Unable to query catalog: ${catalog.error}`, 'Check network access and run: opencode models opencode --verbose'));
      } else if (!freeModels.length) {
        checks.push(checkItem('OpenCode free models', STATUS.MISSING_REQUIRED, 'No free OpenCode models found in catalog', 'Verify OpenCode catalog with: opencode models opencode --verbose'));
      } else {
        const hasPreferred = freeModels.some((m) => m.id === PREFERRED_FREE_MODEL);
        checks.push(checkItem(
          'OpenCode free models',
          STATUS.READY,
          `${freeModels.length} free model(s) available${hasPreferred ? ` (includes preferred ${PREFERRED_FREE_MODEL})` : ` (preferred ${PREFERRED_FREE_MODEL} NOT currently available)`}`,
          hasPreferred ? null : `Select another free model from: ${freeModels.slice(0, 5).map((m) => m.id).join(', ')}`,
          { freeModels: freeModels.map((m) => ({ id: m.id, variants: m.variants, status: m.status })) }
        ));
      }
    }
  }

  // 8. Primary providers (at least ONE required)
  const installedPrimary = [];
  const authenticatedPrimary = [];
  for (const adapter of listPrimaryProviders()) {
    const inst = adapter.detectInstallation(env);
    if (!inst.installed) {
      checks.push(checkItem(adapter.displayName, STATUS.MISSING_OPTIONAL, 'Not installed (optional if another primary provider is installed)'));
      continue;
    }
    installedPrimary.push(adapter.id);
    const ver = adapter.detectVersion(env);
    checks.push(checkItem(adapter.displayName, STATUS.READY, `v${ver.version || 'unknown'} (${inst.bin})`));

    if (!adapter.capabilities.quotaTelemetry) {
      checks.push(checkItem(
        `${adapter.displayName} quota telemetry`,
        STATUS.UNSUPPORTED,
        'No measurable account percentage quota endpoint exposed by CLI; conservative policy required.',
        'Use quota.policy="conservative" if selecting this provider.'
      ));
    }

    const auth = adapter.checkAuth({}, env);
    if (auth.authenticated) {
      authenticatedPrimary.push(adapter.id);
      checks.push(checkItem(`${adapter.displayName} auth`, STATUS.READY, auth.detail));
    } else {
      checks.push(checkItem(`${adapter.displayName} auth`, STATUS.AUTH_REQUIRED, auth.detail, auth.remediation));
    }

    if (herdrInfo.installed) {
      const integ = integrationStatus(adapter.herdrIntegrationKey, env);
      checks.push(checkItem(
        `Herdr integration: ${adapter.herdrIntegrationKey}`,
        integ.current ? STATUS.READY : (integ.installed ? STATUS.OUTDATED : STATUS.CONFIG_REQUIRED),
        integ.detail,
        integ.remediation
      ));
    }
  }

  if (installedPrimary.length === 0) {
    checks.push(checkItem(
      'Primary agent provider',
      STATUS.MISSING_REQUIRED,
      'None installed. At least one of Codex CLI, Antigravity CLI, or Claude Code is required.',
      'Install one primary CLI: OpenAI Codex CLI, Google Antigravity CLI, or Anthropic Claude Code.'
    ));
  } else {
    checks.push(checkItem(
      'Primary agent provider',
      STATUS.READY,
      `Installed: ${installedPrimary.join(', ')}${authenticatedPrimary.length ? ` | Authenticated: ${authenticatedPrimary.join(', ')}` : ' | None authenticated yet'}`,
      authenticatedPrimary.length ? null : 'Authenticate at least one installed primary provider CLI.'
    ));
  }

  // 9. Project config validation (if present)
  const cfgPath = projectConfigPath(projectDir);
  if (fs.existsSync(cfgPath)) {
    try {
      const cfg = loadProjectConfig(projectDir);
      const val = validateConfig(cfg, { profiles });
      checks.push(checkItem(
        'Project configuration',
        val.warnings.length ? STATUS.CONFIG_REQUIRED : STATUS.READY,
        val.warnings.length ? `${cfgPath} valid with ${val.warnings.length} warning(s): ${val.warnings.join(' | ')}` : `Valid: ${cfgPath} (preset: ${cfg.preset})`
      ));
      // Check Codex profile homes referenced by config
      for (const [roleId, roleCfg] of Object.entries(cfg.roles || {})) {
        if (roleCfg.provider === 'codex' && roleCfg.profile && roleCfg.profile !== 'default') {
          const prof = resolveRoleProfile(roleCfg, profiles);
          if (prof.codexHome) {
            const pAuth = getProvider('codex').checkAuth(prof, env);
            checks.push(checkItem(
              `Codex profile '${roleCfg.profile}' (${roleId})`,
              pAuth.authenticated ? STATUS.READY : STATUS.AUTH_REQUIRED,
              `${expandHome(prof.codexHome)}: ${pAuth.detail}`,
              pAuth.remediation
            ));
          }
        }
      }
      if (!cfg.verificationCommands?.length) {
        const suggestions = detectSuggestedChecks(projectDir);
        if (suggestions.length) {
          checks.push(checkItem(
            'Verification commands',
            STATUS.CONFIG_REQUIRED,
            `verificationCommands is empty. Detected candidates: ${suggestions.map((s) => s.label).join(', ')}`,
            'Review and add approved commands to verificationCommands in .phaseherd/config.json.'
          ));
        }
      }
      if (Object.values(cfg.roles || {}).some((r) => r.provider === 'antigravity') && !cfg.quota?.agyCreditsDisabledConfirmed) {
        checks.push(checkItem(
          'Antigravity AI Credits confirmation',
          STATUS.CONFIG_REQUIRED,
          'quota.agyCreditsDisabledConfirmed is false',
          'Disable "Use AI Credits" via /config in agy, then set quota.agyCreditsDisabledConfirmed to true.'
        ));
      }
    } catch (e) {
      checks.push(checkItem('Project configuration', STATUS.CONFIG_REQUIRED, `Invalid config: ${e.message}`, 'Run: phaseherd configure'));
    }
  } else {
    checks.push(checkItem('Project configuration', STATUS.CONFIG_REQUIRED, `Not initialized at ${cfgPath}`, 'Run: phaseherd init'));
  }

  // 10. Optional code-memory tools
  const memTools = detectOptionalCodeMemoryTools(env);
  checks.push(checkItem(
    'Code memory (lexical)',
    STATUS.READY,
    memTools.lexical.note
  ));
  checks.push(checkItem(
    'Optional: Universal Ctags',
    memTools.ctags.available ? STATUS.READY : STATUS.MISSING_OPTIONAL,
    memTools.ctags.available ? `${memTools.ctags.version || 'ctags'} (JSON supported)` : (memTools.ctags.installed ? 'Installed but missing JSON feature' : 'Not installed (optional)')
  ));
  checks.push(checkItem(
    'Optional: Serena MCP',
    memTools.serena.available ? STATUS.READY : STATUS.MISSING_OPTIONAL,
    memTools.serena.note
  ));

  const missingRequired = checks.filter((c) => c.status === STATUS.MISSING_REQUIRED);
  const authRequired = checks.filter((c) => c.status === STATUS.AUTH_REQUIRED);
  const configRequired = checks.filter((c) => c.status === STATUS.CONFIG_REQUIRED);
  const outdated = checks.filter((c) => c.status === STATUS.OUTDATED);

  return {
    ok: missingRequired.length === 0,
    readyToRun: missingRequired.length === 0 && authRequired.length === 0 && outdated.length === 0,
    summary: {
      total: checks.length,
      ready: checks.filter((c) => c.status === STATUS.READY).length,
      missingRequired: missingRequired.length,
      authRequired: authRequired.length,
      configRequired: configRequired.length,
      outdated: outdated.length,
      missingOptional: checks.filter((c) => c.status === STATUS.MISSING_OPTIONAL).length,
      unsupported: checks.filter((c) => c.status === STATUS.UNSUPPORTED).length,
    },
    installedPrimary,
    authenticatedPrimary,
    freeModels,
    roleTable: fs.existsSync(cfgPath) ? formatRoleTable(loadProjectConfig(projectDir)) : null,
    checks,
  };
}

export function formatDoctorReport(report) {
  const lines = [];
  lines.push('PhaseHerd Doctor Report');
  lines.push('=======================');
  for (const c of report.checks) {
    lines.push(`[${c.status}] ${c.name}: ${c.detail}`);
    if (c.remediation) lines.push(`    -> ${c.remediation}`);
  }
  if (report.roleTable) {
    lines.push('');
    lines.push('Configured Roles:');
    lines.push(report.roleTable);
  }
  lines.push('');
  lines.push(
    `Summary: ${report.summary.ready} Ready | ${report.summary.missingRequired} Missing required | ${report.summary.authRequired} Auth required | ${report.summary.configRequired} Config required | ${report.summary.outdated} Outdated | ${report.summary.missingOptional} Optional missing | ${report.summary.unsupported} Unsupported`
  );
  return lines.join('\n');
}
