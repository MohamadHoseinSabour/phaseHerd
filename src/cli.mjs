import fs from 'node:fs';
import path from 'node:path';
import { PACKAGE_ROOT, packageVersion } from './core.mjs';
import { commitWithProvenanceHelper, writeReportHelper } from './helpers.mjs';
import { formatDoctorReport, runDoctor } from './doctor.mjs';
import { runConfigure } from './configure.mjs';
import {
  enqueueControl,
  initProject,
  leadRequestCommand,
  pauseWorkflow,
  planUpgrade,
  promoteMainCommand,
  reopenPhaseCommand,
  runDashboard,
  runUninstall,
  showStatus,
  startWorkflow,
  stopWorkflow,
  syncPreviewCommand,
} from './lifecycle.mjs';
import { providerCapabilitiesSummary } from './providers/index.mjs';

const VALUE_FLAGS = ['preset', 'config', 'export', 'import', 'import-v3', 'project', 'target', 'reason', 'note', 'category', 'priority', 'spec', 'input', 'message'];
const RECOVER_ACTIONS = ['retry', 'rebind', 'recover-agents', 'verify-retry', 'lead-consult', 'escalate-task', 'replan-task', 'reopen-phase'];
const TARGET_REQUIRED_ACTIONS = ['retry', 'rebind', 'verify-retry', 'escalate-task', 'replan-task', 'reopen-phase'];

function parseFlags(args) {
  const flags = {};
  const positionals = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq >= 0) {
        const key = a.slice(2, eq);
        const val = a.slice(eq + 1);
        if (VALUE_FLAGS.includes(key) && !val.trim()) {
          throw Error(`Option --${key} requires a non-empty value.`);
        }
        flags[key] = val;
      } else {
        const key = a.slice(2);
        const next = args[i + 1];
        if (VALUE_FLAGS.includes(key)) {
          if (!next || next.startsWith('--')) {
            throw Error(`Option --${key} requires a value.${key === 'project' ? ' Pass a repository path or run PhaseHerd from the repository root.' : ''}`);
          }
          flags[key] = next;
          i++;
        } else {
          flags[key] = true;
        }
      }
    } else {
      positionals.push(a);
    }
  }
  return { flags, positionals };
}

function printHelp() {
  console.log(`PhaseHerd v${packageVersion()} — Local-first multi-agent software development orchestrator

Usage: phaseherd <command> [options]

Commands:
  init                      Initialize PhaseHerd in the current Git repository
  doctor                    Validate OS, runtime, Git, Herdr, providers, auth, and models
  configure                 Interactive setup, presets, export/import, or V3 config migration
  start [--check|--new]     Auto-launch Herdr if needed, preflight, and start controller
  launch                    Initialize (if needed), auto-launch Herdr, and start controller
  status                    Show current operational state, progress, agents, quota, and jobs
  pause                     Safely pause the entire project execution
  stop                      Safely stop the controller and project execution (preserves state)
  resume                    Restore team sessions automatically and continue from checkpoint
  lead-request <action>     Validated Tech Lead bridge request (status, pause, resume, stop, etc.)
  sync-preview              Sync approved phases into the consolidated preview branch (pre-main)
  promote-main              Explicitly merge APPROVED preview branch into main (never auto-pushes)
  retry <job-id>            Advanced: queue targeted retry for an idle, unaccepted job
  recover <action> <target> Advanced: retry | rebind | recover-agents | verify-retry | lead-consult | escalate-task | replan-task | reopen-phase
  dashboard                 Launch the localhost-only management dashboard
  update                    Show safe upgrade plan preserving config, DB, worktrees, checkpoints
  uninstall                 Safely remove PhaseHerd metadata (never touches source code)
  providers                 Print detected provider adapter capabilities (JSON)

Options:
  --project <dir>           Target project directory (defaults to current directory)
  --preset <name>           recommended | codex-opencode | antigravity-opencode | claude-opencode | custom
  --config <file>           Non-interactive JSON configuration file
  --export <file>           Export sanitized project config without credentials
  --import <file>           Import sanitized project config JSON
  --import-v3 <team.json>   Migrate a legacy Herdr-Team V3 team.json safely
  --json                    Machine-readable JSON output (supported by doctor)
  --remove-config           Used with uninstall to delete .phaseherd/
  --remove-state            Used with uninstall to delete external run state
  --yes                     Confirm uninstall metadata removal
  --version, -v             Print PhaseHerd version
  --help, -h                Show this help
`);
}

