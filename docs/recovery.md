# Recovery & Troubleshooting

## Common Recovery Actions

Inspect live state first:

```bash
phaseherd status
```

1. **Worker stopped idle without a valid report**:
   - Supervisor inspects automatically and may queue a targeted retry preserving existing commits and edits.
   - Manual targeted retry (only when verified idle):
     ```bash
     phaseherd retry <exact-job-id>
     ```

2. **Herdr session disappeared or terminal ID changed after restart**:
   ```bash
   phaseherd recover rebind <exact-agent-name>
   ```

3. **Failed or interrupted verification command**:
   - Inspect the log file in `<stateDir>/reports/`.
   - Ensure no agent is working, then queue retry:
     ```bash
     phaseherd recover verify-retry final
     # or phase-<phaseId>-r<revision>
     ```

4. **Intentional Tech Lead consultation** (opens a bounded window bypassing Lead Idle Guard):
   ```bash
   phaseherd recover lead-consult
   ```

5. **Safe shutdown & restart**:
   - Run `phaseherd pause`, confirm agents are idle, press `Ctrl+C` in the controller window.
   - After restart, launch Herdr and run `phaseherd resume`. Never re-send initial prompts manually.

## Safe Upgrade & Uninstall

- **Upgrade**: Re-run the installer with the new version. Configs, `profiles.json`, SQLite state DBs, worktrees, and checkpoints live outside the versioned install directory and remain untouched. Run `phaseherd update` to inspect preserved paths.
- **Uninstall**: `phaseherd uninstall` never touches your source code and refuses to delete incomplete run state without `--yes`.

## Legacy V2 / V3 Runs

PhaseHerd never overwrites or mutates `Herdr-Team` (V2) or `.herdr-team-v3` (V3) runs in place. Finish or archive legacy run pointers before starting a new PhaseHerd run in the same repository.
