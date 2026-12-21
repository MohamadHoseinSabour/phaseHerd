# Provider Adapters & Capabilities

PhaseHerd separates **agent roles** (`lead`, `strategist`, `supervisor`, `reviewer`, `worker`) from **provider adapters** (`src/providers/*.mjs`).

## Adapter Contract

Every adapter implements:
- `id`, `displayName`, `herdrAgentName`, `herdrIntegrationKey`, `isPrimary`
- `capabilities` metadata (`modelsList`, `reasoningEffort`, `supportedEfforts`, `quotaTelemetry`, `quotaType`, `contextWindow`, `profileIsolation`)
- `detectInstallation(env)` / `detectVersion(env)`
- `checkAuth(profile, env)` (never reads or copies raw tokens)
- `listModels(profile, env)`
- `resolveReasoningEffort(requested, modelInfo)` (falls back honestly to `provider-default`)
- `buildLaunchCommand({ model, effort, variant, profile })`
- `buildProfileEnv(profile)`
- `accountKey(profile)` (enables deduplicated quota polling for shared accounts)
- `readQuota(profile, env)`
- `checkIntegration(profile, env)`
- `formatError(err)`

## Verified Provider Details

### OpenAI Codex CLI (`codex`)
- **Auth check**: `codex login status` (with `CODEX_HOME` if configured).
- **Effort flag**: `-c model_reasoning_effort=<low|medium|high|xhigh>`.
- **Quota telemetry**: `codex app-server` JSON-RPC `account/rateLimits/read` (`account_quota`).
- **Multi-profile**: Supported via separate `CODEX_HOME` directories registered in `%LOCALAPPDATA%\PhaseHerd\profiles.json`.
- **Limitations**: No universal `models` listing subcommand; leave `model: null` for CLI default or set an explicit model ID.

### Google Antigravity CLI (`antigravity`)
- **Auth check**: `agy usage --json` returning `status: "SUCCESS"`.
- **Models**: `agy models`.
- **Effort flag**: `--effort <none|low|medium|high|xhigh|max>`.
- **Quota telemetry**: `agy usage --json` (`account_quota`).
- **AI Credits safety**: Requires manual confirmation (`quota.agyCreditsDisabledConfirmed: true`) after disabling "Use AI Credits" via `/config` in `agy`.

### Anthropic Claude Code (`claude`)
- **Auth check**: `claude auth status` (JSON `loggedIn`, `authMethod`, `apiProvider` — no tokens).
- **Effort flag**: `--effort <low|medium|high|xhigh|max>`.
- **Quota telemetry**: Unsupported (`unknown`). Requires `quota.policy: "conservative"`; strict mode blocks dispatch.

### OpenCode (`opencode`)
- **Role**: Workers only (explicit free models).
- **Models & cost verification**: `opencode models opencode --verbose` checks `cost.input === 0 && cost.output === 0` and reads supported `variants`. Falls back to explicit `-free` / `big-pickle` ID check when verbose metadata is unavailable.
- **Interactive effort**: OpenCode top-level TUI `--help` does not advertise `--variant`, so PhaseHerd launches with `--model <provider/model>` and records `provider-default` honestly.
- **Quota telemetry**: `free_model` (no account percentage quota; protected via explicit free-model-only policy and job timeouts).
- **Context window**: Best-effort status-line parsing (`context_window`), clearly separated from provider quota.
