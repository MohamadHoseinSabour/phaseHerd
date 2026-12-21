# Changelog

All notable changes to PhaseHerd are documented in this file.

## [1.0.0] — Unreleased

Transformed from `Herdr-Team-V3` into a reusable, provider-agnostic, open-source project.

### Added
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
