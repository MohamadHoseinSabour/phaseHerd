import fs from 'node:fs';
import path from 'node:path';
import { git, normalizePathCmp, sleep } from './core.mjs';
import {
  captureSessionId,
  extractSessionId,
  herdrCall,
  herdrExec,
  isShellPane,
  listAgents,
  listPanes,
  listWorkspaces,
  liveFor,
  ready,
  sameCwd,
} from './herdr.mjs';
import { ensureTree, projection, resumeCommandOrDefault } from './provision.mjs';

export const MAX_AUTO_RESTARTS = 3;
const BACKOFF_MS = [15000, 30000, 60000, 120000];

const sameWorktree = (a, b) =>
  Boolean(a?.cwd && b?.cwd && normalizePathCmp(a.cwd) === normalizePathCmp(b.cwd));

// Verify ownership without hijacking another logical agent's pane or worktree.
export function matchAgentCandidate(a, agentsList, claimedPaneIds = new Set(), allAgents = []) {
  if (!a || a.mode === 'headless') return null;

  // 1. Exact live match (healthy binding).
  const exact = liveFor(a, agentsList);
  if (exact && !claimedPaneIds.has(exact.pane_id)) {
    return { entry: exact, reason: 'exact', needsRebind: false };
  }

  // 2. Exact unique agent name + expected provider type (terminal ID or pane changed).
  const byName = agentsList.find(
    (l) => !claimedPaneIds.has(l.pane_id) && l.name === a.name && l.agent === a.expected
  );
  if (byName) {
    if (!byName.cwd || !a.cwd || sameCwd(byName.cwd, a.cwd)) {
      return { entry: byName, reason: 'name_match', needsRebind: true };
    }
  }

  // 3. Exact persisted provider session ID + expected agent type.
  if (a.sessionId) {
    const bySession = agentsList.find(
      (l) => !claimedPaneIds.has(l.pane_id) && l.agent === a.expected && extractSessionId(l) === a.sessionId
    );
    if (bySession && (!bySession.cwd || !a.cwd || sameCwd(bySession.cwd, a.cwd))) {
      return { entry: bySession, reason: 'session_id_match', needsRebind: true };
    }
  }

  // 4. Same paneId + expected agent + matching cwd (fixes Herdr restart losing name & changing terminal_id).
  if (a.paneId) {
    const byPane = agentsList.find(
      (l) =>
        !claimedPaneIds.has(l.pane_id) &&
        l.pane_id === a.paneId &&
        l.agent === a.expected &&
        (!l.cwd || !a.cwd || sameCwd(l.cwd, a.cwd)) &&
        (!l.name || l.name === a.name)
    );
    if (byPane) {
      return { entry: byPane, reason: 'pane_cwd_match', needsRebind: true };
    }
  }

  // 5. Unique cwd + expected agent when cwd is NOT shared with another unmatched agent of same expected type.
  if (a.cwd) {
    const cwdPeers = allAgents.filter(
      (other) => other.name !== a.name && other.expected === a.expected && sameWorktree(a, other)
    );
    if (cwdPeers.length === 0) {
      const byCwd = agentsList.filter(
        (l) =>
          !claimedPaneIds.has(l.pane_id) &&
          l.agent === a.expected &&
          sameCwd(l.cwd, a.cwd) &&
          (!l.name || l.name === a.name)
      );
      if (byCwd.length === 1) {
        return { entry: byCwd[0], reason: 'unique_cwd_match', needsRebind: true };
      }
    }
  }

  return null;
}

async function renameWithRetry(paneId, newName, retries = 4, delayMs = 600) {
  let lastErr;
  for (let i = 0; i < retries; i++) {
    try {
      return herdrExec('agent', 'rename', paneId, newName);
    } catch (e) {
      lastErr = e;
      await sleep(delayMs);
    }
  }
  throw lastErr;
}

