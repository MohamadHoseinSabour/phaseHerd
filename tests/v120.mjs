import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { PACKAGE_ROOT, git } from '../src/core.mjs';
import { createDefaultConfig, validateConfig } from '../src/config.mjs';
import { Store } from '../src/store.mjs';
import { collectQuotaTargets, selectPoolAccount } from '../src/quota.mjs';
import { switchAgentAccount } from '../src/reconcile.mjs';
import { getProvider } from '../src/providers/index.mjs';
import { getPreviewBranchInfo, promotePreviewToMain, syncPreviewBranch } from '../src/preview.mjs';
import { captureSessionId } from '../src/herdr.mjs';
import { buildAgentDetail, redactSecrets, sanitizeDashboardState } from '../src/dashboard.mjs';
import { normalizePsArray, normalizeReportArrays } from '../src/engine.mjs';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'phaseherd-v120-'));
try {
  // ── 1. Multi-account pool config validation & backwards compat ──
  const cfg = createDefaultConfig({ preset: 'codex-opencode' });
  assert.equal(cfg.previewBranch, 'pre-main');
  assert.deepEqual(cfg.quota.accountPools, {});
  assert.equal(validateConfig(cfg).valid, true);

  cfg.roles.lead.profile = 'gpt-01';
  cfg.roles.supervisor.profile = 'gpt-01';
  cfg.roles.strategist.profile = 'gpt-02';
  cfg.roles.reviewer.profile = 'gpt-02';
  cfg.quota.accountPools = { codex: ['gpt-01', 'gpt-02', 'gpt-03'] };
  cfg.quota.loadBalanceStrategy = 'highest_remaining';
  cfg.quota.rebalanceThresholdPercent = 15;
  assert.equal(validateConfig(cfg).valid, true);

  // Reject main/master as previewBranch
  assert.throws(() => validateConfig({ ...cfg, previewBranch: 'main' }), /must not be 'main'/i);
  assert.throws(() => validateConfig({ ...cfg, previewBranch: 'master' }), /must not be 'main'/i);
  // Reject unknown provider in accountPools
  assert.throws(() => validateConfig({ ...cfg, quota: { ...cfg.quota, accountPools: { bogus: ['a'] } } }), /Unknown provider/i);

  // ── 2. Pool targets collected (including standby accounts) & deduplicated ──
  const profiles = {
    version: 1,
    profiles: {
      'codex:gpt-01': { codexHome: path.join(temp, 'c1') },
      'codex:gpt-02': { codexHome: path.join(temp, 'c2') },
      'codex:gpt-03': { codexHome: path.join(temp, 'c3') },
    },
  };
  const targets = collectQuotaTargets(cfg, profiles);
  assert.equal(targets.filter((t) => t.provider === 'codex').length, 3);
  const standby = targets.find((t) => t.profileId === 'gpt-03');
  assert.equal(standby.inPool, true);
  assert.deepEqual(standby.roles, []);

  // ── 3. Quota-aware pool balancer (highest_remaining & round_robin) ──
  const adapter = getProvider('codex');
  const qRows = [
    { accountKey: adapter.accountKey(profiles.profiles['codex:gpt-01']), remaining: 20, supported: true },
    { accountKey: adapter.accountKey(profiles.profiles['codex:gpt-02']), remaining: 90, supported: true },
    { accountKey: adapter.accountKey(profiles.profiles['codex:gpt-03']), remaining: 60, supported: true },
  ];
  const agentReviewer = {
    name: 'ph-t-reviewer',
    role: 'reviewer',
    label: 'Reviewer (OpenAI Codex CLI:gpt-01)',
    provider: 'codex',
    profileId: 'gpt-01',
    accountKey: adapter.accountKey(profiles.profiles['codex:gpt-01']),
    sessionId: 'ses-old-acct1',
    profileEnv: { CODEX_HOME: profiles.profiles['codex:gpt-01'].codexHome },
  };
  const pick = selectPoolAccount(agentReviewer, cfg, qRows, profiles, {});
  assert.ok(pick);
  assert.equal(pick.profileId, 'gpt-02');
  assert.equal(pick.remaining, 90);

  // Conservative Lead policy: Lead stays pinned at 20% (> dispatch 8%), switches only when low (<= 8%)!
  const agentLeadPinned = { ...agentReviewer, name: 'ph-t-lead', role: 'lead' };
  assert.equal(selectPoolAccount(agentLeadPinned, cfg, qRows, profiles, {}), null);
  const lowRows = [
    { accountKey: adapter.accountKey(profiles.profiles['codex:gpt-01']), remaining: 6, supported: true },
    { accountKey: adapter.accountKey(profiles.profiles['codex:gpt-02']), remaining: 90, supported: true },
  ];
  assert.equal(selectPoolAccount(agentLeadPinned, cfg, lowRows, profiles, {})?.profileId, 'gpt-02');
  const agentLead = agentReviewer;

  // Small gap below threshold -> stay put
  const tightRows = [
    { accountKey: adapter.accountKey(profiles.profiles['codex:gpt-01']), remaining: 60, supported: true },
    { accountKey: adapter.accountKey(profiles.profiles['codex:gpt-02']), remaining: 68, supported: true },
    { accountKey: adapter.accountKey(profiles.profiles['codex:gpt-03']), remaining: 62, supported: true },
  ];
  assert.equal(selectPoolAccount(agentLead, cfg, tightRows, profiles, {}), null);

  // Round-robin rotation
  cfg.quota.loadBalanceStrategy = 'round_robin';
  const rrPick = selectPoolAccount(agentLead, cfg, qRows, profiles, { codex: 1 });
  assert.ok(rrPick && rrPick.profileId === 'gpt-02');

  // Switch agent account cleanly: clears sessionId, updates profileEnv & records history
  const swState = { stateDir: temp, kit: temp, runId: 'ph-t', agents: [agentLead], accountSwitchHistory: [], seq: 0 };
  const events = [];
  const swRes = await switchAgentAccount(swState, agentLead, pick, adapter, (ev, d) => events.push({ ev, d }), { restartInPane: false });
  assert.equal(swRes.switched, true);
  assert.equal(agentLead.profileId, 'gpt-02');
  assert.equal(agentLead.sessionId, undefined);
  assert.ok(agentLead.retiredSessionIds.includes('ses-old-acct1'));
  // Stale Herdr pane metadata must NOT re-inject retired cross-account sessionId!
  assert.equal(captureSessionId(agentLead, { agent_session: { value: 'ses-old-acct1' } }), false);
  assert.equal(agentLead.sessionId, undefined);
  assert.equal(captureSessionId(agentLead, { agent_session: { value: 'ses-new-acct2' } }), true);
  assert.equal(agentLead.sessionId, 'ses-new-acct2');
  assert.equal(agentLead.profileEnv.CODEX_HOME, path.resolve(profiles.profiles['codex:gpt-02'].codexHome));
  assert.equal(swState.accountSwitchHistory.length, 1);
  assert.ok(events.some((e) => e.ev === 'agent-account-rebalanced'));

  // ── 4. Consolidated `pre-main` preview branch + explicit promote-main ──
  const repo = path.join(temp, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  git(repo, 'init', '-b', 'main');
  git(repo, 'config', 'user.name', 'Test');
  git(repo, 'config', 'user.email', 'test@local.invalid');
  fs.writeFileSync(path.join(repo, 'base.txt'), 'base\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'base');
  const mainSha = git(repo, 'rev-parse', 'HEAD');

  const candDir = path.join(temp, 'cand');
  git(repo, 'worktree', 'add', '-b', 'phaseherd/r1/integration', candDir, mainSha);
  fs.writeFileSync(path.join(candDir, 'p1.txt'), 'phase 1\n');
  git(candDir, 'add', '.');
  git(candDir, 'commit', '-m', 'phase 1');
  const p1Sha = git(candDir, 'rev-parse', 'HEAD');

  const pvState = {
    runId: 'r1',
    project: repo,
    stage: 'PHASE_VERIFY',
    candidate: p1Sha,
    candidateBranch: 'phaseherd/r1/integration',
    phases: [{ id: 'p01', title: 'P1', sha: p1Sha }],
  };
  const sync1 = syncPreviewBranch(pvState, cfg, () => {});
  assert.equal(sync1.created, true);
  assert.equal(sync1.branch, 'pre-main');
  assert.equal(git(repo, 'rev-parse', 'refs/heads/pre-main'), p1Sha);
  assert.equal(git(repo, 'rev-parse', 'refs/heads/main'), mainSha); // main UNTOUCHED!

  // Advance to phase 2
  fs.writeFileSync(path.join(candDir, 'p2.txt'), 'phase 2\n');
  git(candDir, 'add', '.');
  git(candDir, 'commit', '-m', 'phase 2');
  const p2Sha = git(candDir, 'rev-parse', 'HEAD');
  pvState.candidate = p2Sha;
  pvState.phases.push({ id: 'p02', title: 'P2', sha: p2Sha });
  const sync2 = syncPreviewBranch(pvState, cfg, () => {});
  assert.equal(sync2.updated, true);
  assert.equal(git(repo, 'rev-parse', 'refs/heads/pre-main'), p2Sha);
  assert.equal(git(repo, 'rev-parse', 'refs/heads/main'), mainSha); // main STILL untouched!

  const pvInfo = getPreviewBranchInfo(pvState, cfg);
  assert.equal(pvInfo.aheadOfMain, 2);
  assert.equal(pvInfo.canPromote, false);

  // Refuse promote before COMPLETE / APPROVED
  assert.throws(() => promotePreviewToMain(pvState, cfg, () => {}), /APPROVED/i);

  // Approve and promote explicitly to main
  pvState.stage = 'COMPLETE';
  pvState.final = { verdict: 'APPROVED', candidate: p2Sha };
  assert.equal(getPreviewBranchInfo(pvState, cfg).canPromote, true);
  const prom = promotePreviewToMain(pvState, cfg, () => {});
  assert.equal(prom.toBranch, 'main');
  assert.ok(fs.existsSync(path.join(repo, 'p1.txt')));
  assert.ok(fs.existsSync(path.join(repo, 'p2.txt')));

  // Refuse non-fast-forward overwrite if pre-main diverges
  git(repo, 'branch', '-f', 'pre-main', mainSha);
  fs.writeFileSync(path.join(repo, 'div.txt'), 'user commit\n');
  git(repo, 'checkout', 'pre-main');
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'divergent');
  git(repo, 'checkout', 'main');
  const divRes = syncPreviewBranch({ ...pvState, candidate: p2Sha }, cfg, () => {});
  assert.equal(divRes.diverged, true);

  // ── 5. Dashboard secret redaction, inspector detail, and HTTP endpoints ──
  const fakeKey = 'sk-' + 'abcdefghijklmnopqrstuvwxyz123456';
  assert.equal(redactSecrets(`leak ${fakeKey} end`), 'leak [REDACTED] end');

  const dashDir = path.join(temp, 'dash');
  fs.mkdirSync(path.join(dashDir, 'reports'), { recursive: true });
  fs.writeFileSync(
    path.join(dashDir, 'reports', 'j1-a1.json'),
    JSON.stringify({ status: 'DONE', summary: `Completed with ${fakeKey}`, commit: p1Sha, tests: [{ command: 'node --test', exitCode: 0 }] })
  );
  const db = new Store(dashDir, true);
  const dState = {
    seq: 1,
    runId: 'dash-v120',
    project: repo,
    stateDir: dashDir,
    stage: 'WORK',
    phases: [{ id: 'p01', title: 'P1', sha: p1Sha }],
    roadmap: [{ id: 'p01', title: 'P1' }],
    phaseIndex: 0,
    agents: [
      { name: 'dash-v120-lead', role: 'lead', label: 'Lead', provider: 'codex', profileId: 'gpt-01', model: 'm', effort: 'high', liveStatus: 'idle', provision: 'started' },
      { name: 'dash-v120-w01', role: 'worker', label: 'W1', provider: 'opencode', profileId: 'standard', model: 'm', effort: 'default', liveStatus: 'working', provision: 'started' },
    ],
    jobs: {
      j1: { id: 'j1', kind: 'worker', agent: 'dash-v120-w01', status: 'accepted', attempt: 1, accountProfile: 'standard', report: { summary: `Done ${fakeKey}`, commit: p1Sha } },
    },
    accountSwitchHistory: [{ agent: 'dash-v120-lead', from: 'gpt-01', to: 'gpt-02', at: new Date().toISOString() }],
  };
  db.save(dState, 'init');
  const sanitized = sanitizeDashboardState(dState, db, cfg);
  assert.ok(sanitized.preview && sanitized.preview.branch === 'pre-main');
  assert.ok(Array.isArray(sanitized.flow) && sanitized.flow.length === 1);
  assert.ok(!JSON.stringify(sanitized).includes(fakeKey));

  // Two-way chat reply merging + secret redaction + RTL Persian preservation
  fs.appendFileSync(path.join(dashDir, 'lead-chat.jsonl'), JSON.stringify({ id: 'c1', role: 'user', text: 'وضعیت چیست؟' }) + '\n');
  fs.mkdirSync(path.join(dashDir, 'lead-chat-replies'), { recursive: true });
  fs.writeFileSync(
    path.join(dashDir, 'lead-chat-replies', 'c1.json'),
    JSON.stringify({ id: 'c1', accountProfile: 'gpt-02', text: `فاز ۲ از ۲۰ تکمیل شده ${fakeKey}` })
  );
  const withChat = sanitizeDashboardState(dState, db, cfg);
  assert.equal(withChat.leadChat.length, 2);
  assert.equal(withChat.leadChat[1].role, 'lead');
  assert.equal(withChat.leadChat[1].accountProfile, 'gpt-02');
  assert.equal(withChat.leadChat[1].text, 'فاز ۲ از ۲۰ تکمیل شده [REDACTED]');

  const detail = buildAgentDetail(dState, 'dash-v120-w01', { includeVisible: false });
  assert.equal(detail.jobs[0].report.summary, 'Completed with [REDACTED]');

  // Live HTTP test for /agent and /chat auth checks
  const probe = net.createServer();
  await new Promise((r) => probe.listen(0, '127.0.0.1', r));
  const port = probe.address().port;
  await new Promise((r) => probe.close(r));
  const child = spawn(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      "import {Store} from './src/store.mjs';import {dashboard} from './src/dashboard.mjs';await dashboard(new Store(process.env.DIR),{dashboardPort:Number(process.env.PORT),reportLanguage:'fa',previewBranch:'pre-main',quota:{accountPools:{codex:['gpt-01','gpt-02']}}},'mock');",
    ],
    { cwd: PACKAGE_ROOT, env: { ...process.env, DIR: dashDir, PORT: String(port) }, stdio: ['ignore', 'pipe', 'pipe'] }
  );
  try {
    await new Promise((resolve, reject) => {
      let out = '';
      const timer = setTimeout(() => reject(Error('Dashboard timeout')), 10000);
      child.stdout.on('data', (b) => { out += b; if (out.includes('Dashboard:')) { clearTimeout(timer); resolve(); } });
      child.on('exit', (c) => reject(Error(`Early exit ${c}`)));
    });
    const base = `http://127.0.0.1:${port}`;
    const html = await (await fetch(base)).text();
    assert.ok(html.includes('flow-map'));
    assert.ok(html.includes('chat-log'));
    assert.ok(html.includes('pre-main'));
    const token = JSON.parse(html.match(/const token=("[a-f0-9]+");/)[1]);

    // /agent requires token & redacts secrets
    assert.equal((await fetch(`${base}/agent?name=dash-v120-w01`)).status, 403);
    const agRes = await fetch(`${base}/agent?name=dash-v120-w01&visible=0`, { headers: { 'X-Local-Token': token } });
    assert.equal(agRes.status, 200);
    const agBody = await agRes.text();
    assert.ok(!agBody.includes(fakeKey));

    // /chat requires token + origin
    assert.equal((await fetch(`${base}/chat`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: base }, body: JSON.stringify({ message: 'hi' }) })).status, 403);
    assert.equal((await fetch(`${base}/chat`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'http://evil.invalid', 'X-Local-Token': token }, body: JSON.stringify({ message: 'hi' }) })).status, 403);
    // Empty message rejected with 400
    assert.equal((await fetch(`${base}/chat`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: base, 'X-Local-Token': token }, body: JSON.stringify({ message: '   ' }) })).status, 400);
  } finally {
    child.kill('SIGTERM');
    await new Promise((r) => child.once('exit', r));
    db.close();
  }

  // ── 6. PowerShell 5.1 ConvertTo-Json array-wrapper normalization ──
  const wrapped = normalizeReportArrays({
    status: 'APPROVED',
    tests: [{ value: [{ command: 'py manage.py test', exitCode: 0 }], Count: 1 }],
    findings: { value: [], Count: 0 },
    duplicateDispositions: { value: [{ key: 'k', reason: 'ok' }], Count: 1 },
  });
  assert.ok(Array.isArray(wrapped.tests) && wrapped.tests.length === 1);
  assert.ok(Array.isArray(wrapped.findings) && wrapped.findings.length === 0);
  assert.ok(Array.isArray(wrapped.duplicateDispositions) && wrapped.duplicateDispositions.length === 1);
  // Reject malformed wrappers with mismatched Count or extra keys
  const badWrap = { value: [1], Count: 9 };
  assert.equal(normalizePsArray(badWrap), badWrap);
  const extraKey = { value: [1], Count: 1, extra: true };
  assert.equal(normalizePsArray(extraKey), extraKey);

  console.log('PASS v120: accountPools validation & balancing, switchAgentAccount, pre-main sync & promote-main, non-FF protection, dashboard SVG/inspector/chat auth & secret redaction, PS5.1 array unwrap');
} finally {
  try { fs.rmSync(temp, { recursive: true, force: true }); } catch {}
}
