# PhaseHerd

**Local-first, resilient, provider-agnostic multi-agent software development orchestrator built around [Herdr](https://herdr.dev).**

PhaseHerd lets developers run an autonomous, phase-based AI development team inside any existing Git repository using isolated Git worktrees, deterministic scheduling, independent phase reviews, commit provenance, SQLite WAL state durability, and quota protection.

> **Independent Open-Source Project**: PhaseHerd is not officially affiliated with, endorsed by, or sponsored by Herdr, OpenAI, Google, Anthropic, or OpenCode.
>
> **License**: Pending owner approval (recommended: MIT or Apache-2.0). Do not redistribute as licensed open-source software until the repository owner commits a `LICENSE` file.

---

## Why PhaseHerd?

- **Provider-agnostic**: Configure **OpenAI Codex CLI**, **Google Antigravity CLI**, or **Anthropic Claude Code** for primary roles — with **OpenCode** free models for workers. A second paid account or installing every provider is never required.
- **Deterministic orchestration**: Small phases, dependency-aware task DAGs, dynamic worker allocation (1–6), non-overlapping file scopes, and ordinary Git merges — controlled by deterministic code, not an idle LLM polling loop.
- **Lead Idle Guard**: Prevents your high-reasoning Tech Lead from burning quota waiting for other agents.
- **Independent phase gates**: Every phase undergoes independent review (with automatic slicing for large diffs) bound to an exact Git SHA before the next phase starts.
- **Resilient & local-first**: Authoritative SQLite (WAL) state outside the tracked repository, durable checkpoints, targeted retries that preserve existing work, crash recovery, and a standalone heartbeat watchdog.
- **Quota & cost protection**: 5% stop reserve / >8% dispatch buffer with deduplicated polling for shared accounts, fail-closed strict mode, explicit conservative mode for providers without percentage quota telemetry, and explicit free-model-only worker validation.
- **Zero runtime dependencies**: Pure Node.js 24+ built-ins (including `node:sqlite`). No cloud services, containers, or external frameworks.

---

## Quick Start (Windows PowerShell — Primary Platform)

### Minimum Requirements

- **Node.js 24+** (uses built-in `node:sqlite`)
- **Git** (repository with at least one baseline commit)
- **[Herdr](https://herdr.dev)** installed and running
- **[OpenCode](https://opencode.ai)** (for free-model workers)
- **At least ONE primary agent CLI**:
  - OpenAI Codex CLI (`codex`)
  - Google Antigravity CLI (`agy`)
  - Anthropic Claude Code (`claude`)

### One-Command Installation (from versioned release `v1.0.0`)

Open PowerShell inside your Git project root and run:

```powershell
# Download the versioned installer and inspect it before running (recommended):
$v = "1.0.0"
Invoke-WebRequest "https://github.com/MohamadHoseinSabour/phaseHerd/releases/download/v$v/install.ps1" -OutFile "$env:TEMP\phaseherd-install.ps1"
powershell -ExecutionPolicy Bypass -File "$env:TEMP\phaseherd-install.ps1" -Version $v
```

The installer:
1. Checks Node.js 24+, Git, Herdr, OpenCode, and primary providers (never installs system-wide software or requests admin privileges).
2. Downloads `phaseherd-1.0.0.zip` and `SHA256SUMS.txt` from the versioned GitHub release (no `gh` CLI required).
3. Verifies the archive SHA-256 checksum before extracting.
4. Installs into `%LOCALAPPDATA%\PhaseHerd\versions\1.0.0\` and adds a user-level shim (`phaseherd.cmd`).
5. Runs `phaseherd doctor` and guides you through `phaseherd init`.

> **Note**: Until `v1.0.0` is published on GitHub Releases, you can run directly from a local clone with `node bin/phaseherd.mjs <command>` or package locally with `npm run package` and pass `-ArchivePath dist/phaseherd-1.0.0.zip -ChecksumsPath dist/SHA256SUMS.txt`.

### Start a Workflow

```powershell
phaseherd doctor            # Validate environment, auth, integrations, free models
phaseherd start --check     # Dry-run preflight (creates no Herdr workspace)
phaseherd start             # Launch controller and agents in a new Herdr workspace
phaseherd dashboard         # Open localhost-only dashboard (in a separate terminal)
```

---

## CLI Commands

| Command | Description |
|---|---|
| `phaseherd init` | Create project-local configuration (`.phaseherd/config.json`) |
| `phaseherd doctor [--json]` | Audit OS, Node 24+, Git, Herdr, providers, auth, free models, optional tools |
| `phaseherd configure` | Interactive wizard, `--preset`, `--config`, `--export`, `--import`, `--import-v3` |
| `phaseherd start [--check\|--new]` | Run preflight or launch the workflow controller |
| `phaseherd status` | Print current stage, phase, quota, jobs, and command queue (JSON) |
| `phaseherd pause` | Queue a soft pause request |
| `phaseherd resume [--queue]` | Clear pause flag and resume the controller |
| `phaseherd retry <job-id>` | Queue targeted retry for an idle, unaccepted job |
| `phaseherd recover <action> [target]` | Queue `retry`, `rebind`, `verify-retry`, or `lead-consult` |
| `phaseherd dashboard` | Launch the localhost-only management dashboard |
| `phaseherd update` | Show safe upgrade plan preserving configs, DBs, worktrees, checkpoints |
| `phaseherd uninstall` | Safely remove PhaseHerd metadata (never touches source code) |
| `phaseherd providers` | Print provider adapter capability matrix (JSON) |

---

## Provider Compatibility Matrix

Verified against installed CLI help output (no invented flags or endpoints):

| Provider | Role Support | Effort Control | Model Catalog | Quota Telemetry | Herdr Integration |
|---|---|---|---|---|---|
| **OpenAI Codex CLI** | Primary (all non-worker) | `low`, `medium`, `high` (`-c model_reasoning_effort=...`) | Not listed via CLI (`null` = CLI default) | Yes (`app-server` `account/rateLimits/read`) | `codex` |
| **Google Antigravity CLI** | Primary (all non-worker) | `none`, `low`, `medium`, `high`, `xhigh`, `max` (`--effort`) | Yes (`agy models`) | Yes (`agy usage --json`) | `antigravity-cli` |
| **Anthropic Claude Code** | Primary (all non-worker) | `low`, `medium`, `high`, `xhigh`, `max` (`--effort`) | Aliases/IDs via `--model` | **No** (conservative policy required) | `claude` |
| **OpenCode** | Workers only (free models) | Variant metadata read; TUI uses `provider-default` | Yes (`opencode models opencode --verbose`) | Free-model policy (no account %) | `opencode` |

See [docs/providers.md](docs/providers.md) for full details and verified CLI capabilities.

---

## Presets

| Preset | Tech Lead | Strategist | Supervisor | Reviewer | Workers | Default Quota Policy |
|---|---|---|---|---|---|---|
| `recommended` | Codex (`gpt-01`, high) | Antigravity (medium) | Antigravity (low) | Codex (`gpt-02`, high) | OpenCode free | `strict` |
| `codex-opencode` | Codex (high) | Codex (medium) | Codex (low) | Codex (high, separate session) | OpenCode free | `strict` |
| `antigravity-opencode` | Antigravity (high) | Antigravity (medium) | Antigravity (low) | Antigravity (high, separate session) | OpenCode free | `strict` |
| `claude-opencode` | Claude Code (high) | Claude Code (medium) | Claude Code (low) | Claude Code (high, separate session) | OpenCode free | `conservative` |
| `custom` | Any primary | Any primary | Any primary | Any primary | OpenCode free | User choice |

Multiple roles may share one authenticated account while maintaining separate Herdr agent sessions and contexts. Independent review is always mandatory.

---

## Status: Implemented vs Experimental vs Unsupported

### Implemented & Mock-Tested
- Provider adapter architecture (`codex`, `antigravity`, `claude`, `opencode`)
- All 5 presets + non-interactive config, export/import (no credentials), V3 `team.json` migration
- `phaseherd doctor` with categorized statuses and actionable remediation
- Deduplicated account quota polling (5% stop / >8% dispatch, `strict` and `conservative` modes)
- Lead Idle Guard + bounded `lead-consult` window
- Deterministic workflow engine, dynamic workers, DAG scheduling, scope & provenance validation
- Review slicing, duplicate-candidate dispositioning, exact-SHA checkpoint tags, SQLite WAL backups
- Event-driven Supervisor with capped retries and escalation chain
- Localhost-only dashboard (EN default, optional FA RTL) with `Host`, `Origin`, and `X-Local-Token` checks on `/state` and `/control`
- Release packager, SHA-256 verified Windows PowerShell installer, POSIX installer script, CI/release workflows

### Experimental / Optional
- POSIX installer (`install/install.sh`) — syntax-checked in CI; Windows PowerShell is the primary supported installer
- Optional Universal Ctags JSON indexing (`codeMemory.ctags`)
- Optional external Serena MCP detection (not auto-installed or configured)
- OpenCode context-window status-line parser (best-effort visible terminal read; NOT account quota)

### Unsupported / Non-Goals
- Automatic push, deploy, publish, or merge into your main branch
- Automatic approval of agent permission prompts
- Automatic paid model fallback or account rotation to bypass limits
- Hard OS-level sandboxing of agent shells
- Live CI tests against paid provider accounts

---

## Documentation

- [Architecture & Workflow](docs/architecture.md)
- [Provider Adapters & Compatibility](docs/providers.md)
- [Configuration & Presets](docs/configuration.md)
- [Recovery & Troubleshooting](docs/recovery.md)
- [Security Model](docs/security.md)
- [Contributing](CONTRIBUTING.md)
- [Changelog](CHANGELOG.md)