function buildEnvFlags(s, a) {
  const envFlags = [
    '--env', `PHASEHERD_MANIFEST=${path.join(s.stateDir, 'manifest.json')}`,
    '--env', 'PYTHONUTF8=1',
    '--env', 'PYTHONIOENCODING=utf-8',
    '--env', 'LANG=en_US.UTF-8',
  ];
  for (const [k, v] of Object.entries(a.profileEnv || {})) {
    if (v != null && String(v).length > 0) envFlags.push('--env', `${k}=${v}`);
  }
  if (a.assignedProfile) envFlags.push('--env', `PHASEHERD_WORKER_PROFILE=${a.assignedProfile}`);
  if (a.role === 'worker' || a.role === 'strategist') {
    envFlags.push(
      '--env', `GIT_AUTHOR_NAME=${a.name}`,
      '--env', `GIT_AUTHOR_EMAIL=${a.name}@local.invalid`,
      '--env', `GIT_COMMITTER_NAME=${a.name}`,
      '--env', `GIT_COMMITTER_EMAIL=${a.name}@local.invalid`
    );
  }
  return envFlags;
}

function buildProfilePrefix(s, a) {
  const env = {
    PHASEHERD_MANIFEST: path.join(s.stateDir, 'manifest.json'),
    PYTHONUTF8: '1',
    PYTHONIOENCODING: 'utf-8',
    LANG: 'en_US.UTF-8',
    ...(a.profileEnv || {}),
  };
  if (a.assignedProfile) env.PHASEHERD_WORKER_PROFILE = a.assignedProfile;
  if (a.role === 'worker' || a.role === 'strategist') {
    env.GIT_AUTHOR_NAME = a.name;
    env.GIT_AUTHOR_EMAIL = `${a.name}@local.invalid`;
    env.GIT_COMMITTER_NAME = a.name;
    env.GIT_COMMITTER_EMAIL = `${a.name}@local.invalid`;
  }
  const entries = Object.entries(env).filter(([, v]) => v != null && String(v).length > 0);
  if (!entries.length) return '';
  if (process.platform === 'win32') {
    // Windows PowerShell pane shell: set env vars cleanly before running the agent CLI.
    return entries.map(([k, v]) => `$env:${k}='${String(v).replace(/'/g, "''")}'; `).join('');
  }
  return entries.map(([k, v]) => `${k}='${String(v).replace(/'/g, "'\\''")}' `).join('');
}

function hasActiveJob(s, agentName) {
  return Object.values(s.jobs || {}).some(
    (j) => j.agent === agentName && ['pending', 'intent', 'sent'].includes(j.status) && j.kind !== 'intro'
  );
}

function worktreeOccupied(s, a, agentsList) {
  return (s.agents || []).some((other) => {
    if (other.name === a.name) return false;
    if (!sameWorktree(a, other)) return false;
    if (hasActiveJob(s, other.name)) return true;
    const l = liveFor(other, agentsList);
    return Boolean(l && ['working', 'blocked'].includes(l.agent_status));
  });
}

function shouldEnsureAgentWorktree(a) {
  return a.role === 'worker' && a.branch && a.cwd;
}

function worktreeHealthy(a) {
  if (!a.cwd || !fs.existsSync(a.cwd)) return false;
  if (!a.branch) return true;
  try {
    return git(a.cwd, 'rev-parse', '--is-inside-work-tree') === 'true' &&
      git(a.cwd, 'branch', '--show-current') === a.branch;
  } catch {
    return false;
  }
}

function chooseReusableShellPane(a, panes, claimedPaneIds, allAgents) {
  if (!Array.isArray(panes) || !panes.length) return null;
  // Prefer the agent's own previous pane if it is now an idle bare shell with matching cwd.
  if (a.paneId) {
    const own = panes.find(
      (p) =>
        p.pane_id === a.paneId &&
        !claimedPaneIds.has(p.pane_id) &&
        isShellPane(p) &&
        (!p.cwd || !a.cwd || sameCwd(p.cwd, a.cwd))
    );
    if (own) return own;
  }
  // Never reuse a shell pane whose cwd matches a different logical agent sharing the same paneId.
  const otherPaneIds = new Set(allAgents.filter((x) => x.name !== a.name && x.paneId).map((x) => x.paneId));
  return panes.find(
    (p) =>
      !claimedPaneIds.has(p.pane_id) &&
      !otherPaneIds.has(p.pane_id) &&
      isShellPane(p) &&
      a.cwd &&
      sameCwd(p.cwd, a.cwd)
  ) || null;
}

