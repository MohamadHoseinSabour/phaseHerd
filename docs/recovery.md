# Recovery & Troubleshooting

## Common Recovery Actions

Inspect live state first:

```bash
phaseherd status
```

1. **Worker stopped idle without a valid report**:
   - Supervisor inspects automatically and may queue a targeted retry preserving existing commits and edits.
   - Manual targeted retry (only when verified idle):
     ```bash
     phaseherd retry <exact-job-id>
     ```

2. **Herdr session disappeared or terminal ID changed after restart**:
   ```bash
   phaseherd recover rebind <exact-agent-name>
   ```

3. **Failed or interrupted verification command**:
   - Inspect the log file in `<stateDir>/reports/`.
   - Ensure no agent is working, then queue retry:
     ```bash
     phaseherd recover verify-retry final
     # or phase-<phaseId>-r<revision>
     ```

4. **Intentional Tech Lead consultation** (opens a bounded window bypassing Lead Idle Guard):
   ```bash
   phaseherd recover lead-consult
   ```

5. **Safe shutdown & restart**:
   - Run `phaseherd pause`, confirm agents are idle, press `Ctrl+C` in the controller window.
   - After restart, launch Herdr and run `phaseherd resume`. Never re-send initial prompts manually.

## Safe Upgrade & Uninstall

- **Upgrade**: Re-run the installer with the new version. Configs, `profiles.json`, SQLite state DBs, worktrees, and checkpoints live outside the versioned install directory and remain untouched. Run `phaseherd update` to inspect preserved paths.
- **Uninstall**: `phaseherd uninstall` never touches your source code and refuses to delete incomplete run state without `--yes`.

## Legacy V2 / V3 Runs

PhaseHerd never overwrites or mutates `Herdr-Team` (V2) or `.herdr-team-v3` (V3) runs in place. Finish or archive legacy run pointers before starting a new PhaseHerd run in the same repository.

## Replan Blocked Scopes (`v1.0.1`)

When a task objective genuinely requires files outside its assigned scope (or a missing dependency), retrying the unchanged task or escalating to a different worker cannot authorize those edits. Use:

```powershell
phaseherd recover replan-task <exact-blocked-worker-job-id>
```

What happens:
1. The controller waits for running workers to finish/stop and integrates any work that already passed validation.
2. It records a SQLite checkpoint (`before-scope-replan-<phase>-r<rev>-n<num>`) and snapshots unfinished tasks with their branch, HEAD commit, scope, issue, and report path.
3. It dispatches a Strategist `RECOVERY_PLAN` job from the exact current candidate SHA.
4. The recovery plan must map every unfinished old task to valid new task IDs via `coverage` and pass normal scope, protected-path overlap, profile, and DAG dependency checks.
5. Unaccepted old jobs (and unaccepted auxiliary supervise/advice jobs) are marked `superseded` (never deleted). New task IDs include `-replan<N>-`.
6. Clean divergent worker branches are preserved at their original refs using a durable `baseSwitch` intent before switching to a new candidate-based branch. Dirty or unexpected branches are never reset or cleaned.
7. Dispatched recovery workers receive read-only `recoveryEvidence` pointing to preserved commits (`git show`) and must bring only valid scoped content into NEW commits carrying current job trailers.

For future equivalent scope or dependency blockers, the Strategist can return `REPLAN` automatically (bounded by `maxScopeReplansPerPhase`, default `2`). Protected-path violations, permission prompts, quota exhaustion, and external environment blockers (such as missing Docker, PostgreSQL, or font licenses) are NOT auto-replanned.

## Direct Lead Consultation

When `leadDirectConsult` is enabled (default `true`), a verified focused Tech Lead receives one bounded read-only consultation window (default `20` minutes) per working turn. Lead Idle Guard notices are recorded in `leadAttention` separately from `paused` / `projectBlocker` so they do not mask the real project status. Explicit `phaseherd recover lead-consult` remains supported, and quota / manual-pause guards always take precedence.

## Upgrading from `v1.0.0` Without Losing State

1. Pause the running controller safely: `phaseherd pause`, wait for agents to become idle, then stop only the controller process (`Ctrl+C`). Do NOT close Herdr or delete locks/worktrees.
2. Install `v1.0.1` alongside `v1.0.0` using `install/install.ps1 -Version 1.0.1 -SkipInit -SkipDoctor` (Windows) or `install/install.sh --version 1.0.1 --skip-init --skip-doctor` (POSIX). Existing configs, `profiles.json`, SQLite DBs, worktrees, and checkpoints live outside the versioned install directory and remain untouched.
3. Verify the version: `phaseherd --version` (expects `1.0.1`).
4. Inspect state: `phaseherd status`. If an older task is still blocked by a legacy `MANUAL` decision on a scope conflict, queue `phaseherd recover replan-task <job-id>`.
5. Resume the exact existing run: `phaseherd resume` (do NOT run `start --new`). On startup under the run lock, the controller creates a `before-kit-upgrade-<seq>` SQLite backup, updates `s.kit` and `manifest.json`, clears legacy `Lead outside authorized job:` pause strings, and continues from the current checkpoint.

