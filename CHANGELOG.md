# Changelog

All notable changes to PhaseHerd are documented in this file.

## [1.4.0] — 2026-12-23

Proactive Agentic Tech Lead release: two-way owner briefings with clickable Dashboard action chips, validated Lead-to-Controller problem-solving controls, configurable review strictness, and OpenCode cooldown / stale-aux cleanups.

### Added
- **Proactive Tech Lead Briefings (`briefOwner` / `owner-brief`)**: Deduplicated (`briefedSignatures`, capped at 100) notifications written atomically to `lead-chat-replies/` for `REVIEW_LIMIT`, `waiting_environment`, `provider_cooldown`, `phase-approved`, `quota-paused`, and `retry-limit-reached`. Immediately posts a deterministic Persian summary with clickable option chips even if Tech Lead is offline/busy, and dispatches a lightweight `owner-brief` job when Tech Lead is verified idle and quota permits. Controlled via `proactiveLeadBriefs` (default `true`).
- **Validated Problem-Solving Actions (`src/lead-bridge.mjs`, `src/store.mjs`, `src/engine.mjs`, `src/dashboard.mjs`)**:
  - `set-review-limit` (`1..6`): Updates `s.reviewLimitOverride` and lets `REVIEW_LIMIT` advance immediately without manual reopen commands.
  - `set-strictness` (`strict` | `balanced` | `mvp`): Updates `s.reviewStrictness` (passed directly into Reviewer job specs/prompts so `mvp` focuses on correctness, security, data integrity, and real broken routes rather than minor doc wording nitpicks).
  - `clear-cooldown` (`<jobId>` | `all`): Clears `cooldownUntil`, `s.providerBackoff`, and `provider_cooldown`, safely re-queuing idle incomplete jobs under `maxRetries`.
- **Dashboard Action Chips, Unread Badge & Notifications (`src/dashboard.mjs`)**:
  - Renders clickable resolution buttons underneath proactive Lead chat bubbles.
  - Adds a header `🔔` toggle for optional browser `Notification` alerts plus unread `(N)` title badge when the tab is hidden.
  - Displays current `reviewStrictness` (and `reviewLimitOverride`) in the top metrics bar.
- **Test Suite (`tests/v140.mjs`)**: Covers proactive briefing payloads, `readChatHistory` metadata preservation, `lead-bridge` validation for new actions, `effectiveMaxReviewRounds` override, Dashboard `POST /control` security + action buttons, OpenCode cooldown persistence on `idle`, `retry()` clearing cooldown, `set-review-limit` unblocking `REVIEW_LIMIT`, `clear-cooldown`, and `PHASE_VERIFY` superseding stale auxiliary jobs.

### Fixed
- **OpenCode `provider_cooldown` Preserved While `idle` (`src/engine.mjs`)**: Keeps `issueKind: 'provider_cooldown'` intact while `cooldownUntil > Date.now()` instead of overwriting it with `'idle'`, and clears it automatically once expired.
- **`retry()` Clears Stale Cooldown (`src/engine.mjs`)**: Deletes `j.cooldownUntil` and matching `s.providerBackoff` on explicit retry.
- **Stale Auxiliary Job Cleanup on Phase Approval (`src/engine.mjs`)**: Automatically marks unaccepted `supervise`, `advice`, and `owner-brief` jobs from an approved phase as `superseded` during `PHASE_VERIFY`.

## [1.3.0] — 2026-12-23

Comprehensive reliability hardening release driven by analysis of 6,793 real-world production events on Windows + PowerShell 5.1 + Herdr 0.9.5.

### Added
- **Deterministic Agent Helpers (`src/helpers.mjs`, `phaseherd helper`)**:
  - `phaseherd helper write-report --spec <job.json> --input <draft.json>`: Validates schema, stamps authoritative `jobId`/`attempt`/`inputSha`, unwraps PowerShell 5.1 array wrappers, and writes clean UTF-8 JSON (no BOM) atomically.
  - `phaseherd helper commit --spec <job.json> --message "<msg>"`: Validates staged files against declared `scope` and protected paths, commits with exact agent author/committer and ALL required `job.trailers`, and prints the commit SHA.