async function waitForRecognition(a, expectedPaneId, pollAttempts, pollDelayMs, verifySettleMs = 0) {
  for (let i = 0; i < pollAttempts; i++) {
    const ls = listAgents();
    const l = ls.find((x) => x.pane_id === expectedPaneId && x.agent === a.expected);
    if (l?.terminal_id) {
      // Confirm the process did not immediately exit (e.g. "No saved session found with ID ...").
      if (verifySettleMs > 0) {
        await sleep(verifySettleMs);
        const recheck = listAgents().find((x) => x.pane_id === expectedPaneId && x.agent === a.expected);
        if (!recheck?.terminal_id) return null;
        if (recheck.name !== a.name) await renameWithRetry(expectedPaneId, a.name, 4, Math.min(pollDelayMs, 750));
        a.paneId = expectedPaneId;
        a.terminalId = recheck.terminal_id;
        if (recheck.tab_id) a.tabId = recheck.tab_id;
        captureSessionId(a, recheck);
        a.provision = 'started';
        a.liveStatus = recheck.agent_status || 'idle';
        a.liveStatusAt = Date.now();
        a.reconcileAttempts = 0;
        a.reconcileNextAt = 0;
        a.lastReconcileError = null;
        delete a.reprofilePending;
        return recheck;
      }
      if (l.name !== a.name) await renameWithRetry(expectedPaneId, a.name, 4, Math.min(pollDelayMs, 750));
      a.paneId = expectedPaneId;
      a.terminalId = l.terminal_id;
      if (l.tab_id) a.tabId = l.tab_id;
      captureSessionId(a, l);
      a.provision = 'started';
      a.liveStatus = l.agent_status || 'idle';
      a.liveStatusAt = Date.now();
      a.reconcileAttempts = 0;
      a.reconcileNextAt = 0;
      a.lastReconcileError = null;
      delete a.reprofilePending;
      return l;
    }
    if (i + 1 < pollAttempts) await sleep(pollDelayMs);
  }
  return null;
}

/**
 * Reconcile logical team configuration against live Herdr workspaces, panes,
 * agent sessions, identities, and assigned Git worktrees.
 *
 * Safe & idempotent:
 * - Never replaces a healthy or working/blocked agent session.
 * - Never creates duplicate active agents on the same worktree.
 * - Reuses existing idle shell panes before spawning new tabs.
 * - Captures sessionId when reported by Herdr for session-preserving resume.
 * - Uses bounded exponential backoff if startup fails (e.g. auth/trust prompt).
 */
