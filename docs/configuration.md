# Configuration & Presets

PhaseHerd splits configuration into two locations:

1. **Project-local public config**: `<project>/.phaseherd/config.json` (contains zero raw credentials or tokens; safe to export/import).
2. **External local state & profile references**:
   - Windows: `%LOCALAPPDATA%\PhaseHerd\`
   - macOS: `~/Library/Application Support/PhaseHerd/`
   - Linux: `$XDG_DATA_HOME/phaseherd` (or `~/.local/share/phaseherd`)
   - Override: `PHASEHERD_HOME`

`profiles.json` inside the external root maps logical profile names (e.g., `codex:gpt-01`) to non-secret CLI directory references (`codexHome`). Raw authentication tokens are never read, copied, exported, or stored.

## Example Configurations

Ready-to-use templates live in `examples/`:
- `examples/codex-opencode.json`
- `examples/antigravity-opencode.json`
- `examples/claude-opencode.json`
- `examples/multi-provider-recommended.json`

Apply any file non-interactively:

```bash
phaseherd configure --config examples/codex-opencode.json
```

Export or import a sanitized config without credentials:

```bash
phaseherd configure --export my-team.json
phaseherd configure --import my-team.json
```

Migrate a legacy `Herdr-Team-V3/team.json`:

```bash
phaseherd configure --import-v3 /path/to/Herdr-Team-V3/team.json
```

## Verification Commands

Configure safe, shell-free executable checks (`{ "exe": "...", "args": [...] }`):

```json
{
  "verificationCommands": [
    { "exe": "node", "args": ["--test"] }
  ],
  "phaseChecks": {
    "p01": [{ "exe": "node", "args": ["--check", "src/index.js"] }]
  }
}
```

If `verificationCommands` is empty, `FINAL_VERIFY` intentionally pauses and refuses to issue final approval.

## Quota Policies

- `strict`: Every active primary provider must return reliable percentage telemetry above `stopRemainingPercent` (default `5%`) and `dispatchRemainingPercent` (default `8%`). Missing/unknown telemetry fails closed.
- `conservative`: Enforces `5%` / `8%` strictly on providers that expose percentage telemetry, and applies bounded retries + timeouts on providers that do not (such as Claude Code). Never enables paid fallback or account rotation.

## Recovery & Lead Consultation Options (v1.0.1, optional & backward-compatible)

Existing v1.0.0 `.phaseherd/config.json` files continue to validate without changes. You may optionally customize:

- `autoScopeReplan` (boolean, default `true`): Allow Strategist `REPLAN` advice to trigger a validated recovery plan for legitimate scope or dependency blockers.
- `maxScopeReplansPerPhase` (integer `1..5`, default `2`): Maximum recovery replans per phase, independent of review rounds.
- `leadDirectConsult` (boolean, default `true`): Grant one bounded read-only consultation window when the user focuses Tech Lead. Set to `false` to require explicit `recover lead-consult` windows only.
- `leadDirectConsultMinutes` (integer `1..60`, default `20`): Duration of each focus-based direct consultation turn. Quota and manual-pause gates always take precedence.

## Autonomous Lifecycle Options (v1.1.0, optional & backward-compatible)

Existing v1.0.x `.phaseherd/config.json` files continue to validate unchanged:

- `autoReconcile` (boolean, default `true`): Automatically discover, reconnect, capture session IDs, reuse bare shell panes, and restore missing Herdr agents on startup, resume, and session loss.
- `leadStrictIdleGuard` (boolean, default `false`): When `false` (default), legitimate conversations with the Tech Lead are never interrupted merely because no implementation job is assigned. Set `true` to restore the legacy aggressive Lead Idle Guard.
- `quota.onExhausted` (`"pause_all"` default | `"wait_provider"` | `"continue_independent"`):
  - `pause_all`: Pause the entire project safely when any required account reaches `stopRemainingPercent` (conservative default).
  - `wait_provider`: Interrupt and hold only agents on the exhausted provider/account while waiting for recovery.
  - `continue_independent`: Only when explicitly enabled, allow healthy authorized accounts to continue independent work while holding exhausted accounts.
- `quota.autoResume` (boolean, default `false`): When `true`, automatically resume from a quota-only pause (never from manual pause/stop) once all blocked accounts recover above `dispatchRemainingPercent`.
- `quota.providerBackoffSeconds` (integer `5..600`, default `30`): Base backoff for transient provider failures.

## Multi-Account Pool & Preview Branch Options (v1.2.0, optional & backward-compatible)

- `quota.accountPools` (object, default `{}`): Explicitly opt in to load balancing across authorized profiles of the same provider, e.g.:
  ```json
  "quota": {
    "accountPools": { "codex": ["gpt-01", "gpt-02"] },
    "loadBalanceStrategy": "highest_remaining",
    "rebalanceThresholdPercent": 15
  }
  ```
  PhaseHerd never chooses profiles outside your configured pool, never switches providers, and never interrupts active jobs or a focused Tech Lead conversation.
- `previewBranch` (string, default `"pre-main"`): Single branch where every approved phase is automatically fast-forwarded for convenient inspection and manual GitHub preview pushes. Cannot be `"main"` or `"master"`. After `COMPLETE / APPROVED`, run `phaseherd promote-main` to merge into `main`.

## Proactive Tech Lead & Review Strictness Options (v1.4.0, optional & backward-compatible)

- `proactiveLeadBriefs` (boolean, default `true`): When `true`, the controller posts deduplicated proactive Tech Lead briefings with clickable option chips into the Dashboard chat for `REVIEW_LIMIT`, `waiting_environment`, `provider_cooldown`, `phase-approved`, `quota-paused`, and `retry-limit-reached`.
- `reviewStrictness` (`"strict"` | `"balanced"` default | `"mvp"`): Controls reviewer strictness injected into `review` and `review-slice` prompts. Can also be changed live from the Dashboard or Tech Lead via `set-strictness`.