- **OpenCode Free-Tier Cooldown Detection (`detectOpenCodeCooldown` in `src/engine.mjs`)**: Detects `Free usage exceeded` countdowns from visible pane output and parks the job in `waiting_provider` instead of burning paid Codex quota on repeated `Supervisor`/`Strategist` calls.
- **`waiting_environment` Operational State (`src/recovery.mjs`)**: Distinguishes external environment prerequisites (Docker/PostgreSQL offline) from software failures in the dashboard and `team-status.json`.
- **Detached Background Resume (`phaseherd resume --background`)**: Launches the controller detached so closing a terminal window does not stop development.
- **Fault-Injection Stress Suite (`tests/v130-stress.mjs`)**: Verifies Windows `EPERM`/`EBUSY` rename retries, helper scope/author/trailer/BOM safety, OpenCode cooldown parsing, `waiting_environment`, `stop -> resume` lock wait, and instant `codex resume` crash fallback.

### Fixed
- **Windows-Resilient I/O & Lock Wait (`src/core.mjs`)**: Added exponential retry backoff on `EPERM`/`EBUSY`/`EACCES` in `atomicWrite()` (with orphan `.tmp-*` cleanup) and `readJson()`. Added optional `waitMs` in `acquireLock`/`acquireRunLocks` (`5s` on `phaseherd resume`) to eliminate `stop -> resume` exit races.
- **Unified PowerShell 5.1 array unwrapping (`src/core.mjs`, `src/lead-bridge.mjs`)**: Applies `normalizeReportArrays` consistently across `readReport`, `request.json`, and `lead-requests/*.json`.
- **`Delivery uncertain` Auto-Recovery (`src/engine.mjs`)**: Clears uncertain state automatically once an agent starts working or writes a report, and performs one safe retry when verified idle with no report.
- **Eliminated `Supervisor ↔ retry` Deadlock (`src/engine.mjs`)**: Allows targeted retry when `issueKind` is `invalid`, `report`, or `provider_cooldown`.
- **Dashboard `/chat` Session Matching (`src/dashboard.mjs`)**: Uses `matchAgentCandidate()` instead of strict `liveFor()` so chat reaches Tech Lead even if Herdr temporarily cleared `name`.
- **Conservative `Tech Lead` Pool Policy (`src/quota.mjs`)**: Keeps Tech Lead pinned to its active account unless quota enters reserve (`<= dispatchRemainingPercent`), avoiding unnecessary cross-account chat interruptions while `strategist`/`reviewer`/`supervisor` rebalance freely.
- **Worker/Reviewer Role Guidance (`roles/worker.md`, `roles/reviewer.md`)**: Directs agents to use `writeReportHelper` and `commitHelper` and never read sibling/previous run directories.

## [1.2.6] — 2026-12-23

Confirms restarted agent sessions stay alive after `codex resume` (immediately retiring stale `sessionId`s and falling back to a fresh session in the same pane) and explicitly embeds required Git author flags inside worker job prompts.

### Fixed
- **Post-restart session liveness verification (`src/reconcile.mjs`)**: When restarting a pane using a persisted `sessionId`, `waitForRecognition` re-checks agent liveness after a short settle window. If the CLI immediately exits (e.g. `No saved session found with ID ...`), `reconcileTeam` retires the stale `sessionId` and immediately launches a fresh session in the same pane instead of marking it started.
- **Explicit worker Git author instruction (`src/engine.mjs`)**: Includes `git -c user.name=<agent> -c user.email=<agent>@local.invalid commit` directly in worker prompts so commits carry the exact expected author even when a restored shell pane dropped `GIT_AUTHOR_NAME`.

## [1.2.5] — 2026-12-22

Fixes infinite restart loops when resuming a stale or cross-account `sessionId` (e.g. after switching accounts via `accountPools`).

### Fixed
- **Stale cross-account `sessionId` protection (`src/herdr.mjs`, `src/reconcile.mjs`)**: Tracks `retiredSessionIds` when switching accounts or after a failed session resume so Herdr's cached pane metadata can never re-inject an old account's session ID and cause `No saved session found with ID ...` loops. Automatically clears failing `sessionId` values and starts a fresh session on the next attempt.

## [1.2.4] — 2026-12-22

Extends PowerShell 5.1 array-wrapper normalization to also unwrap single-element `[{ "value": [...], "Count": N }]` produced by `@($obj.tests)`.

## [1.2.3] — 2026-12-22

Fixes rejection of valid agent reports serialized by Windows PowerShell 5.1 `ConvertTo-Json` (which wraps arrays in `{ "value": [...], "Count": N }`) and improves review validation diagnostics.