export async function reconcileTeam(s, cfg, save, {
  allowRestart = true,
  force = false,
  rolesOnly = false,
  targetAgents = null,
  pollAttempts = 20,
  pollDelayMs = 1000,
  now = Date.now(),
} = {}) {
  const report = {
    startedAt: now,
    workspaceRecreated: false,
    reconnected: [],
    restarted: [],
    reusedPanes: [],
    createdPanes: [],
    deferred: [],
    failed: [],
    retired: [],
    healthy: [],
  };

  let workspaces = listWorkspaces();
  if (s.workspaceId && Array.isArray(workspaces) && !workspaces.some((w) => w.workspace_id === s.workspaceId)) {
    const oldWs = s.workspaceId;
    s.workspaceId = null;
    report.workspaceRecreated = true;
    save('workspace-missing-detected', { previousWorkspaceId: oldWs });
  }

  let agentsList = listAgents();
  let panes = s.workspaceId ? listPanes(s.workspaceId) : [];

  const claimedPaneIds = new Set();
  const candidates = (s.agents || []).filter((a) => {
    if (a.mode === 'headless') return false;
    if (rolesOnly && a.role === 'worker') return false;
    if (targetAgents && !targetAgents.includes(a.name)) return false;
    return true;
  });

  // Pass 1: Match and reconnect ALL existing healthy or renamed/rebound live agents first.
  const unmatched = [];
  for (const a of candidates) {
    if (a.provision === 'retired' && !hasActiveJob(s, a.name)) continue;
    const match = matchAgentCandidate(a, agentsList, claimedPaneIds, s.agents || []);
    if (match) {
      claimedPaneIds.add(match.entry.pane_id);
      const l = match.entry;
      const sidChanged = captureSessionId(a, l);
      const prevPane = a.paneId;
      const prevTerm = a.terminalId;
      const prevProvision = a.provision;
      let changed = sidChanged;

      if (match.needsRebind || a.paneId !== l.pane_id || a.terminalId !== l.terminal_id || a.provision !== 'started') {
        if (l.name !== a.name) {
          try {
            await renameWithRetry(l.pane_id, a.name, 4, 500);
          } catch (e) {
            report.failed.push({ agent: a.name, error: `rename failed: ${e.message}` });
            continue;
          }
        }
        a.paneId = l.pane_id;
        a.terminalId = l.terminal_id;
        if (l.tab_id) a.tabId = l.tab_id;
        a.provision = 'started';
        a.reconcileAttempts = 0;
        a.reconcileNextAt = 0;
        a.lastReconcileError = null;
        delete a.reprofilePending;
        changed = true;
        report.reconnected.push({
          agent: a.name,
          reason: match.reason,
          paneId: l.pane_id,
          previousPaneId: prevPane,
          terminalId: l.terminal_id,
          previousTerminalId: prevTerm,
          sessionId: a.sessionId || null,
          status: l.agent_status,
        });
        save('agent-reconciled', {
          agent: a.name,
          reason: match.reason,
          paneId: l.pane_id,
          previousPaneId: prevPane,
          terminalId: l.terminal_id,
          previousTerminalId: prevTerm,
          previousProvision: prevProvision,
          sessionId: a.sessionId || null,
        });
      } else {
        report.healthy.push(a.name);
        if (a.reconcileAttempts || a.lastReconcileError) {
          a.reconcileAttempts = 0;
          a.reconcileNextAt = 0;
          a.lastReconcileError = null;
          changed = true;
        }
      }
      if (a.liveStatus !== l.agent_status) {
        a.liveStatus = l.agent_status;
        a.liveStatusAt = Date.now();
        changed = true;
      }
      if (changed && match.reason === 'exact') {
        save('agent-session-synced', { agent: a.name, sessionId: a.sessionId || null, status: l.agent_status });
      }
      continue;
    }
    unmatched.push(a);
  }

  if (!allowRestart || unmatched.length === 0) {
    if (report.reconnected.length) projection(s);
    s.lastReconcile = summarizeReconcile(report);
    return report;
  }

  // Pass 2: Restore missing agents safely (lead first so workspace is recreated if missing).
  unmatched.sort((x, y) => {
    const rank = (a) => (a.role === 'lead' ? 0 : a.role === 'strategist' ? 1 : a.role === 'reviewer' ? 2 : a.role === 'supervisor' ? 3 : 4);
    return rank(x) - rank(y);
  });

  // Ensure shared integration/supervisor worktrees exist before starting primary roles.
  if (s.candidatePath && s.candidateBranch && !fs.existsSync(s.candidatePath)) {
    try { ensureTree(s, { cwd: s.candidatePath, branch: s.candidateBranch }, save); } catch {}
  }
  if (s.supervisorPath && s.supervisorBranch && !fs.existsSync(s.supervisorPath)) {
    try { ensureTree(s, { cwd: s.supervisorPath, branch: s.supervisorBranch }, save); } catch {}
  }

  for (const a of unmatched) {
    // Retire unused escalated workers instead of wasting sessions/quota restarting them.
    if (a.escalatedFrom && !hasActiveJob(s, a.name)) {
      if (a.provision !== 'retired') {
        a.provision = 'retired';
        a.liveStatus = 'retired';
        a.liveStatusAt = Date.now();
        save('escalation-agent-retired', { agent: a.name, reason: 'missing and no active job' });
      }
      report.retired.push(a.name);
      continue;
    }

    // Never create duplicate active agents against the same worktree.
    if (a.role === 'worker' && worktreeOccupied(s, a, agentsList)) {
      report.deferred.push({ agent: a.name, reason: 'worktree occupied by another active agent' });
      continue;
    }

    // Respect bounded backoff unless forced (e.g. explicit resume/recover-agents).
    if (!force) {
      const attempts = a.reconcileAttempts || 0;
      if (attempts >= MAX_AUTO_RESTARTS) {
        report.deferred.push({ agent: a.name, reason: `max auto-restarts (${MAX_AUTO_RESTARTS}) reached; waiting for auth/user or manual resume` });
        continue;
      }
      if (a.reconcileNextAt && now < a.reconcileNextAt) {
        report.deferred.push({ agent: a.name, reason: 'reconcile backoff active' });
        continue;
      }
    }

    // Ensure assigned worktree exists and matches expected branch.
    if (shouldEnsureAgentWorktree(a)) {
      try {
        if (!fs.existsSync(a.cwd)) {
          ensureTree(s, a, save);
        } else if (!worktreeHealthy(a)) {
          report.failed.push({ agent: a.name, error: `unexpected worktree state at ${a.cwd}` });
          continue;
        }
      } catch (e) {
        report.failed.push({ agent: a.name, error: e.message });
        continue;
      }
    } else if (a.cwd && !fs.existsSync(a.cwd)) {
      report.failed.push({ agent: a.name, error: `missing cwd ${a.cwd}` });
      continue;
    }

    // Try reusing an existing idle bare shell pane in the same workspace before creating a new tab.
    if (s.workspaceId && panes.length === 0) panes = listPanes(s.workspaceId);
    const reusable = s.workspaceId ? chooseReusableShellPane(a, panes, claimedPaneIds, s.agents || []) : null;

    // Preserve previous paneId if an agent existed there; if another pane holds a non-idle live process, skip it.
    let targetPaneId = null;
    let reused = false;

    try {
      if (reusable) {
        targetPaneId = reusable.pane_id;
        claimedPaneIds.add(targetPaneId);
        reused = true;
        a.paneId = targetPaneId;
        a.tabId = reusable.tab_id || a.tabId;
        a.terminalId = null;
        a.provision = 'pane-created';
        save('agent-pane-reused', { agent: a.name, paneId: targetPaneId });
        const cmd = `${buildProfilePrefix(s, a)}${resumeCommandOrDefault(a)}`;
        herdrExec('pane', 'run', targetPaneId, cmd);
        report.reusedPanes.push({ agent: a.name, paneId: targetPaneId });
      } else {
        const envFlags = buildEnvFlags(s, a);
        a.provision = 'intent';
        a.paneId = null;
        a.terminalId = null;
        save('pane-create-intent', { agent: a.name, autoReconcile: true });
        let r;
        if (!s.workspaceId && a.role === 'lead') {
          r = herdrCall('workspace', 'create', '--cwd', a.cwd, '--label', `${path.basename(s.project)} ${s.runId}`, ...envFlags, '--focus');
          s.workspaceId = r.workspace.workspace_id;
          try { herdrExec('tab', 'rename', r.tab.tab_id, a.label); } catch {}
          panes = listPanes(s.workspaceId);
        } else {
          if (!s.workspaceId) {
            // If lead hasn't been created yet (e.g. partial filter), create workspace now.
            r = herdrCall('workspace', 'create', '--cwd', a.cwd, '--label', `${path.basename(s.project)} ${s.runId}`, ...envFlags, '--no-focus');
            s.workspaceId = r.workspace.workspace_id;
            try { herdrExec('tab', 'rename', r.tab.tab_id, a.label); } catch {}
            panes = listPanes(s.workspaceId);
          } else {
            r = herdrCall('tab', 'create', '--workspace', s.workspaceId, '--cwd', a.cwd, '--label', a.label, ...envFlags, '--no-focus');
          }
        }
        targetPaneId = r.root_pane.pane_id;
        claimedPaneIds.add(targetPaneId);
        a.paneId = targetPaneId;
        a.tabId = r.tab.tab_id;
        a.provision = 'pane-created';
        save('pane-created', { agent: a.name, pane: targetPaneId, autoReconcile: true });
        herdrExec('pane', 'run', targetPaneId, resumeCommandOrDefault(a));
        report.createdPanes.push({ agent: a.name, paneId: targetPaneId });
      }

      projection(s);
      // Verify restarted CLI stays alive (catches instant exits from stale/cross-account sessionIds).
      const usedSessionId = Boolean(a.sessionId);
      const recognized = await waitForRecognition(a, targetPaneId, pollAttempts, pollDelayMs, usedSessionId ? Math.min(pollDelayMs * 2, 2000) : 0);
      if (recognized) {
        report.restarted.push({
          agent: a.name,
          paneId: targetPaneId,
          terminalId: recognized.terminal_id,
          sessionId: a.sessionId || null,
          reused,
        });
        save('agent-restored', {
          agent: a.name,
          paneId: targetPaneId,
          terminalId: recognized.terminal_id,
          sessionId: a.sessionId || null,
          reused,
        });
        projection(s);
      } else {
        // If resuming a persisted sessionId failed (e.g. deleted or belongs to another account profile),
        // retire that stale sessionId AND immediately retry fresh in the same pane when possible.
        if (a.sessionId) {
          a.retiredSessionIds = [...new Set([...(a.retiredSessionIds || []), a.sessionId])].slice(-10);
          const staleSid = a.sessionId;
          delete a.sessionId;
          save('agent-stale-session-cleared', { agent: a.name, staleSessionId: staleSid });
          if (reused) {
            try {
              const freshCmd = `${buildProfilePrefix(s, a)}${a.command}`;
              herdrExec('pane', 'run', targetPaneId, freshCmd);
              const freshRec = await waitForRecognition(a, targetPaneId, pollAttempts, pollDelayMs, 0);
              if (freshRec) {
                report.restarted.push({ agent: a.name, paneId: targetPaneId, terminalId: freshRec.terminal_id, sessionId: a.sessionId || null, reused, freshFallback: true });
                save('agent-restored', { agent: a.name, paneId: targetPaneId, terminalId: freshRec.terminal_id, sessionId: a.sessionId || null, reused, freshFallback: true });
                projection(s);
                agentsList = listAgents();
                continue;
              }
            } catch {}
          }
        }
        a.reconcileAttempts = (a.reconcileAttempts || 0) + 1;
        a.reconcileNextAt = Date.now() + BACKOFF_MS[Math.min(a.reconcileAttempts - 1, BACKOFF_MS.length - 1)];
        a.lastReconcileError = 'Agent did not register with Herdr before timeout (check trust/auth prompt)';
        save('agent-restore-pending', { agent: a.name, paneId: targetPaneId, attempts: a.reconcileAttempts });
        report.failed.push({ agent: a.name, paneId: targetPaneId, error: a.lastReconcileError });
      }
      agentsList = listAgents();
    } catch (e) {
      a.reconcileAttempts = (a.reconcileAttempts || 0) + 1;
      a.reconcileNextAt = Date.now() + BACKOFF_MS[Math.min(a.reconcileAttempts - 1, BACKOFF_MS.length - 1)];
      a.lastReconcileError = e.message;
      save('agent-restore-failed', { agent: a.name, error: e.message, attempts: a.reconcileAttempts });
      report.failed.push({ agent: a.name, error: e.message });
    }
  }

  s.lastReconcile = summarizeReconcile(report);
  projection(s);
  return report;
}