> **Downgrade warning**: After a run enters `RECOVERY_PLAN` or records replan history, `v1.0.0` does not understand the `RECOVERY_PLAN` stage. Do not downgrade an active replanned run back to `v1.0.0`.

## Reopening a Review-Limit or `COMPLETE / NOT APPROVED` Run (`v1.0.2`)

When a phase reaches `maxReviewRounds`:
- Starting in `v1.0.2`, the controller transitions to a recoverable `REVIEW_LIMIT` stage instead of irreversibly finalizing as `COMPLETE / NOT APPROVED`.
- For existing runs created by `v1.0.0`/`v1.0.1` that already transitioned to `COMPLETE` with verdict `NOT APPROVED`, use:

```powershell
phaseherd recover reopen-phase <phase-id>
```

What happens:
1. Validates the run is `COMPLETE` (`NOT APPROVED`), `BLOCKED`, or `REVIEW_LIMIT`, with no pending merge intent, matching current unapproved phase, clean candidate worktree at `s.candidate`, valid `phaseBase` ancestry, and latest `CHANGES_REQUIRED` review findings matching `s.candidate`.
2. Creates and `PRAGMA quick_check`-verifies a SQLite backup (`checkpoints/before-reopen-<phase>-r<rev>-seq<seq>.sqlite`) before mutating state.
3. Archives previous `final.json` and `final-report.html` into `<stateDir>/archive/<archiveId>/`, preserves original per-attempt report files under `reports/`, supersedes prior `final` jobs under `final-superseded-<n>`, and uses fresh job IDs (`final-r2`, `final-r3`, …) on future finalization.
4. Advances `revision` by 1, records the operator-authorized extra review round in `reviewRoundExtensions[phase]` (leaving other phases unchanged), recovers the latest reviewer findings, and resumes from the exact current integration candidate (never `baseline`).
5. Routes to `WORK` (Fast Fix) when findings are structured with `scopeComplete: true` and valid non-protected scopes, or to `PLAN` otherwise, followed by a fresh independent review. Quota protections remain fully enforced.

After reopening a stopped run, continue with:

```powershell
phaseherd resume
```

## UTF-8 & Terminal Rendering Notes

PhaseHerd performs all JSON, SQLite, job/report, and CLI serialization in UTF-8 (and strips UTF-8 BOM on input). On Windows PowerShell 5.1, piped native stdout uses `[Console]::OutputEncoding`, which defaults to the OEM code page; run `[Console]::OutputEncoding = [System.Text.Encoding]::UTF8` in PowerShell if Persian characters appear garbled. Persian BiDi shaping inside Herdr grid panes depends on Herdr itself (`ui.pane_transforms = ["bidi"]`, not supported in Herdr 0.9.5). Use `phaseherd dashboard` (`"reportLanguage": "fa"`) and `final-report.html` for properly shaped RTL Persian output.

## Automatic Session Reconciliation & Safe Upgrade to `v1.1.0`

Starting in `v1.1.0`, routine session recovery after Herdr restarts, machine restarts, or changed terminal IDs is **automatic**:

- On `phaseherd resume` (and startup/missing-session detection), PhaseHerd inspects Herdr workspaces, panes, live agents, and `agent_session` IDs.
- Healthy or renamed/rebound live sessions (including OpenCode workers whose `terminal_id` changed and `name` cleared) are reconnected **without restarting them**, and their `sessionId` is captured for future resume.
- Dead agent panes that came back as idle bare shells (e.g., Codex panes after a Herdr restart) are restarted in-place inside their existing pane with preserved `CODEX_HOME` and commit provenance env vars — avoiding duplicate tabs.
- Unused escalated agents are retired rather than duplicated on the same worktree.
- Manual `phaseherd recover rebind <agent>` and `phaseherd recover recover-agents` remain available for advanced debugging, but are not required during normal operation.

### Global Controls

- `phaseherd pause` — stops dispatching new work, interrupts/drains executing agents, and reports `pausing` until all managed executions confirm stopped (`paused`).
- `phaseherd stop` — safely stops the controller and project execution, preserves all checkpoints/worktrees, updates `team-status.json`, and exits cleanly (`stopping` -> `stopped`). Never claims all agents stopped while some are still executing.
- `phaseherd resume` — clears pause/stop state, reconciles the team automatically, and continues from the latest verified checkpoint.

### Upgrading from `v1.0.x` to `v1.1.0`

1. Stop the active `v1.0.x` controller safely (`phaseherd pause`, wait until agents are idle, stop the controller process). Do NOT delete worktrees, SQLite databases, or `profiles.json`.
2. Install `v1.1.0` using `install/install.ps1 -Version 1.1.0 -SkipInit -SkipDoctor` (Windows) or `install/install.sh --version 1.1.0 --skip-init --skip-doctor` (POSIX).
3. Verify version: `phaseherd --version` (expects `1.1.0`).
4. Run `phaseherd resume` in the project directory (NEVER `start --new`). PhaseHerd backs up SQLite (`before-kit-upgrade-<seq>`), upgrades `s.kit` and `manifest.json` in place, reconciles all live/missing Herdr sessions automatically, and preserves run ID, approved phases, candidate SHAs, worktrees, checkpoints, reports, and account profiles.
