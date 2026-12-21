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
