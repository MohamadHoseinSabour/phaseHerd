# Changelog

All notable changes to PhaseHerd are documented in this file.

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