### Fixed
- **PowerShell 5.1 array-wrapper normalization (`src/engine.mjs`)**: `normalizeReportArrays` strictly unwraps `{ value: [...], Count: N }` objects on known report array fields (`tests`, `findings`, `duplicateDispositions`, `unrunChecks`, `phases`, `tasks`, `coverage`) inside `readReport()` without relaxing any item, SHA, or provenance validation.
- **Explicit review validation error details (`src/engine.mjs`)**: Lists which check failed (`status`, `summary`, `tests`, `findings`, `sha`) instead of a generic `Invalid review evidence or SHA`.

## [1.2.2] — 2026-12-22

Fixes silent stalls when an auxiliary `supervise` / `advice` job stops idle without a report (e.g., prompt swallowed right after account-pool restart).

### Fixed
- **TUI startup settle grace on account switch (`src/reconcile.mjs`)**: Waits `settleMs` (default `2500ms`) after Herdr recognizes a newly restarted agent pane before dispatching the next prompt, preventing freshly booted Codex/CLI TUIs from swallowing the prompt during startup rendering.
- **Automatic recovery of stalled auxiliary jobs (`src/engine.mjs`)**: Added `recoverStalledAux` so if a `supervise` or `advice` job goes `idle` without a report, the controller deterministically retries it once (instead of stalling silently forever in `Recovering from failure`), and if it still lacks a report after retry, surfaces the underlying blocker in a recoverable `waiting_authorization` owner decision. Also appends the target job's issue directly to `Supervisor needs attention` messages so environment blockers (e.g., missing PostgreSQL/Docker) are never masked.

## [1.2.1] — 2026-12-22

Two-way dashboard Tech Lead chat replies (clean RTL Persian rendering), quota-aware pool rebalancing on direct chat, one-click offline controller resume, and one-click `REVIEW_LIMIT` authorization button.

### Added
- **Structured two-way Dashboard Tech Lead chat (`lead-chat-replies/<chatId>.json`)**: `POST /chat` instructs Tech Lead to write its reply atomically to `<stateDir>/lead-chat-replies/<chatId>.json`; `GET /state` merges and secret-redacts replies directly underneath the matching user message with `dir="auto"` / `unicode-bidi: plaintext` so Persian replies render cleanly RTL inside the browser even when dashboard chrome is English.
- **Quota-aware `accountPools` check on direct dashboard chat**: When `accountPools` is enabled and Tech Lead is idle, `POST /chat` rebalances Lead onto the healthier authorized pool account before sending the prompt.
- **One-click offline `Resume` in Dashboard**: When `POST /control` receives `resume` while the controller heartbeat is stale/stopped, the dashboard spawns `phaseherd resume --project <dir>` detached automatically.
- **One-click `Authorize Next Review Round` button**: Displayed directly on the blocker banner whenever `stage === 'REVIEW_LIMIT'`.

## [1.2.0] — 2026-12-22

Quota-aware multi-account pool load balancing, consolidated `pre-main` preview branch for approved phases (with explicit `promote-main`), and interactive visual Control Center dashboard with live SVG workflow schematic, per-agent response inspector, and direct Tech Lead chat.

### Added
- **Opt-In Quota-Aware Account Pool Load Balancing (`src/quota.mjs`, `src/config.mjs`, `src/reconcile.mjs`, `src/engine.mjs`)**: Configure `quota.accountPools` (e.g., `{ "codex": ["gpt-01", "gpt-02"] }`), `quota.loadBalanceStrategy` (`"highest_remaining"` default or `"round_robin"`), and `quota.rebalanceThresholdPercent` (default `15`). Probes standby pool accounts (deduplicated), rebalances idle roles before dispatch when the active account drops low or lags behind, clears per-account `sessionId` safely on switch, preserves `accountSwitchHistory`, never leaves the authorized pool, and never interrupts focused Tech Lead or active jobs.
- **Consolidated `pre-main` Preview Branch (`src/preview.mjs`, `src/engine.mjs`, `src/lifecycle.mjs`, `src/cli.mjs`)**: Every approved phase automatically fast-forwards a single preview branch (default `pre-main`, configurable via `previewBranch`; never `main`/`master`) so users can browse, review, and push all approved code from one branch while keeping `main` untouched. Refuses non-fast-forward overwrites on divergent user commits and protects dirty working trees. Adds `phaseherd sync-preview` and owner-explicit `phaseherd promote-main` (only allowed after `COMPLETE / APPROVED`).
- **Interactive Visual Control Center Dashboard (`src/dashboard.mjs`)**:
  - **Live SVG Team Workflow Schematic** with animated handoff edges and color-coded status nodes (pulsing green `working`, blue `idle`/`done`, amber `blocked`, red `unverified`, gray `retired`).
  - **Clickable Agent Inspector (`GET /agent?name=...`)** displaying live account/profile/model/session info, task history, **sanitized structured reports** (summaries, decisions, advice, findings, commits), and optional secret-redacted visible terminal tail.
  - **Direct Tech Lead Chat (`POST /chat`)** with persisted history (`lead-chat.jsonl`) and quick-action buttons (`Status Report`, `Pause`, `Resume`, `Stop`), strictly protected by `Host`, `Origin`, and constant-time `X-Local-Token`.
  - **Preview Branch (`pre-main`) Card**, **Multi-Account Pool Quota Cards** with rebalance history, and **Task/Response Handoff Timeline**.
