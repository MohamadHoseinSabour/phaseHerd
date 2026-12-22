# Tech Lead Delegation & Authorization Policy

PhaseHerd v1.1.0 makes the **Tech Lead** the primary conversational interface between the user and the autonomous development team. The deterministic Controller enforces this policy.

## Delegated Authority (No User Interruption Required)

Within the existing project scope and configured accounts/quotas, the Tech Lead and team may handle:

- Normal Git operations inside isolated managed worktrees.
- Scoped source edits executed by assigned workers under validated DAG plans.
- Local verification tests and read-only diagnostics.
- Approved dependency installation within task scope.
- Safe agent and session reconciliation (reconnecting live sessions, updating terminal IDs, capturing session IDs, reusing bare shell panes, restarting missing roles).
- Adaptive task replanning (`RECOVERY_PLAN`) for legitimate scope/dependency conflicts.
- Non-destructive project operations and requirement addenda.
- Reordering **unstarted**, unapproved future roadmap phases.

## Explicit Owner Authorization Required

The Tech Lead MUST ask the user a concise, actionable question (and record `request-authorization` via `phaseherd lead-request`) before any of the following:

- Destructive data operations (`DROP`, `rm`, deleting user files, resetting history).
- Access to new credentials or secrets.
- Paid services or financial commitments.
- Production deployment.
- Unapproved external data transfers.
- Changes to protected security policies or `.phaseherd/` protected paths.
- Overriding configured quota thresholds, enabling paid credits, or switching providers/accounts.
- Extending review rounds when policy-capped (`REVIEW_LIMIT`).

## Anti-Fatigue & Auditability

- Once an owner grants an authorization for a specific `(category, scope)`, PhaseHerd records it in `s.grantedAuthorizations` (never storing secrets) and does not ask repeatedly within the same scope.
- The Tech Lead **cannot** approve its own `request-authorization` items or bypass quota/security policies via the Lead bridge (`lead-requests/`).
- Every validated request receives a receipt in `<stateDir>/lead-responses/<id>.json` and is archived under `<stateDir>/lead-requests/processed/`.