export async function main(argv = process.argv.slice(2)) {
  const first = argv[0];
  if (!first || first === '--help' || first === '-h' || first === 'help') {
    printHelp();
    return;
  }
  if (first === '--version' || first === '-v' || first === 'version') {
    console.log(packageVersion());
    return;
  }

  const { flags, positionals } = parseFlags(argv.slice(1));
  if (flags.project !== undefined && (typeof flags.project !== 'string' || !flags.project.trim())) {
    throw Error('--project requires a repository path. Or run PhaseHerd from the repository root.');
  }
  const projectDir = path.resolve(flags.project || process.cwd());

  switch (first) {
    case 'init':
      await initProject({
        projectDir,
        preset: typeof flags.preset === 'string' ? flags.preset : null,
        configFile: typeof flags.config === 'string' ? flags.config : null,
        nonInteractive: Boolean(flags['non-interactive']),
      });
      return;

    case 'doctor': {
      const report = await runDoctor({ projectDir, skipNetwork: Boolean(flags.offline) });
      if (flags.json) console.log(JSON.stringify(report, null, 2));
      else console.log(formatDoctorReport(report));
      if (!report.ok) process.exitCode = 1;
      return;
    }

    case 'configure':
      await runConfigure({
        projectDir,
        configFile: typeof flags.config === 'string' ? flags.config : null,
        preset: typeof flags.preset === 'string' ? flags.preset : null,
        exportPath: typeof flags.export === 'string' ? flags.export : null,
        importPath: typeof flags.import === 'string' ? flags.import : null,
        importV3Path: typeof flags['import-v3'] === 'string' ? flags['import-v3'] : null,
        nonInteractive: Boolean(flags['non-interactive']),
      });
      return;

    case 'start':
      await startWorkflow({
        projectDir,
        checkOnly: Boolean(flags.check),
        resume: Boolean(flags.resume),
        fresh: Boolean(flags.new),
        launchHerdr: !flags['no-launch-herdr'],
      });
      return;

    case 'launch':
      await initProject({
        projectDir,
        preset: typeof flags.preset === 'string' ? flags.preset : null,
        configFile: typeof flags.config === 'string' ? flags.config : null,
        nonInteractive: Boolean(flags['non-interactive']),
      });
      await startWorkflow({
        projectDir,
        resume: Boolean(flags.resume),
        fresh: Boolean(flags.new),
        launchHerdr: true,
      });
      return;

    case 'status':
      showStatus({ projectDir });
      return;

    case 'pause':
      pauseWorkflow({ projectDir });
      return;

    case 'stop':
      stopWorkflow({ projectDir });
      return;

    case 'resume':
      if (flags.queue) {
        enqueueControl({ projectDir, action: 'resume' });
      } else if (flags.background) {
        const { spawn } = await import('node:child_process');
        const child = spawn(
          process.execPath,
          [path.join(PACKAGE_ROOT, 'bin', 'phaseherd.mjs'), 'resume', '--project', projectDir],
          { detached: true, stdio: 'ignore', windowsHide: true }
        );
        child.unref();
        console.log(`Started PhaseHerd controller in background (PID ${child.pid}) for ${projectDir}`);
      } else {
        await startWorkflow({ projectDir, resume: true });
      }
      return;

    case 'lead-request': {
      const action = positionals[0];
      if (!action || !action.trim()) throw Error('Usage: phaseherd lead-request <action> [--target <id>] [--reason <text>] [--note <text>]');
      leadRequestCommand({
        projectDir,
        action: action.trim(),
        target: positionals[1] || (typeof flags.target === 'string' ? flags.target : null),
        reason: typeof flags.reason === 'string' ? flags.reason : '',
        note: typeof flags.note === 'string' ? flags.note : '',
        category: typeof flags.category === 'string' ? flags.category : null,
        priorityOrder: typeof flags.priority === 'string' ? flags.priority.split(',').map((x) => x.trim()).filter(Boolean) : null,
      });
      return;
    }

    case 'retry': {
      const jobId = positionals[0] || (typeof flags.target === 'string' ? flags.target : null);
      if (!jobId || !jobId.trim()) throw Error('Usage: phaseherd retry <job-id>');
      enqueueControl({ projectDir, action: 'retry', target: jobId.trim() });
      return;
    }

    case 'recover': {
      const action = positionals[0];
      const target = positionals[1] || (typeof flags.target === 'string' ? flags.target : null);
      if (!action || !RECOVER_ACTIONS.includes(action)) {
        throw Error(`Usage: phaseherd recover <${RECOVER_ACTIONS.join('|')}> [target]`);
      }
      if (TARGET_REQUIRED_ACTIONS.includes(action) && (!target || !target.trim())) {
        throw Error(`Recovery action '${action}' requires a target ID. Usage: phaseherd recover ${action} <target>`);
      }
      if (action === 'reopen-phase') {
        reopenPhaseCommand({ projectDir, phase: target.trim() });
        return;
      }
      enqueueControl({ projectDir, action, target: target ? target.trim() : null });
      return;
    }

    case 'sync-preview':
      syncPreviewCommand({ projectDir });
      return;

    case 'promote-main':
      promoteMainCommand({ projectDir });
      return;

    case 'dashboard':
      await runDashboard({ projectDir });
      return;

    case 'update':
      console.log(JSON.stringify(planUpgrade({ projectDir }), null, 2));
      return;

    case 'uninstall':
      await runUninstall({
        projectDir,
        removeConfig: Boolean(flags['remove-config']),
        removeState: Boolean(flags['remove-state']),
        yes: Boolean(flags.yes),
      });
      return;

    case 'providers':
      console.log(JSON.stringify(providerCapabilitiesSummary(), null, 2));
      return;

    case 'helper': {
      const sub = positionals[0];
      if (sub === 'write-report') {
        const specPath = typeof flags.spec === 'string' ? flags.spec : null;
        const inputPath = typeof flags.input === 'string' ? flags.input : null;
        const rawJson = !inputPath && !process.stdin.isTTY ? fs.readFileSync(0, 'utf8') : null;
        const res = writeReportHelper({ specPath, inputPath, rawJson });
        console.log(JSON.stringify(res));
        return;
      }
      if (sub === 'commit') {
        const specPath = typeof flags.spec === 'string' ? flags.spec : null;
        const message = typeof flags.message === 'string' ? flags.message : null;
        const res = commitWithProvenanceHelper({ specPath, message });
        console.log(JSON.stringify(res));
        return;
      }
      throw Error('Usage: phaseherd helper <write-report|commit> --spec <job-spec.json> [--input <json> | --message "<msg>"]');
    }

    default:
      throw Error(`Unknown command '${first}'. Run 'phaseherd --help' for usage.`);
  }
}