- **Test Suite `tests/v120.mjs`** covering account pools, quota-aware balancing, account switching, `pre-main` sync/divergence protection, explicit `promote-main`, secret redaction, and dashboard `/agent` & `/chat` authorization.

## [1.1.0] — 2026-12-22

Autonomous team lifecycle and user experience redesign: single Tech Lead conversational interface, automatic Herdr session reconciliation, global `pause`/`stop`/`resume` controls with honest drain reporting, centralized quota reset/policy management, 12-state operational model, and delegation policy.

### Added
- **Automatic Agent Session Reconciliation (`src/reconcile.mjs`, `src/herdr.mjs`)**: Reconciles persisted team roles against live Herdr workspaces, panes, `agent_session` IDs, terminal IDs, provider identities, and Git worktrees on startup, explicit resume, and missing-session detection. Reconnects live agents whose `terminal_id` changed or `name` dropped (e.g. `w02`/`w03` after Herdr restart), captures and persists `sessionId`, reuses idle bare shell panes with preserved `CODEX_HOME`/provenance env vars instead of spawning duplicate tabs, recreates missing workspaces/tabs when Herdr state is wiped, retires unused escalated agents to prevent duplicate worktree ownership, and uses bounded exponential backoff on startup failures.
- **Validated Tech Lead Bridge & Delegation Policy (`src/lead-bridge.mjs`, `docs/delegation.md`)**: Publishes sanitized `<stateDir>/team-status.json` snapshots (EN + FA labels, progress, live agents, quotas/reset times, blockers, recovery activity, pending owner decisions) and processes strictly allowlisted requests via `phaseherd lead-request <action>` or `<stateDir>/lead-requests/*.json` with receipts in `lead-responses/` and audit archiving in `processed/`. Supports `status`, `pause`, `resume`, `stop`, `recover-agents`, `retry`, `replan-task`, `reopen-phase`, `escalate-task`, `verify-retry`, `update-requirements`, `update-priority` (unstarted phases only), and `request-authorization`. Explicitly forbids disabling quotas, enabling paid credits, switching providers, modifying protected paths, or self-approving authorizations.
- **Scoped Authorization Deduplication**: Tracks granted owner approvals (`grantedAuthorizations`, never storing secrets) so users are never asked repeatedly within the same scope.
- **Global `STOP` & Honest Drain Controls (`src/lifecycle.mjs`, `src/engine.mjs`, `src/cli.mjs`, `src/dashboard.mjs`)**: Adds `phaseherd stop` (and dashboard **Stop Project** button) plus unified `withProjectLockOrQueue` locking across `pause`, `stop`, and `reopen-phase`. Tracks `controlStatus.stillExecuting` and never reports `paused`/`stopped` while managed agents are still executing.
- **12-State Operational Lifecycle Model (`summarizeOperationalState` in `src/recovery.mjs`)**: Distinguishes `running`, `pausing`, `paused`, `stopping`, `stopped`, `restoring_agents`, `waiting_quota`, `waiting_provider`, `recovering_failure`, `waiting_authorization`, `reviewing`, and `completed` (strictly `APPROVED` only) with English and Persian labels.
- **Centralized Quota Reset & Policy Options (`src/quota.mjs`, `src/config.mjs`)**: Extracts earliest `resetAt` ISO timestamps from quota telemetry, formats shared-account blockers with affected roles and reset times, clearly distinguishes `UNKNOWN (not unlimited)` from `FREE MODEL` and percentage telemetry, and adds opt-in `quota.onExhausted` (`pause_all` default | `wait_provider` | `continue_independent`), `quota.autoResume` (`false` default), and `quota.providerBackoffSeconds` (`30` default).
- **Dashboard Enhancements (`src/dashboard.mjs`)**: Displays operational state, phase progress, current task, pending owner authorizations (Approve/Deny), quota reset times, recovery/reconciliation activity, and global Resume/Pause/Stop/Reconcile controls in both EN/LTR and FA/RTL.
- **Comprehensive v1.1.0 Regression Suites (`tests/v110-lifecycle.mjs`, `tests/v110-engine.mjs`)**: Covers cloned Varno MVP `ph-mxx9gzfa-c61f` reconciliation, workspace wipe recovery, match safety against pane stealing, quota reset/unknown/independent policies, Lead bridge validation & forbidden rejections, priority reordering, scoped auth deduplication, all 12 operational states, v1.0.x config compatibility, stale lock cleanup, non-interrupted Lead consultation, quota auto-resume, honest stop draining, and single-shot retry-limit escalation.