export function summarizeReconcile(report) {
  return {
    at: new Date().toISOString(),
    workspaceRecreated: Boolean(report.workspaceRecreated),
    healthy: report.healthy.length,
    reconnected: report.reconnected.length,
    restarted: report.restarted.length,
    reusedPanes: report.reusedPanes.length,
    createdPanes: report.createdPanes.length,
    retired: report.retired.length,
    deferred: report.deferred.map((x) => x.agent),
    failed: report.failed.map((x) => ({ agent: x.agent, error: x.error })),
  };
}

export function resetReconcileBackoff(s) {
  for (const a of s.agents || []) {
    if (a.reconcileAttempts || a.reconcileNextAt || a.lastReconcileError) {
      a.reconcileAttempts = 0;
      a.reconcileNextAt = 0;
      a.lastReconcileError = null;
    }
  }
}

/**
 * Safely switch an idle agent to another authorized account profile inside the same provider pool.
 * Clears sessionId (sessions are per-account) and updates profileEnv + manifest + pane cleanly.
 */
export async function switchAgentAccount(s, a, choice, adapter, save, {
  pollAttempts = 15,
  pollDelayMs = 1000,
  settleMs = 2500,
  restartInPane = true,
} = {}) {
  const prev = {
    profileId: a.profileId,
    accountKey: a.accountKey,
    sessionId: a.sessionId || null,
  };
  a.profileId = choice.profileId;
  a.accountKey = choice.accountKey;
  a.profileEnv = adapter.buildProfileEnv(choice.profile);
  const baseLabel = String(a.label || a.role).replace(/\s*\([^)]*\)\s*$/, '');
  a.label = `${baseLabel} (${adapter.displayName}${choice.profileId && choice.profileId !== 'default' ? `:${choice.profileId}` : ''})`;
  // Provider session IDs belong to their original account; never resume cross-account
  // or re-capture a stale sessionId still attached to the Herdr pane metadata.
  if (prev.sessionId) {
    a.retiredSessionIds = [...new Set([...(a.retiredSessionIds || []), prev.sessionId])].slice(-10);
  }
  delete a.sessionId;

  s.accountSwitchHistory ??= [];
  s.accountSwitchHistory.push({
    at: new Date().toISOString(),
    agent: a.name,
    role: a.role,
    provider: a.provider,
    from: prev.profileId,
    to: choice.profileId,
    fromRemaining: choice.fromRemaining ?? null,
    toRemaining: choice.remaining ?? null,
    reason: choice.reason,
  });
  save('agent-account-rebalanced', {
    agent: a.name,
    role: a.role,
    from: prev.profileId,
    to: choice.profileId,
    reason: choice.reason,
  });
  projection(s);

  if (!restartInPane || !a.paneId) return { switched: true, restarted: false };

  // Gracefully exit previous idle CLI (best-effort ctrl+c/exit) and launch under new profile env.
  try {
    herdrExec('agent', 'send-keys', a.name, 'ctrl+c');
    await sleep(300);
  } catch {}
  try {
    const cmd = `${buildProfilePrefix(s, a)}${resumeCommandOrDefault(a)}`;
    herdrExec('pane', 'run', a.paneId, cmd);
    const recognized = await waitForRecognition(a, a.paneId, pollAttempts, pollDelayMs);
    if (recognized) {
      // Allow freshly booted TUI CLIs (e.g. Codex) to finish rendering their input box
      // so the very next prompt is never swallowed during startup.
      if (settleMs > 0) await sleep(settleMs);
      save('agent-account-restarted', { agent: a.name, profileId: a.profileId, paneId: a.paneId, sessionId: a.sessionId || null });
      projection(s);
      return { switched: true, restarted: true };
    }
  } catch (e) {
    a.lastReconcileError = e.message;
    save('agent-account-restart-pending', { agent: a.name, error: e.message });
  }
  a.provision = 'pane-created';
  a.terminalId = null;
  save('agent-account-rebind-pending', { agent: a.name, profileId: a.profileId });
  return { switched: true, restarted: false };
}
