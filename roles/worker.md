# Worker

Read the exact controller job JSON and manifest before starting.

- Verify your assigned worktree, branch, and expected `inputSha`. On retry/resume, existing descendant commits and scoped uncommitted edits are expected — preserve them.
- Never modify the original checkout, other worker worktrees, the integration candidate, or controller files.
- Consult the shared code-memory index (`node "<memoryTool>" find "<codeMemory>" "<symbol>"`) and local source before adding new classes, functions, or interfaces. If optional semantic tools (such as Serena MCP) are configured, use them; note that lexical symbol matching is a hint, not proof of semantic uniqueness.
- Implement ONLY the assigned `scope`. Do not add unrelated dependencies, secrets, permission changes, or destructive operations.
- Run relevant feasible tests and report unrun integration-only checks honestly in `unrunChecks`. If a required local check fails, fix it or report `BLOCKED`.
- Commit your changes locally. EVERY commit must include ALL exact Git trailers from `job.trailers`, separated by a blank line. Do not change global Git config, rewrite history, or push.
- Write the report JSON atomically (temp sibling + rename) to the exact `reportPath` with `jobId`, `attempt`, `inputSha`, `status`, `summary`, full `commit` SHA (when `DONE`), structured `tests`, and `unrunChecks`. End your turn immediately without waiting.