### Changed
- **Non-interrupting Tech Lead Default (`src/config.mjs`, `src/engine.mjs`)**: `leadStrictIdleGuard` now defaults to `false` so legitimate conversations with the Tech Lead are not interrupted merely because no implementation job is assigned (legacy aggressive guard remains available via explicit `leadStrictIdleGuard: true`).
- **Retry-Limit Escalation (`src/engine.mjs`)**: Deduplicates unchanged exhausted failures by SHA-256 signature, escalates once to Tech Lead advice, and enters a recoverable waiting state with a pending owner decision instead of looping or terminating unfinished runs.
- **Manifest Projection (`src/provision.mjs`)**: Includes `liveStatus`, `sessionId`, `teamStatus`, `leadRequestsDir`, and `leadResponsesDir` for safe Tech Lead inspection.
- **Installers (`install/install.ps1`, `install/install.sh`)**: Default version updated to `1.1.0`.
- **Watchdog (`src/watchdog.mjs`)**: Respects intentional `stopRequested` state and exits cleanly.

## [1.0.2] — 2026-12-22

Critical recovery release fixing irreversible `COMPLETE / NOT APPROVED` termination when a phase reaches `maxReviewRounds`.

### Added
- **Safe phase reopen command (`phaseherd recover reopen-phase <phase-id>`)**: Reopens an unsuccessful `COMPLETE` (`NOT APPROVED`), `BLOCKED`, or `REVIEW_LIMIT` run at its current phase without creating a new run, preserving all approved phases, checkpoint tags, commits, worktrees, reports, `phaseBase`, and the current integration candidate.
- **Transactional SQLite backup & historical final archiving (`src/recovery.mjs`)**: Creates and `PRAGMA quick_check`-verifies a `before-reopen-<phase>-r<rev>-seq<seq>` SQLite backup before mutating state, moves previous `final.json` and `final-report.html` into `<stateDir>/archive/<archiveId>/`, preserves per-attempt report files untouched, and rolls back moved files and in-memory state if persistence fails.
- **Stale final-job reuse protection (`src/recovery.mjs`, `src/engine.mjs`)**: Archives previous un-superseded `final` jobs under `final-superseded-<n>` and generates fresh final job IDs (`final-r2`, `final-r3`, …) on subsequent finalizations.
- **Per-phase authorized review-round extensions (`effectiveMaxReviewRounds`)**: Tracks operator-authorized extra review rounds in `s.reviewRoundExtensions[phase]` so reopening authorizes the next review round without modifying `.phaseherd/config.json` or relaxing limits on other phases.
- **Recoverable `REVIEW_LIMIT` stage (`src/engine.mjs`, `src/recovery.mjs`)**: Reaching `maxReviewRounds` during `REVIEW` or `REVIEW_SLICES` now transitions to `REVIEW_LIMIT` (preserving findings and candidate) instead of irreversibly finalizing as `COMPLETE / NOT APPROVED`. Operators can authorize another review round via `phaseherd recover reopen-phase <phase-id>` (works offline under the project lock or queued on a live controller) or by raising `maxReviewRounds`.
- **Regression test suites** (`tests/reopen.mjs`, `tests/reopen-engine.mjs`) covering `COMPLETE / NOT APPROVED` reopen (both `PLAN` and Fast Fix `WORK` paths), SQLite backup verification, archive preservation, stale final-job prevention, safety rejections, rollback on save failure, live-lock queueing, `REVIEW_LIMIT` recovery with fresh independent review, fresh `final-r2` job generation, and quota-guard enforcement.

