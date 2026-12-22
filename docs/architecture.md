# Architecture

PhaseHerd uses a deterministic local Node.js controller coordinating isolated AI coding agents through [Herdr](https://herdr.dev).

## Workflow State Machine

```text
PROVISION
  -> INTRO (Tech Lead records user-approved request.json, then goes idle)
  -> ROADMAP (Strategist defines small, reviewable phases)
  -> PLAN (Strategist chooses workerCount 1..6 and dependency DAG)
  -> WORK (Controller dispatches workers in isolated Git worktrees, verifies provenance/scope, integrates via --no-ff)
  -> REVIEW_PREP (Refresh code-memory index, detect duplicate candidates, slice large diffs)
  -> REVIEW_SLICES (optional, when diff exceeds slice budget)
  -> REVIEW (Independent Reviewer validates exact phaseBase..candidate SHA + duplicate dispositions)
  -> PHASE_VERIFY (Optional user-configured phaseChecks, Git tag, SQLite VACUUM INTO checkpoint)
  -> NEXT (loops to PLAN for next phase, or advances to FINAL_VERIFY)
  -> FINAL_VERIFY (Runs user-configured verificationCommands without shell)
  -> FINAL / BLOCKED (Tech Lead writes final-report.html from final.json)
  -> COMPLETE
```

## Key Guarantees

- **Lead Idle Guard**: Once `request.json` is persisted, the controller sends a soft interrupt (`esc`) if the Tech Lead remains `working` outside an explicit escalation, final report, or operator-authorized `lead-consult` window.
- **Event-Driven Supervisor**: Invoked only when a primary job is idle without report, blocked past grace period, timed out, or returns invalid evidence. Decisions are capped (`RETRY`, `WAIT`, `ESCALATE`, `MANUAL`).
- **Authoritative SQLite State**: `state.sqlite` runs with `journal_mode=WAL` and `synchronous=FULL`. `controller.json` and `manifest.json` are read-only projections.
- **Intent-Before-Action**: Dispatch and merge intents are persisted atomically before executing side effects. Attempt-specific job/report paths prevent late responses from contaminating retries.
- **Commit Provenance**: Every worker commit is checked for exact Git author, branch ancestry, clean worktree, allowed scope, and trailers (`Agent`, `Provider`, `Model`, `Reasoning-Effort`, `Phase`, `Task`, `Attempt`). Note: trailers record the *configured* model/effort, not cryptographic provider attestation.
- **No Destructive Automation**: Never executes `git reset --hard`, force push, `git clean`, or automatic merge into the user's main branch.
- **Adaptive Scope Recovery (`RECOVERY_PLAN`)**: On legitimate scope or dependency conflicts, PhaseHerd replans only the unfinished batch from the exact current candidate SHA instead of widening an existing job's authority. It persists a SQLite checkpoint, recovery intent, preserved commit evidence, and coverage-validated dependency DAG. Already-integrated tasks, review revisions, and protected paths remain intact; new scoped commits carry current job trailers and still require independent review.
- **Automatic Session Reconciliation (`src/reconcile.mjs`)**: On startup, resume, and missing-session detection, the controller reconciles logical team roles against Herdr workspaces, panes, `agent_session` IDs, terminal IDs, provider profiles, and worktrees — reconnecting live sessions whose terminal ID changed or name dropped, reusing bare shell panes without creating duplicate tabs, recreating wiped workspaces when safe, and preventing duplicate active agents on the same worktree.
- **Validated Tech Lead Bridge (`src/lead-bridge.mjs`)**: The Tech Lead serves as the primary conversational interface without unrestricted controller/SQLite access. It reads sanitized `<stateDir>/team-status.json` snapshots and submits allowlisted requests via `phaseherd lead-request` or `<stateDir>/lead-requests/*.json`. See [delegation.md](./delegation.md).
- **12-State Operational Lifecycle (`summarizeOperationalState`)**: Clearly distinguishes `running`, `pausing`, `paused`, `stopping`, `stopped`, `restoring_agents`, `waiting_quota`, `waiting_provider`, `recovering_failure`, `waiting_authorization`, `reviewing`, and `completed` (`APPROVED` only).
