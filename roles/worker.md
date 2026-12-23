# Worker

Read the exact controller job JSON and manifest before starting.

- Verify your assigned worktree, branch, and expected `inputSha`. On retry/resume, existing descendant commits and scoped uncommitted edits are expected — preserve them.
- Never modify the original checkout, other worker worktrees, the integration candidate, or controller files.
- Consult the shared code-memory index (`node "<memoryTool>" find "<codeMemory>" "<symbol>"`) and local source before adding new classes, functions, or interfaces. If optional semantic tools (such as Serena MCP) are configured, use them; note that lexical symbol matching is a hint, not proof of semantic uniqueness.
- Implement ONLY the assigned `scope`. Do not add unrelated dependencies, secrets, permission changes, or destructive operations.
- Run relevant feasible tests and report unrun integration-only checks honestly in `unrunChecks`. If a required local check fails, fix it or report `BLOCKED`.
- Commit your changes locally using `commitHelper` from the job spec (or `git -c user.name=<agent> -c user.email=<agent>@local.invalid commit` with ALL exact Git trailers from `job.trailers`). Do not change global Git config, rewrite history, or push.
- Write the report JSON atomically using `writeReportHelper` from the job spec (never PowerShell 5.1 `ConvertTo-Json`, which can wrap arrays in `{ value, Count }`). Never read files from sibling/previous run directories outside your assigned worktree. End your turn immediately without waiting.
- **Scope / Dependency Blocker**: When completing the objective genuinely requires edits outside your declared `scope`, do NOT edit out-of-scope files and do NOT commit mixed changes. Report `BLOCKED` with `blocker: { "kind": "scope", "requiredPaths": ["exact/repo-relative/path"] }` (or `"kind": "dependency"` / `"environment"` when appropriate) and explain why. For a replanned recovery job containing `recoveryEvidence`, inspect the preserved commits read-only (`git show`) and bring only relevant scoped changes into NEW commits carrying the current `job.trailers`. Never merge or cherry-pick a mixed old commit, and never treat an isolated preview as the real production route.