### Changed
- **Status & resume guidance (`src/recovery.mjs`, `src/lifecycle.mjs`)**: `summarizeRunStatus` reports `complete_not_approved` for recoverable `COMPLETE / NOT APPROVED` runs and `waiting_authorization` for `REVIEW_LIMIT`. `phaseherd status` exposes `revision`, `candidate`, `reviewLimit`, `reviewRoundExtensions`, `reopenHistory`, and `finalHistory`. `phaseherd resume` prints the exact `phaseherd recover reopen-phase <phase-id>` hint when pointed at a `COMPLETE / NOT APPROVED` run.
- **Strategist `PLAN` job spec (`src/engine.mjs`)**: Passes recovered `findings` directly inside the `plan` job spec JSON in addition to `controller.json`.
- **Installers (`install/install.ps1`, `install/install.sh`)**: Default version updated to `1.0.2`.

## [1.0.1] — 2026-12-22

Reliability & Recovery release resolving systemic scope-blocker stalls, unnecessary Lead Idle Guard interruptions, worker escalation pool leaks, misleading CLI argument errors, and unsafe upgrade edges.

### Added
- **Adaptive Task Replanning (`src/recovery.mjs`)**: Controller-managed `RECOVERY_PLAN` stage and `phaseherd recover replan-task <job-id>` command (plus dashboard `Replan` action). Preserves integrated tasks, review revisions, Git history, branches, SQLite checkpoints, and audit logs while letting the Strategist produce a coverage-verified recovery plan for unfinished tasks only.
- **Automatic Strategist `REPLAN` advice**: For legitimate scope or dependency conflicts (excluding protected paths, quota, permission, and environment blockers), the Strategist may return `REPLAN` bounded by `maxScopeReplansPerPhase` (default `2`, independent of review rounds).
- **Deterministic blocker & status classification** (`classifyBlocker`, `detectScopeConflict`, `summarizeRunStatus`): Distinguishes working, waiting for dependencies, quota reserve, task recovery, task replanning, verification, independent review, user authorization, and environment prerequisites. Separates `leadAttention` from `paused` / `projectBlocker`.
- **Bounded direct Lead consultation** (`leadDirectConsult`, default `true`; `leadDirectConsultMinutes`, default `20`): Grants one bounded read-only consultation turn when the user focuses Tech Lead without disabling quota enforcement, manual pause, or explicit `recover lead-consult`.
- **Recovery evidence & branch preservation**: Clean divergent worker branches are preserved under their original refs with durable `baseSwitch` intent before switching to a new candidate-based branch; dirty or unexpected branches are never reset or cleaned. Replanned worker jobs receive `recoveryEvidence` pointing to preserved commits read-only (`git show`).
- **Safe in-place `kit` upgrade migration**: When resuming a stopped v1.0.0 run under v1.0.1, the controller backs up SQLite (`before-kit-upgrade-<seq>`) and updates `s.kit` and `manifest.json` under the run lock without creating a new run or touching approved phases.
- **Regression test suites** (`tests/recovery.mjs`, `tests/recovery-engine.mjs`) covering scope-conflict detection, operator & automatic replanning, protected-path overlap rejection, real Git branch preservation, interrupted branch-switch resume, SQLite checkpoints, UTF-8/BOM Persian round-trips, v1.0.0 config compatibility, dashboard controls, and malformed CLI arguments.

