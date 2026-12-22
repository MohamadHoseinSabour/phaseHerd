import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { atomicWrite, acquireLock, acquireRunLocks, git, packageVersion } from '../src/core.mjs';
import { createDefaultConfig, validateConfig } from '../src/config.mjs';
import { currentPointerPath, Store } from '../src/store.mjs';
import { extractSessionId, isShellPane } from '../src/herdr.mjs';
import { matchAgentCandidate, reconcileTeam } from '../src/reconcile.mjs';
import { evaluateQuotaGate, extractEarliestReset, formatQuotaBlockers } from '../src/quota.mjs';
import {
  applyPriorityReorder,
  buildTeamStatusSnapshot,
  DELEGATION_POLICY,
  isAuthorizationAlreadyGranted,
  recordAuthorizationRequest,
  resolveAuthorization,
  submitLeadRequestFile,
  validateLeadRequest,
} from '../src/lead-bridge.mjs';
import { summarizeOperationalState, summarizeRunStatus } from '../src/recovery.mjs';
import { writeMockShim } from './shims.mjs';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'phaseherd-v110-'));
const prevPath = process.env.PATH;
const prevHome = process.env.PHASEHERD_HOME;
const prevMock = process.env.MOCK_HERDR_STATE;

function makeMockHerdrV110(binDir) {
  const src = `
const fs = require('fs');
const a = process.argv.slice(2);
const stateFile = process.env.MOCK_HERDR_STATE;
const st = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
const save = () => fs.writeFileSync(stateFile, JSON.stringify(st));
const detectAgentFromCmd = (cmd) => {
  const s = String(cmd || '');
  if (/(?:^|[;\\s])codex(\\.cmd)?\\b/i.test(s)) return 'codex';
  if (/(?:^|[;\\s])agy\\b/i.test(s)) return 'agy';
  if (/(?:^|[;\\s])claude\\b/i.test(s)) return 'claude';
  if (/(?:^|[;\\s])opencode(\\.cmd)?\\b/i.test(s)) return 'opencode';
  return 'opencode';
};
let result = {};
try {
  if (a[0] === '--version') { console.log('herdr 0.9.5'); process.exit(0); }
  if (a[0] === 'workspace' && a[1] === 'list') {
    result = { workspaces: st.workspaces || [] };
  } else if (a[0] === 'workspace' && a[1] === 'create') {
    const no = ++st.counter;
    const wsId = 'ws-' + no;
    const pId = wsId + ':p1';
    const tId = wsId + ':t1';
    const cwd = a[a.indexOf('--cwd') + 1];
    st.workspaces.push({ workspace_id: wsId, label: 'recreated' });
    st.panes.push({ pane_id: pId, tab_id: tId, workspace_id: wsId, cwd, terminal_id: 'term-new-' + no, agent: null, agent_status: 'unknown', terminal_title_stripped: 'powershell.exe' });
    st.actions.push({ op: 'workspace.create', wsId, pId, cwd });
    result = { workspace: { workspace_id: wsId }, tab: { tab_id: tId }, root_pane: { pane_id: pId } };
  } else if (a[0] === 'tab' && a[1] === 'create') {
    const no = ++st.counter;
    const wsId = a[a.indexOf('--workspace') + 1];
    const cwd = a[a.indexOf('--cwd') + 1];
    const pId = wsId + ':p' + no;
    const tId = wsId + ':t' + no;
    st.panes.push({ pane_id: pId, tab_id: tId, workspace_id: wsId, cwd, terminal_id: 'term-new-' + no, agent: null, agent_status: 'unknown', terminal_title_stripped: 'powershell.exe' });
    st.actions.push({ op: 'tab.create', wsId, pId, cwd });
    result = { tab: { tab_id: tId }, root_pane: { pane_id: pId } };
  } else if (a[0] === 'tab' && a[1] === 'rename') {
    result = { ok: true };
  } else if (a[0] === 'pane' && a[1] === 'list') {
    const wsIdx = a.indexOf('--workspace');
    const wsId = wsIdx >= 0 ? a[wsIdx + 1] : null;
    result = { panes: wsId ? st.panes.filter(p => p.workspace_id === wsId) : st.panes };
  } else if (a[0] === 'pane' && a[1] === 'run') {
    const p = st.panes.find(x => x.pane_id === a[2]);
    if (!p) throw Error('Unknown pane ' + a[2]);
    p.agent = detectAgentFromCmd(a[3]);
    p.agent_status = 'idle';
    p.terminal_id = 'term-run-' + (++st.counter);
    p.agent_session = { agent: p.agent, kind: 'id', source: 'herdr:' + p.agent, value: 'ses-' + p.pane_id.replace(/[^a-z0-9]/gi, '') + '-' + st.counter };
    st.actions.push({ op: 'pane.run', paneId: a[2], cmd: a[3], agent: p.agent });
    save();
    process.exit(0);
  } else if (a[0] === 'agent' && a[1] === 'list') {
    result = { agents: st.panes.filter(p => p.agent) };
  } else if (a[0] === 'agent' && a[1] === 'rename') {
    const p = st.panes.find(x => x.pane_id === a[2]);
    if (!p) throw Error('Unknown agent pane ' + a[2]);
    p.name = a[3];
    st.actions.push({ op: 'agent.rename', paneId: a[2], name: a[3] });
    result = { ok: true };
  } else if (a[0] === 'agent' && a[1] === 'send-keys') {
    const p = st.panes.find(x => x.name === a[2]);
    if (p) p.agent_status = 'idle';
    st.actions.push({ op: 'agent.interrupt', name: a[2] });
    result = { ok: true };
  }
  save();
  console.log(JSON.stringify({ result }));
} catch (e) {
  console.error(e.message);
  process.exit(1);
}
`;
  writeMockShim(binDir, 'herdr', src);
}

function initGitRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, 'init');
  git(dir, 'config', 'user.name', 'Test');
  git(dir, 'config', 'user.email', 'test@local.invalid');
  fs.writeFileSync(path.join(dir, 'README.md'), 'init\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-m', 'base');
  return git(dir, 'rev-parse', 'HEAD');
}

try {
  process.env.PHASEHERD_HOME = path.join(temp, 'global');
  const binDir = path.join(temp, 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  makeMockHerdrV110(binDir);
  const mockStateFile = path.join(temp, 'herdr-state.json');
  process.env.PATH = `${binDir}${path.delimiter}${prevPath}`;
  process.env.MOCK_HERDR_STATE = mockStateFile;

  // ── 1. Varno MVP ph-mxx9gzfa-c61f regression (CLONED state, real workspace NOT touched) ──
  const varnoProject = path.join(temp, 'varno-clone');
  const varnoBase = initGitRepo(varnoProject);
  const varnoStateDir = path.join(temp, 'varno-state');
  const integrationWt = path.join(varnoStateDir, 'worktrees', 'integration');
  const supervisorWt = path.join(varnoStateDir, 'worktrees', 'supervisor');
  const w01Wt = path.join(varnoStateDir, 'worktrees', 'w01');
  const w02Wt = path.join(varnoStateDir, 'worktrees', 'w02');
  const w03Wt = path.join(varnoStateDir, 'worktrees', 'w03');
  fs.mkdirSync(path.join(varnoStateDir, 'worktrees'), { recursive: true });
  git(varnoProject, 'worktree', 'add', '-b', 'phaseherd/ph-mxx9gzfa-c61f/integration', integrationWt, varnoBase);
  git(varnoProject, 'worktree', 'add', '-b', 'phaseherd/ph-mxx9gzfa-c61f/supervisor', supervisorWt, varnoBase);
  git(varnoProject, 'worktree', 'add', '-b', 'phaseherd/ph-mxx9gzfa-c61f/w01', w01Wt, varnoBase);
  git(varnoProject, 'worktree', 'add', '-b', 'phaseherd/ph-mxx9gzfa-c61f/w02', w02Wt, varnoBase);
  git(varnoProject, 'worktree', 'add', '-b', 'phaseherd/ph-mxx9gzfa-c61f/w03', w03Wt, varnoBase);

  const herdrVarno = {
    counter: 9,
    workspaces: [{ workspace_id: 'w6', label: 'varnoMVP ph-mxx9gzfa-c61f' }],
    panes: [
      { pane_id: 'w6:p1', tab_id: 'w6:t1', workspace_id: 'w6', cwd: varnoProject, terminal_id: 'term_new_1', agent: null, agent_status: 'unknown', terminal_title_stripped: 'powershell.exe' },
      { pane_id: 'w6:p2', tab_id: 'w6:t2', workspace_id: 'w6', cwd: integrationWt, terminal_id: 'term_new_2', agent: null, agent_status: 'unknown', terminal_title_stripped: 'powershell.exe' },
      { pane_id: 'w6:p3', tab_id: 'w6:t3', workspace_id: 'w6', cwd: integrationWt, terminal_id: 'term_new_3', agent: null, agent_status: 'unknown', terminal_title_stripped: 'powershell.exe' },
      { pane_id: 'w6:p4', tab_id: 'w6:t4', workspace_id: 'w6', cwd: supervisorWt, terminal_id: 'term_new_4', agent: null, agent_status: 'unknown', terminal_title_stripped: 'powershell.exe' },
      { pane_id: 'w6:p5', tab_id: 'w6:t5', workspace_id: 'w6', cwd: w01Wt, terminal_id: 'term_new_5', agent: null, agent_status: 'unknown', terminal_title_stripped: 'powershell.exe' },
      // w02 and w03 survived Herdr restart with NEW terminal_ids, NO name, and valid agent_session!
      { pane_id: 'w6:p6', tab_id: 'w6:t6', workspace_id: 'w6', cwd: w02Wt, terminal_id: 'term_new_6', agent: 'opencode', agent_status: 'idle', agent_session: { agent: 'opencode', kind: 'id', value: 'ses_w02_existing' } },
      { pane_id: 'w6:p7', tab_id: 'w6:t7', workspace_id: 'w6', cwd: w03Wt, terminal_id: 'term_new_7', agent: 'opencode', agent_status: 'idle', agent_session: { agent: 'opencode', kind: 'id', value: 'ses_w03_existing' } },
      { pane_id: 'w6:p8', tab_id: 'w6:t8', workspace_id: 'w6', cwd: w01Wt, terminal_id: 'term_new_8', agent: null, agent_status: 'unknown', terminal_title_stripped: 'powershell.exe' },
      // Strategist was manually rebound to w6:p9 and is currently blocked (must NOT be killed or replaced!)
      { pane_id: 'w6:p9', tab_id: 'w6:t9', workspace_id: 'w6', cwd: integrationWt, terminal_id: 'term_new_9', name: 'ph-mxx9gzfa-c61f-strategist', agent: 'codex', agent_status: 'blocked', agent_session: { agent: 'codex', kind: 'id', value: '01a29dde-5177-7ac2-8337-536afffd3f55' } },
    ],
    actions: [],
  };
  fs.writeFileSync(mockStateFile, JSON.stringify(herdrVarno));

  const varnoDb = new Store(varnoStateDir, true);
  const varnoCfg = createDefaultConfig({ preset: 'codex-opencode' });
  const varnoState = {
    version: 4,
    runId: 'ph-mxx9gzfa-c61f',
    project: varnoProject,
    kit: temp,
    stateDir: varnoStateDir,
    baseline: varnoBase,
    candidate: varnoBase,
    candidatePath: integrationWt,
    candidateBranch: 'phaseherd/ph-mxx9gzfa-c61f/integration',
    supervisorPath: supervisorWt,
    supervisorBranch: 'phaseherd/ph-mxx9gzfa-c61f/supervisor',
    workspaceId: 'w6',
    stage: 'PLAN',
    phaseIndex: 2,
    revision: 4,
    roadmap: [{ id: 'p01', title: 'P1' }, { id: 'p02', title: 'P2' }, { id: 'p03', title: 'P3' }],
    phases: [{ id: 'p01', title: 'P1', sha: varnoBase }, { id: 'p02', title: 'P2', sha: varnoBase }],
    jobs: {
      'p-p03-r4-plan': { id: 'p-p03-r4-plan', kind: 'plan', agent: 'ph-mxx9gzfa-c61f-strategist', status: 'sent', attempt: 1 },
    },
    agents: [
      { role: 'lead', name: 'ph-mxx9gzfa-c61f-lead', label: 'Tech Lead', cwd: varnoProject, provider: 'codex', profileId: 'gpt-01', expected: 'codex', command: 'codex.cmd -c model_reasoning_effort=high', profileEnv: { CODEX_HOME: 'C:\\mock\\gpt-01' }, paneId: 'w6:p1', terminalId: 'term_old_1', provision: 'started' },
      { role: 'strategist', name: 'ph-mxx9gzfa-c61f-strategist', label: 'Strategist', cwd: integrationWt, provider: 'codex', profileId: 'gpt-02', expected: 'codex', command: 'codex.cmd -c model_reasoning_effort=medium', profileEnv: { CODEX_HOME: 'C:\\mock\\gpt-02' }, paneId: 'w6:p9', terminalId: 'term_new_9', provision: 'started' },
      { role: 'reviewer', name: 'ph-mxx9gzfa-c61f-reviewer', label: 'Reviewer', cwd: integrationWt, provider: 'codex', profileId: 'gpt-02', expected: 'codex', command: 'codex.cmd -c model_reasoning_effort=high', profileEnv: { CODEX_HOME: 'C:\\mock\\gpt-02' }, paneId: 'w6:p3', terminalId: 'term_old_3', provision: 'started' },
      { role: 'supervisor', name: 'ph-mxx9gzfa-c61f-supervisor', label: 'Supervisor', cwd: supervisorWt, provider: 'codex', profileId: 'gpt-01', expected: 'codex', command: 'codex.cmd -c model_reasoning_effort=low', profileEnv: { CODEX_HOME: 'C:\\mock\\gpt-01' }, paneId: 'w6:p4', terminalId: 'term_old_4', provision: 'started' },
      { role: 'worker', name: 'ph-mxx9gzfa-c61f-w01', label: 'OpenCode w01', cwd: w01Wt, branch: 'phaseherd/ph-mxx9gzfa-c61f/w01', provider: 'opencode', profileId: 'standard', assignedProfile: 'standard', expected: 'opencode', command: 'opencode.cmd --model opencode/deepseek-v4.1-flash-free', paneId: 'w6:p5', terminalId: 'term_old_5', provision: 'started' },
      { role: 'worker', name: 'ph-mxx9gzfa-c61f-w02', label: 'OpenCode w02', cwd: w02Wt, branch: 'phaseherd/ph-mxx9gzfa-c61f/w02', provider: 'opencode', profileId: 'standard', assignedProfile: 'standard', expected: 'opencode', command: 'opencode.cmd --model opencode/deepseek-v4.1-flash-free', paneId: 'w6:p6', terminalId: 'term_old_6', provision: 'started' },
      { role: 'worker', name: 'ph-mxx9gzfa-c61f-w03', label: 'OpenCode w03', cwd: w03Wt, branch: 'phaseherd/ph-mxx9gzfa-c61f/w03', provider: 'opencode', profileId: 'standard', assignedProfile: 'standard', expected: 'opencode', command: 'opencode.cmd --model opencode/deepseek-v4.1-flash-free', paneId: 'w6:p7', terminalId: 'term_old_7', provision: 'started' },
      { role: 'worker', escalatedFrom: 'ph-mxx9gzfa-c61f-w01', name: 'ph-mxx9gzfa-c61f-esc-mxxgqkll', label: 'Escalated', cwd: w01Wt, branch: 'phaseherd/ph-mxx9gzfa-c61f/w01', provider: 'codex', profileId: 'gpt-02', expected: 'codex', command: 'codex.cmd -c model_reasoning_effort=high', profileEnv: { CODEX_HOME: 'C:\\mock\\gpt-02' }, paneId: 'w6:p8', terminalId: 'term_old_8', provision: 'started' },
    ],
    seq: 4575,
  };
  varnoDb.save(varnoState, 'cloned-v102-state');
  const saveVarno = (ev, d) => varnoDb.save(varnoState, ev, d);

  const rec = await reconcileTeam(varnoState, varnoCfg, saveVarno, { allowRestart: true, pollAttempts: 3, pollDelayMs: 10 });
  const herdrAfter = JSON.parse(fs.readFileSync(mockStateFile, 'utf8'));

  // Strategist remained healthy and was NOT restarted; sessionId captured.
  assert.ok(rec.healthy.includes('ph-mxx9gzfa-c61f-strategist'));
  const strat = varnoState.agents.find((a) => a.name === 'ph-mxx9gzfa-c61f-strategist');
  assert.equal(strat.sessionId, '01a29dde-5177-7ac2-8337-536afffd3f55');
  assert.equal(strat.liveStatus, 'blocked');
  // w02 and w03 were RECONNECTED (NOT restarted!), terminalId updated, sessionId captured!
  assert.equal(rec.reconnected.length, 2);
  assert.equal(varnoState.agents.find((a) => a.name === 'ph-mxx9gzfa-c61f-w02').terminalId, 'term_new_6');
  assert.equal(varnoState.agents.find((a) => a.name === 'ph-mxx9gzfa-c61f-w02').sessionId, 'ses_w02_existing');
  assert.equal(varnoState.agents.find((a) => a.name === 'ph-mxx9gzfa-c61f-w03').terminalId, 'term_new_7');
  assert.equal(varnoState.agents.find((a) => a.name === 'ph-mxx9gzfa-c61f-w03').sessionId, 'ses_w03_existing');
  // lead, reviewer, supervisor, w01 reused their existing bare shell panes (ZERO new tabs created!)
  assert.equal(rec.reusedPanes.length, 4);
  assert.equal(rec.createdPanes.length, 0);
  // Unused escalated agent retired (NO duplicate agent launched on worktrees/w01!)
  assert.ok(rec.retired.includes('ph-mxx9gzfa-c61f-esc-mxxgqkll'));
  assert.equal(varnoState.agents.find((a) => a.name === 'ph-mxx9gzfa-c61f-esc-mxxgqkll').provision, 'retired');
  // Account profile CODEX_HOME preserved on reused Codex panes!
  const leadRun = herdrAfter.actions.find((x) => x.op === 'pane.run' && x.paneId === 'w6:p1');
  assert.ok(leadRun && leadRun.cmd.includes('gpt-01'));
  const revRun = herdrAfter.actions.find((x) => x.op === 'pane.run' && x.paneId === 'w6:p3');
  assert.ok(revRun && revRun.cmd.includes('gpt-02'));
  // Completed phases & runId preserved
  assert.equal(varnoState.runId, 'ph-mxx9gzfa-c61f');
  assert.equal(varnoState.phases.length, 2);
  assert.equal(varnoState.revision, 4);
  varnoDb.close();

  // ── 2. Workspace disappeared completely (Herdr wiped) -> auto recreate workspace + tabs ──
  fs.writeFileSync(mockStateFile, JSON.stringify({ counter: 0, workspaces: [], panes: [], actions: [] }));
  const wsRecDb = new Store(path.join(temp, 'ws-rec'), true);
  const wsState = {
    version: 4,
    runId: 'ph-wsrec',
    project: varnoProject,
    kit: temp,
    stateDir: path.join(temp, 'ws-rec'),
    baseline: varnoBase,
    candidate: varnoBase,
    candidatePath: integrationWt,
    candidateBranch: 'phaseherd/ph-mxx9gzfa-c61f/integration',
    supervisorPath: supervisorWt,
    supervisorBranch: 'phaseherd/ph-mxx9gzfa-c61f/supervisor',
    workspaceId: 'w-gone',
    stage: 'WORK',
    jobs: {},
    agents: [
      { role: 'lead', name: 'ph-wsrec-lead', label: 'Lead', cwd: varnoProject, provider: 'codex', expected: 'codex', command: 'codex.cmd', paneId: 'w-gone:p1', terminalId: 't1', provision: 'started' },
      { role: 'worker', name: 'ph-wsrec-w01', label: 'W1', cwd: w01Wt, branch: 'phaseherd/ph-mxx9gzfa-c61f/w01', provider: 'opencode', expected: 'opencode', command: 'opencode.cmd', paneId: 'w-gone:p2', terminalId: 't2', provision: 'started' },
    ],
    seq: 1,
  };
  wsRecDb.save(wsState, 'init');
  const wsRes = await reconcileTeam(wsState, varnoCfg, (ev, d) => wsRecDb.save(wsState, ev, d), { allowRestart: true, pollAttempts: 3, pollDelayMs: 10 });
  assert.equal(wsRes.workspaceRecreated, true);
  assert.ok(wsState.workspaceId && wsState.workspaceId !== 'w-gone');
  assert.equal(wsRes.restarted.length, 2);
  wsRecDb.close();

  // ── 3. Herdr helpers: session ID extraction & shell pane detection ──
  assert.equal(extractSessionId({ agent_session: { value: 'ses_abc123' } }), 'ses_abc123');
  assert.equal(extractSessionId({ agent_session: { value: 'bad;rm -rf /' } }), null);
  assert.equal(isShellPane({ agent_status: 'unknown', terminal_title_stripped: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe' }), true);
  assert.equal(isShellPane({ agent: 'codex', agent_status: 'idle', terminal_title_stripped: 'powershell.exe' }), false);

  // ── 4. Match priority refuses to steal claimed pane or confuse shared-cwd peers ──
  const peers = [
    { name: 'a-strat', expected: 'codex', cwd: integrationWt, paneId: 'p1', terminalId: 't1' },
    { name: 'a-rev', expected: 'codex', cwd: integrationWt, paneId: 'p2', terminalId: 't2' },
  ];
  const unclaimed = [{ pane_id: 'p99', agent: 'codex', cwd: integrationWt, terminal_id: 't99' }];
  assert.equal(matchAgentCandidate(peers[0], unclaimed, new Set(), peers), null);
  assert.equal(matchAgentCandidate(peers[0], [{ pane_id: 'p1', agent: 'codex', cwd: integrationWt, terminal_id: 't1' }], new Set(['p1']), peers), null);

  // ── 5. Centralized quota management: reset time, shared accounts, unknown vs unlimited ──
  const resetIso = extractEarliestReset([
    { bucket: 'default/primary', remaining: 2, reset: 1798000000 },
    { bucket: 'default/secondary', remaining: 40, reset: 1799000000 },
  ], 5);
  assert.equal(resetIso, new Date(1798000000 * 1000).toISOString());

  const qRows = [
    { name: 'Codex (gpt-01; shared: lead, supervisor)', accountKey: 'codex:a1', provider: 'codex', roles: ['lead', 'supervisor'], telemetryType: 'account_quota', supported: true, unlimited: false, remaining: 3.5, resetAt: '2026-12-23T00:00:00.000Z' },
    { name: 'Claude (default; reviewer)', accountKey: 'claude:default', provider: 'claude', roles: ['reviewer'], telemetryType: 'unknown', supported: false, unlimited: false, remaining: null, resetAt: null },
    { name: 'OpenCode (free; worker)', accountKey: 'opencode:free', provider: 'opencode', roles: ['worker'], telemetryType: 'free_model', supported: false, unlimited: true, remaining: null, resetAt: null },
  ];
  const strictGate = evaluateQuotaGate(qRows, 5, 'strict');
  assert.equal(strictGate.allowed, false);
  assert.equal(strictGate.blockedAccounts.length, 2); // codex exhausted + claude unknown (NOT opencode free)
  assert.match(formatQuotaBlockers(strictGate.blockedAccounts), /reset: 2026-12-23/);
  // Scoped evaluation for continue_independent policy
  const scopedOpen = evaluateQuotaGate(qRows, 5, 'conservative', { accountKeys: ['opencode:free'] });
  assert.equal(scopedOpen.allowed, true);
  // Unknown telemetry in conservative mode is explicitly annotated NOT unlimited
  const consGate = evaluateQuotaGate(qRows.slice(1), 5, 'conservative');
  assert.equal(consGate.allowed, true);
  assert.match(consGate.advisories[0], /not unlimited/i);

  // ── 6. Validated Tech Lead bridge & delegation policy ──
  assert.ok(DELEGATION_POLICY.delegated.includes('safe_agent_session_recovery'));
  assert.ok(DELEGATION_POLICY.requiresOwner.includes('destructive_data_operations'));
  assert.throws(() => validateLeadRequest({ action: 'disable-quota' }), /forbidden/i);
  assert.throws(() => validateLeadRequest({ action: 'modify-protected-paths' }), /forbidden/i);
  assert.throws(() => validateLeadRequest({ action: 'approve-authorization' }), /forbidden/i);
  assert.throws(() => validateLeadRequest({ action: 'retry' }), /target ID/i);
  const validReq = validateLeadRequest({ action: 'update-requirements', note: 'Add Persian export' });
  assert.equal(validReq.source, 'tech-lead');
  const submitted = submitLeadRequestFile(varnoStateDir, { action: 'status' });
  assert.ok(fs.existsSync(submitted.filePath));

  // Unstarted phase priority reordering preserves approved & active phases
  const prState = {
    stage: 'WORK',
    phaseIndex: 1,
    phases: [{ id: 'p01' }],
    roadmap: [{ id: 'p01' }, { id: 'p02' }, { id: 'p03' }, { id: 'p04' }],
  };
  assert.throws(() => applyPriorityReorder(prState, ['p01']), /approved or active/i);
  assert.throws(() => applyPriorityReorder(prState, ['p02']), /approved or active/i);
  const reordered = applyPriorityReorder(prState, ['p04', 'p03']);
  assert.deepEqual(reordered, ['p04', 'p03']);
  assert.deepEqual(prState.roadmap.map((p) => p.id), ['p01', 'p02', 'p04', 'p03']);

  // Scoped authorization is never asked repeatedly once granted
  const authState = {};
  const firstAuth = recordAuthorizationRequest(authState, { category: 'production_deployment', target: 'prod', reason: 'Deploy v1?' });
  assert.equal(firstAuth.status, 'created');
  const dupAuth = recordAuthorizationRequest(authState, { category: 'production_deployment', target: 'prod', reason: 'Deploy v1?' });
  assert.equal(dupAuth.status, 'already_pending');
  resolveAuthorization(authState, firstAuth.item.id, 'approve', { by: 'owner' });
  assert.equal(isAuthorizationAlreadyGranted(authState, 'production_deployment', 'prod'), true);
  const reAuth = recordAuthorizationRequest(authState, { category: 'production_deployment', target: 'prod', reason: 'Deploy v2?' });
  assert.equal(reAuth.status, 'already_granted');

  // ── 7. All 12 operational states clearly distinguished (never misleading COMPLETE) ──
  const opBase = { stage: 'WORK', roadmap: [{ id: 'p01' }], phaseIndex: 0, jobs: {}, phases: [], agents: [] };
  assert.equal(summarizeOperationalState(opBase).code, 'running');
  assert.equal(summarizeOperationalState({ ...opBase, manualPause: true, controlStatus: { requested: 'pause', completed: false, stillExecuting: ['w01'] } }).code, 'pausing');
  assert.equal(summarizeOperationalState({ ...opBase, manualPause: true, controlStatus: { requested: 'pause', completed: true, stillExecuting: [] } }).code, 'paused');
  assert.equal(summarizeOperationalState({ ...opBase, stopRequested: true, manualPause: true, controlStatus: { requested: 'stop', completed: false, stillExecuting: ['w01'] } }).code, 'stopping');
  assert.equal(summarizeOperationalState({ ...opBase, stopRequested: true, manualPause: true, controlStatus: { requested: 'stop', completed: true, stillExecuting: [] } }).code, 'stopped');
  assert.equal(summarizeOperationalState({ ...opBase, reconciling: true }).code, 'restoring_agents');
  assert.equal(summarizeOperationalState({ ...opBase, quotaState: { status: 'exhausted', blockedAccounts: [{ name: 'Codex', resetAt: '2026-12-23T00:00:00Z' }] } }).code, 'waiting_quota');
  assert.equal(summarizeOperationalState({ ...opBase, providerBackoff: { until: Date.now() + 60000, reason: '503' } }).code, 'waiting_provider');
  assert.equal(summarizeOperationalState({ ...opBase, stage: 'RECOVERY_PLAN' }).code, 'recovering_failure');
  assert.equal(summarizeOperationalState({ ...opBase, pendingAuthorizations: [{ status: 'pending', question: 'Allow deploy?' }] }).code, 'waiting_authorization');
  assert.equal(summarizeOperationalState({ ...opBase, stage: 'REVIEW' }).code, 'reviewing');
  assert.equal(summarizeOperationalState({ ...opBase, stage: 'COMPLETE', final: { verdict: 'APPROVED' } }).code, 'completed');
  // Unfinished / NOT APPROVED must NEVER be reported as 'completed'!
  assert.equal(summarizeOperationalState({ ...opBase, stage: 'COMPLETE', final: { verdict: 'NOT APPROVED' } }).code, 'waiting_authorization');
  assert.equal(summarizeRunStatus({ ...opBase, stage: 'COMPLETE', final: { verdict: 'NOT APPROVED' } }).operationalState.recoverable, true);

  // Team status snapshot includes Persian labels & delegation policy
  const snap = buildTeamStatusSnapshot({ ...opBase, runId: 'snap-1', stateDir: temp }, null, summarizeOperationalState(opBase), varnoCfg);
  assert.equal(snap.operationalState.labelFa, 'در حال اجرا');
  assert.ok(snap.availableLeadActions.includes('recover-agents'));

  // ── 8. v1.0.x config backwards compatibility & new defaults ──
  const v11Cfg = createDefaultConfig({ preset: 'codex-opencode' });
  assert.equal(v11Cfg.leadStrictIdleGuard, false);
  assert.equal(v11Cfg.autoReconcile, true);
  assert.equal(v11Cfg.quota.onExhausted, 'pause_all');
  assert.equal(v11Cfg.quota.autoResume, false);
  assert.equal(validateConfig(v11Cfg).valid, true);
  // Simulate v1.0.0 config missing new fields
  delete v11Cfg.leadStrictIdleGuard;
  delete v11Cfg.autoReconcile;
  delete v11Cfg.quota.onExhausted;
  delete v11Cfg.quota.autoResume;
  delete v11Cfg.quota.providerBackoffSeconds;
  assert.equal(validateConfig(v11Cfg).valid, true);

  // ── 9. Stale lock cleanup & duplicate controller prevention ──
  const lockDir = path.join(temp, 'locks');
  fs.mkdirSync(lockDir, { recursive: true });
  // Write a stale PID lock
  atomicWrite(path.join(lockDir, 'controller.lock'), { pid: 999999, host: os.hostname(), startedAt: new Date().toISOString() });
  const rel1 = acquireLock(lockDir, 'controller.lock', { scope: 'project' });
  assert.throws(() => acquireLock(lockDir, 'controller.lock', { scope: 'project' }), /Controller already running/i);
  rel1();
  const rel2 = acquireRunLocks(path.join(temp, 'g2'), lockDir, ['codex:acct-a', 'codex:acct-b', 'opencode:free'], varnoProject);
  assert.throws(() => acquireRunLocks(path.join(temp, 'g2'), path.join(temp, 'other-proj'), ['codex:acct-a'], '/other'), /Controller already running/i);
  rel2();

  // Check package version is 1.1.0 once bumped (checked in final verification)
  assert.ok(packageVersion().startsWith('1.'));

  console.log('PASS v110-lifecycle: Varno ph-mxx9gzfa-c61f auto-reconcile (reconnect w02/w03, reuse panes, capture sessionId, preserve strategist & profiles, retire unused esc), workspace recreation, match safety, quota reset/unknown/independent, Lead bridge & delegation, scoped auth dedup, all 12 operational states, v1.0.x compat, stale lock recovery');
} finally {
  process.env.PATH = prevPath;
  if (prevHome === undefined) delete process.env.PHASEHERD_HOME;
  else process.env.PHASEHERD_HOME = prevHome;
  if (prevMock === undefined) delete process.env.MOCK_HERDR_STATE;
  else process.env.MOCK_HERDR_STATE = prevMock;
  try { fs.rmSync(temp, { recursive: true, force: true }); } catch {}
}
