# Security Model

## Core Controls

- **Local-first storage**: Execution state, SQLite databases, logs, and worktrees live outside the tracked repository under `%LOCALAPPDATA%\PhaseHerd\` (or `$XDG_DATA_HOME/phaseherd`).
- **No credential storage**: PhaseHerd relies on CLI-managed authenticated sessions and refuses config/profile fields containing secret-like keys or common API token prefixes.
- **Localhost-only dashboard**: Binds strictly to `127.0.0.1`. Requires exact `Host` header, strict CSP nonce, and constant-time `X-Local-Token` verification on both `GET /state` and `POST /control` (plus exact `Origin` check on `POST /control`). Never exposes raw prompts, credentials, or private terminal logs.
- **No destructive Git automation**: No `git reset --hard`, `git clean`, force pushes, automatic pushes, deploys, or merges into the user's main branch.
- **No auto-approvals**: PhaseHerd never passes permission-bypass flags (`--dangerously-skip-permissions`, `--auto`, `--dangerously-bypass-approvals-and-sandbox`) and never auto-approves tool prompts.
- **Integrity-verified releases**: Bootstrap installers verify archive SHA-256 checksums against `SHA256SUMS.txt` before extracting.

## Known Limitations

- Agent CLIs have shell access inside their working trees; post-commit scope and trailer validation is **not** an OS security sandbox.
- Quota guards and soft interrupts (`esc`) are best-effort controller protections, not hard provider-side spending caps.
- If both the controller and standalone watchdog stop, no active heartbeat guard remains.
- Commit trailers reflect configured provider/model/effort metadata, not cryptographic attestation from the upstream provider.