### Changed
- **Protected-path overlap checks (`src/plan.mjs`)**: Uses `overlap()` instead of `scoped()` so parent directories containing protected paths are rejected during both planning and Fast Fix validation.
- **Fast Fix strictness (`src/plan.mjs`, `roles/reviewer.md`)**: Requires explicit `scopeComplete: true` on review findings; incomplete or uncertain scopes route to Strategist `PLAN`.
- **Scope vs. protected-path error reporting (`src/engine.mjs`)**: `verifyWorker` reports protected-path violations separately from ordinary out-of-scope edits, listing exact offending paths.
- **Agent escalation & reuse (`src/engine.mjs`, `src/provision.mjs`)**: Rejects `escalate-task` and blind retries on scope/dependency conflicts, prevents concurrent modifications to the same worktree (`treeAvailable`), excludes escalated agents from `maxWorkers` slot counts, and reuses idle escalated agents on the same worktree instead of accumulating duplicates.
- **CLI argument validation (`src/cli.mjs`)**: Validates all value-taking flags (`--project`, `--preset`, `--config`, `--export`, `--import`, `--import-v3`, `--target`) and `recover` actions/targets before running commands, preventing raw `ERR_INVALID_ARG_TYPE` errors such as `Received type boolean (true)`.
- **Atomic installer refresh (`install/install.ps1`, `install/install.sh`)**: Defaults to `1.0.1` and uses backup-swap when refreshing an existing identical version directory.
- **Prompt guidance** (`roles/lead.md`, `roles/strategist.md`, `roles/worker.md`, `roles/reviewer.md`): Clarified operator consultation, scope/dependency blockers, recovery evidence handling, and production route verification.
- **Windows Codex & Herdr fixes** (included from post-v1.0.0 `main`): Verified `xhigh` reasoning effort, multi-account Codex profile discovery, Windows process-tree cleanup and transient quota-timeout retry, non-JSON `pane run` handling, and `pane-created` recognition before idle guard.

## [1.0.0] — 2026-12-21

Transformed from `Herdr-Team-V3` into a reusable, provider-agnostic, open-source project.

### Added
- Per-account locking (`acquireRunLocks`) so unrelated projects on different accounts can run concurrently while shared quota accounts stay serialized.
- Review **Fast Fix** path: localized structured review findings (≤2 items with valid scopes) jump directly to a targeted fix task in `WORK` without re-running `PLAN`.
- Optional **headless OpenCode worker mode** (`workerProfiles[].mode: "headless"`) executing `opencode run --model ... --variant ...` with captured logs and real variant support.
- Deterministic first-idle retry rule before invoking the event-driven `Supervisor` (`deterministicIdleRetry`).
- Read-only candidate check detection (`src/detect-checks.mjs`) for Node.js, Python, Go, Rust, and .NET during `init`, `configure`, and `doctor` (user approval required).
- Explicit operator-approved `escalate-task` recovery action (`phaseherd recover escalate-task <job-id>`) preserving the task worktree and commit provenance.
- Incremental code-memory indexing (`refreshMemoryIncremental`) re-indexing only files changed since the previous SHA.
- Verified `buildResumeCommand()` support across Codex, Antigravity, Claude Code, and OpenCode adapters.
- Modular provider adapter interface (`src/providers/`) supporting **OpenAI Codex CLI**, **Google Antigravity CLI**, **Anthropic Claude Code**, and **OpenCode**.
- Five presets (`recommended`, `codex-opencode`, `antigravity-opencode`, `claude-opencode`, `custom`) with single-account and shared-account support.
- Dynamic OpenCode free-model catalog and variant discovery via `opencode models opencode --verbose`.
- Full CLI (`init`, `doctor`, `configure`, `start`, `status`, `pause`, `resume`, `retry`, `recover`, `dashboard`, `update`, `uninstall`, `providers`).
- Categorized environment validation (`phaseherd doctor`) with actionable remediation and optional code-memory tool detection (Universal Ctags / Serena MCP).
- Deduplicated account quota polling with explicit `strict` and `conservative` modes and telemetry classification.
- Release-ready, SHA-256 verified Windows PowerShell bootstrap installer (`install/install.ps1`) and POSIX installer (`install/install.sh`).
- Release packaging script (`scripts/package-release.mjs`), security/leak scanner (`scripts/security-scan.mjs`), and GitHub Actions CI & release workflows.
- Cross-platform mock test suite covering Windows and Linux.
- English documentation suite and default English dashboard (optional Persian RTL retained via `reportLanguage: "fa"`).

### Changed
- Separated project-local public configuration (`.phaseherd/config.json`) from external state and profile references (`%LOCALAPPDATA%\PhaseHerd\`).
- Replaced hardcoded provider names in Git commit trailers with actual configured provider metadata.
- Hardened dashboard `/state` endpoint to require `X-Local-Token` in addition to `Host` check.
- Removed all author-specific paths, private project names, and mandatory two-Codex-account assumptions.

### Preserved
- Phase-based workflow, dynamic worker allocation (1–6), DAG scheduling, isolated Git worktrees, review slicing, automated verification gates, Lead Idle Guard, event-driven Supervisor, targeted retries, SQLite WAL state, checkpoint tags/backups, and commit provenance verification.
