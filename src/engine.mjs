import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { atomicWrite, clean, git, head, must, normalizePsArray, normalizeReportArrays, readJson, resolveBin, sleep, spawnArgsFor } from './core.mjs';
export { normalizePsArray, normalizeReportArrays };
import { captureSessionId, herdrExec, listAgents, liveFor, ready, readVisible, sendPrompt, sendSoftInterrupt } from './herdr.mjs';
import { evaluateQuotaGate, formatQuotaBlockers, probeQuotas, selectPoolAccount } from './quota.mjs';
import { buildFastFixPlan, phasePlan, reviewSlices, roadmap, scoped, shaOK, str } from './plan.mjs';
import { createEscalationAgent, createWorker, ensureTree, projection, provision, reprofileWorker } from './provision.mjs';
import { reconcileTeam, resetReconcileBackoff, switchAgentAccount } from './reconcile.mjs';
import { syncPreviewBranch } from './preview.mjs';
import {
  applyPriorityReorder,
  archiveLeadRequest,
  readPendingLeadRequests,
  recordAuthorizationRequest,
  resolveAuthorization,
  validateLeadRequest,
  writeProactiveLeadMessage,
  writeTeamStatusSnapshot,
} from './lead-bridge.mjs';
import { newDuplicates, refreshMemoryIncremental } from './memory.mjs';
import { getProvider } from './providers/index.mjs';
import { parseContext } from './context.mjs';
import {
  buildRecoveryEvidence,
  canRequestScopeReplan,
  canUseWorkerBase,
  classifyBlocker,
  detectScopeConflict,
  effectiveMaxReviewRounds,
  installRecoveryPlan,
  prepareWorkerBase,
  reopenPhaseTransactional,
  requestScopeReplan,
  sameWorktree,
  snapshotUnfinished,
  summarizeOperationalState,
  validateRecoveryPlan,
} from './recovery.mjs';

const ancestry = (cwd, a, b) => {
  try {
    git(cwd, 'merge-base', '--is-ancestor', a, b);
    return true;
  } catch {
    return false;
  }
};

const changed = (cwd, a, b) =>
  git(cwd, 'diff', '--no-renames', '--name-only', '-z', a, b).split('\0').filter(Boolean);

// Detect OpenCode free-tier rate-limit / cooldown messages from live visible pane text
// so the controller pauses calmly in waiting_provider instead of burning paid Codex quota.
export function detectOpenCodeCooldown(text) {
  const s = String(text || '');
  if (!/(free usage exceeded|rate limit exceeded|quota exceeded.*retry|try again in\s+\d+)/i.test(s)) {
    return null;
  }
  let ms = 10 * 60000;
  const h = s.match(/(\d+)\s*(?:h|hour|hours)\b/i);
  const m = s.match(/(\d+)\s*(?:m|min|minute|minutes)\b/i);
  const sec = s.match(/(\d+)\s*(?:s|sec|second|seconds)\b/i);
  if (h || m || sec) {
    ms = ((Number(h?.[1]) || 0) * 3600 + (Number(m?.[1]) || 0) * 60 + (Number(sec?.[1]) || 0)) * 1000;
    ms = Math.max(30000, Math.min(2 * 3600000, ms));
  }
  return {
    provider: 'opencode',
    cooldownMs: ms,
    until: Date.now() + ms,
    reason: `OpenCode free-tier rate limit active (retry in ~${Math.ceil(ms / 60000)}m)`,
  };
}

const validTests = (r) =>
  Array.isArray(r.tests) && r.tests.every((t) => str(t.command) && Number.isInteger(t.exitCode));

const allSuccess = (r) =>
  validTests(r) && r.tests.length > 0 && r.tests.every((x) => x.exitCode === 0);

export function makeTrailers(j, a) {
  return {
    Agent: a.name,
    Provider: a.providerName || a.provider || 'unknown',
    Model: a.model || 'provider-configured-default',
    'Reasoning-Effort': a.effort || 'provider-default',
    Phase: j.phase || 'run',
    Task: j.id,
    Attempt: String(j.attempt),
  };
}

export function verifyWorker(s, j, a, r) {
  must(r.status === 'DONE' && str(r.summary) && validTests(r), 'Worker report lacks evidence');
  must(
    shaOK(r.commit) &&
      head(a.cwd) === r.commit &&
      clean(a.cwd) &&
      git(a.cwd, 'branch', '--show-current') === a.branch &&
      ancestry(a.cwd, j.inputSha, r.commit),
    'Worker HEAD/branch/ancestry/clean mismatch'
  );
  const files = changed(a.cwd, j.inputSha, r.commit);
  must(files.length > 0, 'No source change; task must be revised, not falsely completed');
  const protectedFiles = files.filter(
    (f) => /^(\.phaseherd|herdr-team(-v3)?)\//i.test(f) || scoped(f, s.protectedPaths || [])
  );
  must(protectedFiles.length === 0, `Worker changed protected paths: ${protectedFiles.join(', ')}`);
  const outOfScope = files.filter((f) => !scoped(f, j.scope));
  must(outOfScope.length === 0, `Worker changed files beyond declared scope: ${outOfScope.join(', ')}`);
  const commits = git(a.cwd, 'rev-list', `${j.inputSha}..${r.commit}`).split('\n').filter(Boolean);
  must(commits.length > 0, 'No worker commit found');
  for (const c of commits) {
    must(git(a.cwd, 'show', '-s', '--format=%an', c) === a.name, `Unexpected Git author on ${c.slice(0, 12)}`);
    const msg = git(a.cwd, 'show', '-s', '--format=%B', c);
    const lines = msg.split(/\r?\n/).map((l) => l.trim());
    for (const [k, v] of Object.entries(j.trailers || {})) {
      const ok = k === 'Attempt'
        ? lines.some((l) => /^Attempt:\s*[1-9][0-9]*$/.test(l) && Number(l.replace(/^Attempt:\s*/, '')) <= j.attempt)
        : lines.some((l) => l === `${k}: ${v}`);
      must(ok, `Missing or mismatched Git trailer '${k}' on ${c.slice(0, 12)}`);
    }
  }
  must(!r.tests.some((t) => t.exitCode !== 0), 'Worker recorded failing checks; report BLOCKED or fix');
  return files;
}

export async function engine(store, s, cfg, opts = {}) {
  const dir = s.stateDir;
  const reportDir = path.join(dir, 'reports');
  const jobsDir = path.join(dir, 'jobs');
  const memoryDir = path.join(dir, 'memory');
  for (const p of [reportDir, jobsDir, memoryDir]) fs.mkdirSync(p, { recursive: true });

  const quotaPolicy = cfg.quota?.policy || 'strict';
  const stopPct = cfg.quota?.stopRemainingPercent ?? 5;
  const dispatchPct = cfg.quota?.dispatchRemainingPercent ?? 8;
  const pollSec = cfg.quota?.pollSeconds ?? 30;
  const reportLang = cfg.reportLanguage || 'en';

  const save = (ev, d = {}) => {
    store.save(s, ev, d);
    try {
      writeTeamStatusSnapshot(s, store, summarizeOperationalState(s), cfg);
    } catch {}
  };
  const move = (stage) => {
    s.stage = stage;
    s.paused = null;
    save('stage', { stage, phase: s.phaseIndex ?? null, revision: s.revision ?? null });
  };
  const role = (r) => s.agents.find((a) => a.role === r);
  const agent = (n) => s.agents.find((a) => a.name === n);
  const phase = () => s.roadmap?.[s.phaseIndex];
  const prefix = () => (phase() ? `p-${phase().id}-r${s.revision}` : 'run');
  const lookup = (a, ls) => {
    if (!a) return null;
    if (a.mode === 'headless') {
      const proc = headlessProcs.get(a.name);
      return {
        pane_id: `headless:${a.name}`,
        terminal_id: `headless:${a.name}`,
        agent: a.expected,
        name: a.name,
        agent_status: proc && !proc.exited ? 'working' : 'idle',
      };
    }
    return liveFor(a, ls);
  };
  const candidate = () => {
    must(git(s.candidatePath, 'branch', '--show-current') === s.candidateBranch, 'Unexpected candidate branch');
    must(clean(s.candidatePath), 'Candidate worktree is dirty; preserve and inspect merge state');
    return head(s.candidatePath);
  };
  const checkHead = () => must(candidate() === s.candidate, 'Candidate changed outside controller');
  const requestFile = path.join(dir, 'request.json');
  const currentMemory = path.join(memoryDir, 'current.json');

  let lastProbe = 0;
  let cachedQuota = null;
  let stop = false;
  let lastBeat = 0;
  const headlessProcs = new Map();
  const onSig = () => { stop = true; };
  process.once('SIGINT', onSig);
  process.once('SIGTERM', onSig);

  const note = (m) => {
    if (s.paused !== m) {
      s.paused = m;
      save('attention', { reason: m });
      console.log(`ATTENTION: ${m}`);
    }
  };

  function strictnessNote() {
    const mode = s.reviewStrictness || cfg.reviewStrictness || 'balanced';
    if (mode === 'mvp') {
      return ' Review strictness is MVP: return CHANGES_REQUIRED ONLY for real correctness bugs, security issues, data integrity risks, broken production routes/integration, or failing required tests. Treat minor documentation wording, cosmetic formatting, or nitpicks as non-blocking notes in summary.';
    }
    if (mode === 'strict') {
      return ' Review strictness is STRICT: enforce full commercial-grade rigor across code, edge cases, tests, documentation, accessibility, and wording consistency.';
    }
    return ' Review strictness is BALANCED: enforce correctness, security, integration, tests, and material spec mismatches; avoid trivial stylistic nitpicks.';
  }

  function supersedeStalePhaseAuxJobs(approvedPhaseId) {
    if (!approvedPhaseId) return 0;
    const prefixStr = `p-${approvedPhaseId}-`;
    let count = 0;
    for (const j of Object.values(s.jobs || {})) {
      if (!['supervise', 'advice', 'owner-brief'].includes(j.kind)) continue;
      if (['accepted', 'superseded'].includes(j.status)) continue;
      const belongs = j.id?.startsWith(prefixStr) || (typeof j.target === 'string' && j.target.startsWith(prefixStr));
      if (!belongs) continue;
      j.status = 'superseded';
      j.supersededBy = `phase-approved:${approvedPhaseId}`;
      j.supersededAt = Date.now();
      delete j.issue;
      delete j.issueAt;
      delete j.issueKind;
      count++;
    }
    if (count > 0) save('phase-aux-superseded', { phase: approvedPhaseId, count });
    return count;
  }

  async function briefOwner(key, event, summaryText, actions = [], { urgent = false, dispatchLead = true, inputSha = null } = {}) {
    if (cfg.proactiveLeadBriefs === false) return false;
    s.briefedSignatures ??= [];
    if (s.briefedSignatures.includes(key)) return false;
    s.briefedSignatures.push(key);
    if (s.briefedSignatures.length > 100) s.briefedSignatures = s.briefedSignatures.slice(-100);
    const briefId = `brief-${createHash('sha256').update(String(key)).digest('hex').slice(0, 12)}`;
    const lead = role('lead');
    const cleanActions = Array.isArray(actions) ? actions.slice(0, 6) : [];
    writeProactiveLeadMessage(dir, {
      id: briefId,
      text: summaryText,
      accountProfile: lead?.profileId || null,
      actions: cleanActions,
      event,
      urgent,
    });
    save('owner-briefed', { key, event, briefId, urgent });
    if (dispatchLead && lead && !s.manualPause && !s.stopRequested && !blockedAccountKeys.has(lead.accountKey) && s.quotaState?.status !== 'exhausted') {
      const busyLead = Object.values(s.jobs || {}).some(
        (k) => k.agent === lead.name && ['pending', 'intent', 'sent'].includes(k.status) && k.kind !== 'intro'
      );
      const freshLs = listAgents();
      if (!busyLead && ready(lookup(lead, freshLs))) {
        const replyPath = path.join(dir, 'lead-chat-replies', `${briefId}.json`);
        const sha = inputSha || s.candidate || s.baseline || '0'.repeat(40);
        const lj = createJob(
          briefId,
          'owner-brief',
          lead,
          sha,
          `Proactive owner briefing (${event}): ${summaryText}\nRead ${path.join(dir, 'team-status.json')} (and latest findings/evidence if relevant). Explain the situation clearly and concisely in ${reportLang === 'fa' ? 'Persian' : reportLang} as the owner's Tech Lead, and highlight the recommended option button(s). Atomically write UTF-8 JSON {"id":"${briefId}","at":"<ISO>","role":"lead","proactive":true,"urgent":${Boolean(urgent)},"event":${JSON.stringify(event)},"accountProfile":${JSON.stringify(lead.profileId || 'default')},"text":"<your concise briefing>","actions":${JSON.stringify(cleanActions)}} to ${JSON.stringify(replyPath)}. Also write reportPath JSON {"jobId":"${briefId}","attempt":<attempt>,"inputSha":"${sha}","status":"DONE","summary":"briefing delivered"}. Do NOT edit source code, state, or dispatch agents.`,
          { event, briefId, urgent }
        );
        try {
          await dispatch(lj, freshLs);
        } catch {}
      }
    }
    return true;
  }

  async function advanceOwnerBriefs(ls) {
    for (const j of Object.values(s.jobs || {})) {
      if (j.kind !== 'owner-brief' || !['intent', 'sent'].includes(j.status)) continue;
      const a = agent(j.agent);
      const l = lookup(a, ls);
      const r = readReport(j);
      if (r && ready(l)) {
        accept(j, r);
        continue;
      }
      if (ready(l) && Date.now() - (j.sentAt || j.createdAt || 0) > cfg.idleGraceSeconds * 1000) {
        // Never stall or supervise a briefing job; deterministic fallback message is already visible.
        j.status = 'accepted';
        j.report = { status: 'DONE', summary: 'Fallback briefing retained (Lead ended idle)' };
        save('owner-brief-finalized', { id: j.id });
      }
    }
  }

  function applyReviewLimitSetting(target, source) {
    const n = Number(target);
    must(Number.isInteger(n) && n >= 1 && n <= 6, 'Review limit must be an integer between 1 and 6');
    s.reviewLimitOverride = n;
    save('review-limit-updated', { limit: n, source });
    const eff = effectiveMaxReviewRounds(s, cfg);
    return `Review round limit set to ${n} (effective max: ${eff})`;
  }

  function applyStrictnessSetting(target, source) {
    must(['strict', 'balanced', 'mvp'].includes(target), "Strictness must be 'strict', 'balanced', or 'mvp'");
    s.reviewStrictness = target;
    save('review-strictness-updated', { strictness: target, source });
    return `Review strictness set to '${target}'`;
  }

  function applyClearCooldown(target, ls, source) {
    const t = (target || 'all').trim();
    const cleared = [];
    const requeued = [];
    if (t === 'all') {
      for (const j of Object.values(s.jobs || {})) {
        if (j.cooldownUntil || j.issueKind === 'provider_cooldown') {
          delete j.cooldownUntil;
          clearIssue(j);
          cleared.push(j.id);
        }
      }
      delete s.providerBackoff;
    } else {
      const j = s.jobs?.[t];
      must(j, `Unknown job '${t}'`);
      delete j.cooldownUntil;
      const a = agent(j.agent);
      const prov = a?.provider || j.provider;
      if (prov && s.providerBackoff?.provider === prov) delete s.providerBackoff;
      if (j.issueKind === 'provider_cooldown') {
        clearIssue(j);
        cleared.push(j.id);
      }
      if (
        ['intent', 'sent'].includes(j.status) &&
        !readReport(j) &&
        a &&
        ready(lookup(a, ls)) &&
        j.attempt < 1 + cfg.maxRetries
      ) {
        j.status = 'pending';
        j.body += '\nRecovery: provider cooldown cleared; check provider availability and complete assigned work.';
        delete j.blockedSince;
        requeued.push(j.id);
      }
    }
    save('provider-cooldown-cleared', { target: t, cleared, requeued, source });
    return requeued.length
      ? `Cleared cooldown and re-queued: ${requeued.join(', ')}`
      : (cleared.length ? `Cleared cooldown for: ${cleared.join(', ')}` : `Cleared provider cooldown (${t})`);
  }

  async function briefReviewLimit(p, maxRounds, findings, fromLabel = 'بازبینی فاز') {
    if (!p) return;
    const fList = Array.isArray(findings) ? findings : [];
    const preview = fList
      .slice(0, 3)
      .map((f, i) => `${i + 1}) ${typeof f === 'string' ? f : f?.message || JSON.stringify(f)}`)
      .join('\n');
    const txt = `پروژه در ${fromLabel} برای فاز «${p.title || p.id}» به سقف بازبینی (${s.revision}/${maxRounds}) رسید.\n${preview ? `ایرادهای باقی‌مانده:\n${preview}\n` : ''}برای ادامه یکی از گزینه‌های زیر را انتخاب کنید یا در چت دستور دهید:`;
    await briefOwner(
      `review-limit:${p.id}:r${s.revision}:max${maxRounds}`,
      'REVIEW_LIMIT',
      txt,
      [
        { label: 'دور بعدی همین فاز', action: 'reopen-phase', target: p.id, style: 'good' },
        { label: 'سقف بازبینی ۶', action: 'set-review-limit', target: '6', style: 'chip' },
        { label: 'بازبینی MVP', action: 'set-strictness', target: 'mvp', style: 'chip' },
      ],
      { urgent: true, dispatchLead: true, inputSha: s.candidate }
    );
  }

  function updateMemory() {
    const idx = refreshMemoryIncremental(s.candidatePath, cfg.codeMemory || {}, currentMemory);
    s.memory = {
      sha: idx.sha,
      mode: idx.mode,
      incremental: Boolean(idx.incremental),
      semanticGuarantee: false,
      symbols: idx.symbols.length,
      files: idx.files,
      skipped: idx.skipped.length,
    };
    save('memory-indexed', s.memory);
    return idx;
  }

  async function quotas(force = false) {
    if (!force && cachedQuota && Date.now() - lastProbe < pollSec * 1000) return cachedQuota;
    cachedQuota = await probeQuotas(cfg, opts.profiles);
    lastProbe = Date.now();
    s.quota = {
      checkedAt: new Date().toISOString(),
      policy: quotaPolicy,
      stopRemainingPercent: stopPct,
      dispatchRemainingPercent: dispatchPct,
      accounts: cachedQuota,
    };
    save('quota', {
      policy: quotaPolicy,
      accounts: cachedQuota.map((x) => ({
        accountKey: x.accountKey,
        provider: x.provider,
        telemetryType: x.telemetryType,
        remaining: x.remaining,
      })),
    });
    const line = cachedQuota
      .map((x) => `${x.name}: ${x.remaining === null ? x.telemetryType.toUpperCase() : `${x.remaining.toFixed(2)}%`}`)
      .join(' | ');
    console.log(line);
    return cachedQuota;
  }

  function activeExecutingAgents(ls, { includeLeadWithoutJob = false } = {}) {
    const out = [];
    for (const a of s.agents) {
      if (a.mode === 'headless') {
        const proc = headlessProcs.get(a.name);
        if (proc && !proc.exited) out.push(a.name);
        continue;
      }
      const l = lookup(a, ls);
      if (l?.agent_status !== 'working') continue;
      if (a.role === 'lead' && !includeLeadWithoutJob) {
        const hasLeadJob = Object.values(s.jobs || {}).some(
          (j) => j.agent === a.name && ['intent', 'sent'].includes(j.status) && ['intro', 'advice', 'final'].includes(j.kind)
        );
        if (!hasLeadJob) continue;
      }
      out.push(a.name);
    }
    return out;
  }

  function updateControlDrain(ls, requested) {
    const stillExecuting = activeExecutingAgents(ls, { includeLeadWithoutJob: false });
    const prev = s.controlStatus;
    const completed = stillExecuting.length === 0;
    const next = {
      requested,
      requestedAt: prev?.requested === requested ? prev.requestedAt : Date.now(),
      completed,
      completedAt: completed ? (prev?.completed ? prev.completedAt : Date.now()) : null,
      stillExecuting,
    };
    const changed =
      !prev ||
      prev.requested !== next.requested ||
      prev.completed !== next.completed ||
      JSON.stringify(prev.stillExecuting) !== JSON.stringify(next.stillExecuting);
    if (changed) {
      s.controlStatus = next;
      save(completed ? `${requested}-completed` : `${requested}-draining`, { stillExecuting });
    }
    return next;
  }

  function interrupts(ls, why, { onlyAccountKeys = null, skipIdleLead = true } = {}) {
    s.interrupts ??= {};
    const acctFilter = Array.isArray(onlyAccountKeys) && onlyAccountKeys.length ? new Set(onlyAccountKeys) : null;
    for (const a of s.agents) {
      if (acctFilter && !acctFilter.has(a.accountKey)) continue;
      if (skipIdleLead && a.role === 'lead') {
        const hasLeadJob = Object.values(s.jobs || {}).some(
          (j) => j.agent === a.name && ['intent', 'sent'].includes(j.status) && ['intro', 'advice', 'final'].includes(j.kind)
        );
        if (!hasLeadJob) continue;
      }
      if (a.mode === 'headless') {
        const proc = headlessProcs.get(a.name);
        if (proc && !proc.exited && !s.interrupts[a.name]) {
          s.interrupts[a.name] = { at: Date.now(), why };
          save('interrupt-intent', { agent: a.name, why, mode: 'headless' });
          try {
            proc.child.kill('SIGTERM');
            save('interrupt-requested', { agent: a.name, mode: 'headless' });
          } catch {
            note(`Unable to terminate headless worker ${a.name}.`);
          }
        }
        continue;
      }
      const l = lookup(a, ls);
      if (l?.agent_status === 'working' && !s.interrupts[a.terminalId]) {
        s.interrupts[a.terminalId] = { at: Date.now(), why };
        save('interrupt-intent', { agent: a.name, why });
        try {
          sendSoftInterrupt(a.name);
          save('interrupt-requested', { agent: a.name });
        } catch {
          note(`Soft interrupt not confirmed for ${a.label}; stop manually.`);
        }
      }
    }
  }

  let blockedAccountKeys = new Set();

  async function gate(ls) {
    const rows = await quotas();
    const onExhausted = cfg.quota?.onExhausted || 'pause_all';
    const autoResume = Boolean(cfg.quota?.autoResume);

    if (s.stopRequested) {
      interrupts(ls, 'user stop');
      const drain = updateControlDrain(ls, 'stop');
      note(
        drain.completed
          ? 'Stop completed safely; recoverable state preserved.'
          : `Stopping project; still executing: ${drain.stillExecuting.join(', ')}`
      );
      return false;
    }
    if (s.manualPause) {
      interrupts(ls, 'user pause');
      const drain = updateControlDrain(ls, 'pause');
      note(
        drain.completed
          ? 'Manually paused; all managed executions stopped. Resume via CLI, dashboard, or Tech Lead.'
          : `Pausing project; still executing: ${drain.stillExecuting.join(', ')}`
      );
      return false;
    }
    if (s.controlStatus) {
      delete s.controlStatus;
    }

    const stopCheck = evaluateQuotaGate(rows, stopPct, quotaPolicy);
    if (!stopCheck.allowed) {
      const blocked = stopCheck.blockedAccounts || [];
      blockedAccountKeys = new Set(blocked.map((b) => b.accountKey));
      const summary = formatQuotaBlockers(blocked) || stopCheck.reason;
      const alreadySame =
        s.quotaState?.status === 'exhausted' &&
        JSON.stringify((s.quotaState.blockedAccounts || []).map((b) => b.accountKey).sort()) ===
          JSON.stringify([...blockedAccountKeys].sort());
      if (!alreadySame) {
        s.quotaState = {
          status: 'exhausted',
          onExhausted,
          blockedAccounts: blocked,
          since: new Date().toISOString(),
          autoResumeEligible: autoResume,
          recoveredReady: false,
        };
        save('quota-paused', { onExhausted, blockedAccounts: blocked.map((b) => ({ accountKey: b.accountKey, remaining: b.remaining, resetAt: b.resetAt })) });
        await briefOwner(
          `quota-paused:${[...blockedAccountKeys].sort().join(',')}:${blocked.map((b) => b.resetAt || '').join(',')}`,
          'quota-paused',
          `پروژه به‌دلیل کاهش سهمیه متوقف شد.\nاکانت(های) درگیر: ${summary}\nبعد از بازگشت سهمیه، روی «ادامه / بازیابی» بزنید یا دستور دهید.`,
          [{ label: 'ادامه / بازیابی', action: 'resume', target: null, style: 'good' }],
          { urgent: true, dispatchLead: false }
        );
      }
      if (onExhausted === 'continue_independent') {
        const affected = [...blockedAccountKeys];
        interrupts(ls, 'quota low on shared account', { onlyAccountKeys: affected });
        note(`Account quota exhausted (${summary}); holding affected accounts while independent healthy accounts continue.`);
        return true;
      }
      if (onExhausted === 'wait_provider') {
        interrupts(ls, 'quota low on affected provider', { onlyAccountKeys: [...blockedAccountKeys] });
        note(`Waiting for quota recovery (${summary}); affected provider paused.`);
        return false;
      }
      interrupts(ls, 'quota low or unavailable');
      note(`Quota low or unknown (${summary}); no dispatch, soft stop requested.`);
      return false;
    }

    blockedAccountKeys = new Set();
    const dispatchCheck = evaluateQuotaGate(rows, dispatchPct, quotaPolicy);
    if (!dispatchCheck.allowed) {
      const blocked = dispatchCheck.blockedAccounts || [];
      blockedAccountKeys = new Set(blocked.map((b) => b.accountKey));
      s.quotaState = {
        status: 'reserve',
        onExhausted,
        blockedAccounts: blocked,
        since: s.quotaState?.status === 'reserve' ? s.quotaState.since : new Date().toISOString(),
        autoResumeEligible: autoResume,
        recoveredReady: false,
      };
      if (onExhausted === 'continue_independent') {
        note(`Quota reserve buffer active for some accounts (${dispatchCheck.reason}); independent healthy accounts may continue.`);
        return true;
      }
      note(`Quota reserve buffer active (${dispatchCheck.reason}): no new dispatch.`);
      return false;
    }

    if (s.quotaState?.status === 'exhausted') {
      if (autoResume) {
        delete s.quotaState;
        s.paused = null;
        save('quota-auto-resumed');
      } else {
        if (!s.quotaState.recoveredReady) {
          s.quotaState.recoveredReady = true;
          save('quota-recovered-waiting-resume');
        }
        note('Account quota has recovered above dispatch threshold. Resume via CLI, dashboard, or Tech Lead to continue.');
        return false;
      }
    } else if (s.quotaState?.status === 'reserve') {
      delete s.quotaState;
      s.paused = null;
      save('reserve-restored');
    }

    if (Object.keys(s.interrupts || {}).length) {
      s.interrupts = {};
      save('reserve-restored');
    }
    return true;
  }

  function createJob(id, kind, a, inputSha, body, extra = {}) {
    if (s.jobs[id]) return s.jobs[id];
    must(a, 'Target agent not allocated');
    const j = {
      id,
      kind,
      agent: a.name,
      inputSha,
      body,
      status: 'pending',
      attempt: 0,
      createdAt: Date.now(),
      ...extra,
    };
    s.jobs[id] = j;
    save('job-created', { id, kind, agent: a.name });
    return j;
  }

  const reportFile = (j) => path.join(reportDir, `${j.id}-a${j.attempt}.json`);

  function readReport(j) {
    if (!j.attempt) return null;
    try {
      const r = normalizeReportArrays(readJson(reportFile(j)));
      return r.jobId === j.id &&
        r.attempt === j.attempt &&
        r.inputSha === j.inputSha &&
        ['DONE', 'BLOCKED', 'APPROVED', 'CHANGES_REQUIRED'].includes(r.status)
        ? r
        : null;
    } catch {
      return null;
    }
  }

  function issue(j, m, why = 'attention') {
    if (j.issue !== m) {
      j.issue = m;
      j.issueAt = Date.now();
      j.issueKind = why;
      save('job-issue', { id: j.id, reason: m });
      note(`${j.id}: ${m}`);
    }
  }

  function clearIssue(j) {
    if (j.issue) {
      delete j.issue;
      delete j.issueAt;
      delete j.issueKind;
      save('job-progress', { id: j.id });
    }
  }

  function accept(j, r) {
    j.status = 'accepted';
    j.report = r;
    delete j.issue;
    save('job-accepted', { id: j.id, status: r.status });
  }

  function schemaFor(j) {
    const common = { jobId: j.id, attempt: j.attempt, inputSha: j.inputSha, status: 'DONE', summary: 'actual summary' };
    if (j.kind === 'roadmap') {
      return { ...common, phases: [{ id: 'p01', title: '...', objective: '...', acceptance: ['...'] }] };
    }
    if (j.kind === 'plan') {
      return {
        ...common,
        workerCount: 1,
        tasks: [{ id: 'task01', objective: '...', scope: ['src/module'], dependsOn: [], profile: cfg.workerProfiles[0].id }],
        ...(j.recoveryPlan ? { coverage: [{ oldTask: 'unfinished-task-id', newTasks: ['task01'] }] } : {}),
      };
    }
    if (j.kind === 'worker' || j.kind === 'merge-repair') {
      return {
        ...common,
        status: j.kind === 'worker' ? 'DONE or BLOCKED' : 'DONE',
        commit: 'full SHA',
        tests: [{ command: '...', exitCode: 0 }],
        unrunChecks: [],
        ...(j.kind === 'worker'
          ? { blocker: { kind: 'scope | dependency | environment (only if BLOCKED)', requiredPaths: ['exact/repo-relative/path'] } }
          : {}),
      };
    }
    if (j.kind === 'review' || j.kind === 'review-slice') {
      return {
        ...common,
        status: 'APPROVED or CHANGES_REQUIRED',
        findings: [{ message: 'blocking issue (empty array for APPROVED)', scope: ['path/to/affected/file'], scopeComplete: false }],
        tests: [{ command: '...', exitCode: 0 }],
        duplicateDispositions: [{ key: 'exact duplicate key', reason: 'evidence for intentional reuse or exception' }],
        unrunChecks: [],
      };
    }
    if (j.kind === 'supervise' || j.kind === 'advice') {
      return { ...common, decision: j.kind === 'advice' ? 'RETRY or WAIT or ESCALATE or MANUAL or REPLAN' : 'RETRY or WAIT or ESCALATE or MANUAL', reason: '...', advice: '...' };
    }
    return common;
  }

  async function dispatch(j, ls) {
    if (j.status !== 'pending') return false;
    let a = agent(j.agent);
    if (!ready(lookup(a, ls))) {
      issue(j, 'Agent not verified and ready', 'session');
      return false;
    }
    if (!(await gate(ls))) return false;
    // Quota-aware opt-in account pool rebalancing (never interrupts focused Lead or busy jobs).
    const liveBefore = lookup(a, ls);
    const poolCfg = cfg.quota?.accountPools?.[a.provider];
    const allowBalance = Array.isArray(poolCfg) && poolCfg.length >= 2 && j.kind !== 'intro' && !(a.role === 'lead' && liveBefore?.focused === true);
    if (allowBalance && cachedQuota) {
      s.rrCounters ??= {};
      const choice = selectPoolAccount(a, cfg, cachedQuota, opts.profiles, s.rrCounters);
      if (choice) {
        const adapter = getProvider(a.provider);
        if (adapter) {
          if (typeof choice.nextCursor === 'number') s.rrCounters[a.provider] = choice.nextCursor;
          const sw = await switchAgentAccount(s, a, choice, adapter, save, {
            pollAttempts: opts.reconcilePollAttempts ?? 15,
            pollDelayMs: opts.reconcilePollDelayMs ?? 1000,
            settleMs: opts.accountSwitchSettleMs ?? 2500,
            restartInPane: a.mode !== 'headless',
          });
          if (!sw.restarted && a.mode !== 'headless') {
            issue(j, `Switched ${a.label} to account '${choice.profileId}', awaiting Herdr readiness`, 'session');
            return false;
          }
          const freshLs = listAgents();
          if (!ready(lookup(a, freshLs))) {
            issue(j, `Agent ${a.label} not ready after account switch`, 'session');
            return false;
          }
        }
      }
    }
    if (blockedAccountKeys.has(a.accountKey)) {
      issue(j, `Account quota unavailable for ${a.label} (${a.accountKey}); waiting for recovery`, 'quota');
      return false;
    }
    j.accountProfile = a.profileId || 'default';
    j.attempt++;
    j.sentAt = Date.now();
    j.status = 'intent';
    j.provider = a.provider;
    j.model = a.model;
    j.effort = a.effort;
    if (j.kind === 'worker' || j.kind === 'merge-repair') {
      j.trailers = makeTrailers(j, a);
    }
    delete j.issue;
    delete j.issueAt;
    delete j.issueKind;
    const specPath = path.join(jobsDir, `${j.id}-a${j.attempt}.json`);
    const spec = {
      ...j,
      role: a.role,
      provider: a.provider,
      providerName: a.providerName,
      model: a.model,
      effort: a.effort,
      worktree: a.cwd,
      branch: a.branch,
      reportPath: reportFile(j),
      reportSchema: schemaFor(j),
      manifest: path.join(dir, 'manifest.json'),
      state: path.join(dir, 'controller.json'),
      request: requestFile,
      codeMemory: currentMemory,
      architectureMemory: path.join(dir, 'architecture-memory.json'),
      taskMemory: path.join(dir, 'task-memory.json'),
      memoryTool: path.join(s.kit, 'src', 'memory.mjs'),
      writeReportHelper: `node "${path.join(s.kit, 'bin', 'phaseherd.mjs')}" helper write-report --spec "${specPath}" --input <draft.json>`,
      commitHelper: (j.kind === 'worker' || j.kind === 'merge-repair')
        ? `node "${path.join(s.kit, 'bin', 'phaseherd.mjs')}" helper commit --spec "${specPath}" --message "<commit message>"`
        : null,
    };
    atomicWrite(specPath, spec);
    save('dispatch-intent', { id: j.id, attempt: j.attempt });
    const prompt = `Controller job ${j.id} attempt ${j.attempt}. Read ${JSON.stringify(specPath)} and ${JSON.stringify(path.join(s.kit, 'roles', `${a.role}.md`))}. Follow the job spec exactly. Only the controller dispatches. Write the specified report atomically, then stop. Do not wait actively or launch another agent. Preserve partial work on resume.`;
    if (a.mode === 'headless') {
      const adapter = getProvider(a.provider);
      if (!adapter || typeof adapter.buildHeadlessCommand !== 'function') {
        issue(j, `Provider '${a.provider}' does not support headless execution`, 'session');
        return false;
      }
      const cmdSpec = adapter.buildHeadlessCommand({
        model: a.model,
        variant: a.variant || (a.effort !== 'provider-default' ? a.effort : null),
        cwd: a.cwd,
        title: `${j.id}-a${j.attempt}`,
        prompt,
      });
      const bin = resolveBin(a.provider, process.env) || cmdSpec.exe;
      const spawnSpec = spawnArgsFor(bin, cmdSpec.args);
      const logPath = path.join(reportDir, `${j.id}-a${j.attempt}-headless.log`);
      const fd = fs.openSync(logPath, 'w');
      try {
        const child = spawn(spawnSpec.exe, spawnSpec.args, {
          cwd: a.cwd,
          env: {
            ...process.env,
            PHASEHERD_MANIFEST: path.join(dir, 'manifest.json'),
            GIT_AUTHOR_NAME: a.name,
            GIT_AUTHOR_EMAIL: `${a.name}@local.invalid`,
            GIT_COMMITTER_NAME: a.name,
            GIT_COMMITTER_EMAIL: `${a.name}@local.invalid`,
          },
          stdio: ['ignore', fd, fd],
          windowsHide: true,
          windowsVerbatimArguments: spawnSpec.windowsVerbatimArguments,
        });
        const tracker = { child, exited: false, exitCode: null, logPath };
        child.on('exit', (code) => {
          tracker.exited = true;
          tracker.exitCode = code;
          try { fs.closeSync(fd); } catch {}
        });
        child.on('error', (err) => {
          tracker.exited = true;
          tracker.error = err.message;
          try { fs.closeSync(fd); } catch {}
        });
        headlessProcs.set(a.name, tracker);
        j.status = 'sent';
        j.headlessLog = logPath;
        save('dispatch-sent', { id: j.id, attempt: j.attempt, mode: 'headless' });
        return true;
      } catch (err) {
        try { fs.closeSync(fd); } catch {}
        issue(j, `Headless dispatch failed: ${err.message}`, 'uncertain');
        return false;
      }
    }
    try {
      sendPrompt(a.name, prompt);
      j.status = 'sent';
      save('dispatch-sent', { id: j.id, attempt: j.attempt });
      return true;
    } catch {
      if (j.kind === 'owner-brief') {
        j.status = 'accepted';
        j.report = { status: 'DONE', summary: 'Fallback briefing retained (Lead delivery unavailable)' };
        save('owner-brief-fallback-retained', { id: j.id });
        return false;
      }
      issue(j, 'Delivery uncertain; do not resend while agent may be working', 'uncertain');
      return false;
    }
  }

  async function progress(j, ls, validate, allowBlock = false) {
    if (j.status === 'accepted') return j.report;
    if (j.status === 'pending') {
      await dispatch(j, ls);
      return null;
    }
    const a = agent(j.agent);
    const l = lookup(a, ls);
    if (!l) {
      issue(j, 'Session missing or terminal identity changed; rebind required', 'session');
      return null;
    }
    const r = readReport(j);
    if (r && ready(l)) {
      if (r.status === 'BLOCKED' && !allowBlock) {
        issue(j, r.summary || 'Agent reported BLOCKED', 'report');
        if (classifyBlocker(j, r, s.protectedPaths || []).kind === 'environment') {
          await briefOwner(
            `env-blocker:${j.id}:a${j.attempt}`,
            'waiting_environment',
            `تسک «${j.id}» به‌دلیل مشکل محیطی/سرویس بیرونی متوقف شده است:\n${r.summary || j.issue}\nپس از رفع مشکل محیطی (مثل دیتابیس یا داکر) می‌توانید تست را دوباره اجرا کنید.`,
            [{ label: 'دوباره تست کن', action: 'retry', target: j.id, style: 'good' }],
            { urgent: true, dispatchLead: true, inputSha: j.inputSha }
          );
        }
        return null;
      }
      try {
        validate(r);
        accept(j, r);
        return r;
      } catch (e) {
        issue(j, `Invalid report/evidence: ${e.message}`, 'invalid');
        return null;
      }
    }
    if (j.kind === 'intro') return null;
    // Recover from transient 'uncertain' prompt delivery without stalling forever.
    if (j.issueKind === 'uncertain') {
      if (l.agent_status === 'working' || r) {
        clearIssue(j);
      } else if (ready(l) && Date.now() - (j.issueAt || j.sentAt || 0) > cfg.idleGraceSeconds * 1000 && !j.uncertainRetried) {
        j.uncertainRetried = true;
        j.status = 'pending';
        clearIssue(j);
        save('uncertain-delivery-recovered', { id: j.id, attempt: j.attempt });
        return null;
      }
    }
    if (l.agent_status === 'working') {
      // Detect OpenCode free-tier countdowns early to avoid burning Codex quota on Supervisor/Strategist.
      if (a.provider === 'opencode' && a.mode !== 'headless' && Date.now() - (j.lastCooldownProbeAt || 0) > 20000) {
        j.lastCooldownProbeAt = Date.now();
        try {
          const cd = detectOpenCodeCooldown(readVisible(a.name, 16));
          if (cd) {
            j.cooldownUntil = cd.until;
            s.providerBackoff = { provider: 'opencode', until: cd.until, reason: cd.reason };
            issue(j, cd.reason, 'provider_cooldown');
            save('provider-cooldown-detected', { id: j.id, provider: 'opencode', until: new Date(cd.until).toISOString(), reason: cd.reason });
            await briefOwner(
              `cooldown:${j.id}:a${j.attempt}`,
              'provider_cooldown',
              `سرویس OpenCode روی تسک «${j.id}» موقتاً در حالت محدودیت نرخ قرار گرفت (${cd.reason}).\nسیستم به‌صورت امن منتظر می‌ماند تا کردیت پولی مصرف نشود. اگر آی‌پی یا محدودیت برطرف شده می‌توانید الان دوباره چک کنید.`,
              [
                { label: 'الان دوباره چک کن', action: 'clear-cooldown', target: j.id, style: 'good' },
                { label: 'پاک‌کردن همهٔ کول‌داون‌ها', action: 'clear-cooldown', target: 'all', style: 'chip' },
              ],
              { urgent: true, dispatchLead: false, inputSha: j.inputSha }
            );
            return null;
          }
        } catch {}
      }
      if (j.issueKind === 'provider_cooldown' && j.cooldownUntil && Date.now() >= j.cooldownUntil) {
        delete j.cooldownUntil;
        if (s.providerBackoff?.provider === 'opencode') delete s.providerBackoff;
        clearIssue(j);
      }
      if (Date.now() - j.sentAt > cfg.jobTimeoutMinutes * 60000 && j.issueKind !== 'provider_cooldown') {
        issue(j, 'Job exceeded timeout; inspect active tool before retry', 'timeout');
      } else if (j.issueKind === 'idle' || j.issueKind === 'blocked') {
        clearIssue(j);
      }
      return null;
    }
    if (l.agent_status === 'blocked') {
      j.blockedSince ??= Date.now();
      if (Date.now() - j.blockedSince > cfg.blockedGraceSeconds * 1000) {
        issue(j, 'Agent reports blocked; supervisor may inspect (no automatic approvals)', 'blocked');
      }
      return null;
    }
    // Keep provider_cooldown intact even when OpenCode returns idle while its rate-limit timer is still active.
    if (j.issueKind === 'provider_cooldown' && j.cooldownUntil && Date.now() < j.cooldownUntil) {
      return null;
    }
    if (j.issueKind === 'provider_cooldown' && j.cooldownUntil && Date.now() >= j.cooldownUntil) {
      delete j.cooldownUntil;
      if (s.providerBackoff?.provider === a.provider) delete s.providerBackoff;
      clearIssue(j);
    }
    j.blockedSince = null;
    if (ready(l) && Date.now() - j.sentAt > cfg.idleGraceSeconds * 1000) {
      issue(j, 'Idle without a valid completion report', 'idle');
    }
    return null;
  }

  const auxiliary = (j) => ['supervise', 'advice', 'owner-brief'].includes(j.kind);

  function retry(j, ls, reason, advice = '') {
    must(j && ['intent', 'sent'].includes(j.status) && !auxiliary(j), 'Only an unaccepted primary job may be retried');
    const a = agent(j.agent);
    must(ready(lookup(a, ls)), 'Target must be verified idle/done; do not interrupt or duplicate an active job');
    const r = readReport(j);
    must(
      !r || r.status === 'BLOCKED' || ['invalid', 'report', 'provider_cooldown'].includes(j.issueKind),
      'A valid completion report is present; controller must validate it instead of retrying'
    );
    if (j.kind === 'worker' && detectScopeConflict(j, r, s.protectedPaths || [])) {
      throw Error('Task has a scope/dependency conflict; retrying the unchanged scope cannot resolve it. Use recover replan-task instead');
    }
    must(j.attempt < 1 + cfg.maxRetries, 'Retry limit reached; manual inspection required');
    if (j.kind === 'worker') {
      must(git(a.cwd, 'branch', '--show-current') === a.branch && ancestry(a.cwd, j.inputSha, head(a.cwd)), 'Worker branch changed unexpectedly');
    }
    if (['review', 'review-slice'].includes(j.kind)) {
      must(candidate() === j.inputSha, 'Review target changed');
    }
    j.status = 'pending';
    j.body += `\nRecovery: ${reason}. Inspect existing work, preserve edits, do not redo completed operations. ${advice}`;
    delete j.issue;
    delete j.issueAt;
    delete j.issueKind;
    delete j.blockedSince;
    delete j.cooldownUntil;
    if (j.agent && agent(j.agent)?.provider && s.providerBackoff?.provider === agent(j.agent).provider) {
      delete s.providerBackoff;
    }
    save('targeted-retry', { id: j.id, attempt: j.attempt + 1, reason });
    console.log(`RETRY queued: ${j.id}`);
  }

  // Deterministically recover an auxiliary supervise/advice job that stopped idle without a report
  // (e.g., prompt swallowed after pane restart or account switch) instead of stalling silently forever.
  function recoverStalledAux(auxJob, ls) {
    if (!auxJob || !auxiliary(auxJob) || auxJob.status !== 'sent' || auxJob.issueKind !== 'idle') return false;
    if (readReport(auxJob)) return false;
    const auxAgent = agent(auxJob.agent);
    if (!auxAgent || !ready(lookup(auxAgent, ls))) return false;
    if ((auxJob.attempt || 0) >= 2) {
      const sig = `${auxJob.id}|a${auxJob.attempt}|aux-exhausted`;
      if (auxJob.exhaustedSig !== sig) {
        auxJob.exhaustedSig = sig;
        save('aux-retry-limit-reached', { id: auxJob.id, attempt: auxJob.attempt });
        recordAuthorizationRequest(s, {
          category: 'owner_decision',
          target: auxJob.target || auxJob.id,
          reason: `Auxiliary job ${auxJob.id} remained idle without a report after retry. Check ${auxAgent.name} pane or resolve underlying blocker: ${s.jobs[auxJob.target]?.issue || auxJob.issue}`,
          options: ['Retry target', 'Resolve blocker', 'Keep paused'],
          source: 'controller',
        });
        note(`Recoverable wait: ${auxJob.id} stayed idle without a report after auto-retry (check underlying blocker on ${auxJob.target || auxJob.id}).`);
      }
      return false;
    }
    auxJob.status = 'pending';
    auxJob.body += '\nRecovery: Previous attempt ended idle without writing reportPath (prompt may have arrived during CLI startup). Inspect evidence and write the JSON report atomically now.';
    delete auxJob.issue;
    delete auxJob.issueAt;
    delete auxJob.issueKind;
    delete auxJob.blockedSince;
    save('aux-deterministic-retry', { id: auxJob.id, attempt: auxJob.attempt + 1, reason: 'idle without report' });
    console.log(`AUX RETRY queued: ${auxJob.id}`);
    return true;
  }

  async function supervise(ls) {
    const troubled = Object.values(s.jobs).filter(
      (j) =>
        !auxiliary(j) &&
        j.issue &&
        ['sent', 'intent'].includes(j.status) &&
        !['intro', 'final', 'session'].includes(j.kind) &&
        j.issueKind !== 'session' &&
        j.issueKind !== 'provider_cooldown' &&
        (!s.replanRequest || (s.stage === 'RECOVERY_PLAN' && j.recoveryPlan === true))
    );
    for (const j of troubled) {
      const scopeReplanEligible =
        s.stage === 'WORK' &&
        j.kind === 'worker' &&
        cfg.autoScopeReplan !== false &&
        canRequestScopeReplan(s, cfg) &&
        detectScopeConflict(j, readReport(j), s.protectedPaths || []);
      if (j.attempt >= 1 + cfg.maxRetries && !scopeReplanEligible) {
        const sig = createHash('sha256')
          .update(`${j.id}|${j.attempt}|${j.issue || ''}|${j.issueKind || ''}`)
          .digest('hex')
          .slice(0, 16);
        if (j.exhaustedSig === sig) {
          continue;
        }
        j.exhaustedSig = sig;
        save('retry-limit-reached', { id: j.id, attempt: j.attempt, signature: sig });
        // Escalate once to Tech Lead advice for unresolved failures before asking the owner.
        const lead = role('lead');
        if (lead && !j.leadExhaustedAdviceId) {
          const aid = `${j.id}-exhausted-lead-a${j.attempt}`;
          const busyLead = Object.values(s.jobs).some((k) => k.agent === lead.name && k.id !== aid && ['sent', 'intent'].includes(k.status));
          if (!busyLead) {
            const lj = createJob(
              aid,
              'advice',
              lead,
              j.inputSha,
              `Job ${j.id} reached its retry cap (${j.attempt} attempts) with issue: ${j.issue}. Review the failure evidence read-only and advise the owner concisely without modifying source or state. Return RETRY only if a genuinely new safe fix exists, ESCALATE/MANUAL to wait for owner guidance.`,
              { target: j.id }
            );
            j.leadExhaustedAdviceId = aid;
            save('lead-exhausted-escalation', { id: j.id, adviceJob: aid });
            await progress(
              lj,
              ls,
              (rep) => must(rep.status === 'DONE' && ['RETRY', 'WAIT', 'ESCALATE', 'MANUAL'].includes(rep.decision) && str(rep.reason) && typeof rep.advice === 'string', 'Invalid lead advice'),
              true
            );
            return;
          }
        }
        recordAuthorizationRequest(s, {
          category: 'owner_decision',
          target: j.id,
          reason: `Job ${j.id} reached retry limit (${j.attempt} attempts): ${j.issue}`,
          options: ['Replan task', 'Retry once more', 'Keep paused'],
          source: 'controller',
        });
        save('awaiting-owner-decision', { id: j.id, reason: j.issue });
        note(`Recoverable wait: ${j.id} reached retry limit (${j.attempt} attempts). Preserved state; awaiting Tech Lead/owner decision.`);
        const rlActions = [
          ...(j.kind === 'worker' ? [{ label: 'بازبرنامه‌ریزی تسک', action: 'replan-task', target: j.id, style: 'good' }] : []),
          { label: 'تلاش مجدد', action: 'retry', target: j.id, style: 'chip' },
          { label: 'مکث پروژه', action: 'pause', target: null, style: 'warn' },
        ];
        await briefOwner(
          `retry-limit:${j.id}:${sig}`,
          'retry-limit-reached',
          `تسک «${j.id}» بعد از ${j.attempt} تلاش هنوز به نتیجه نرسیده است:\n${j.issue}\nوضعیت پروژه محفوظ است؛ یکی از گزینه‌های زیر را انتخاب کنید.`,
          rlActions,
          { urgent: true, dispatchLead: false, inputSha: j.inputSha }
        );
        continue;
      }
      // Deterministic first-idle retry: save a Supervisor LLM turn on a clean first idle exit with no report.
      if (
        cfg.deterministicIdleRetry !== false &&
        j.issueKind === 'idle' &&
        j.attempt === 1 &&
        !j.deterministicRetried &&
        !readReport(j) &&
        ready(lookup(agent(j.agent), ls))
      ) {
        j.deterministicRetried = true;
        save('deterministic-retry', { id: j.id, attempt: j.attempt, reason: 'first idle without report' });
        try {
          retry(j, ls, 'deterministic first-idle recovery', 'Inspect worktree and finish the assigned report.');
          return;
        } catch (e) {
          note(`${j.id}: deterministic retry skipped (${e.message})`);
        }
      }
      if (j.supervisedAttempt === j.attempt || Date.now() < (j.superviseAfter || 0)) continue;
      const n = (j.supervisorCountAttempt === j.attempt ? j.supervisorCount : 0) || 0;
      const aid = `${j.id}-supervise-a${j.attempt}-c${n + 1}`;
      const sup = role('supervisor');
      if (!sup) continue;
      const busy = Object.values(s.jobs).some((k) => k.agent === sup.name && k.id !== aid && ['intent', 'sent'].includes(k.status));
      if (busy) continue;
      const sj = createJob(
        aid,
        'supervise',
        sup,
        j.inputSha,
        `Inspect job ${j.id}, current issue: ${j.issue}. Read its existing reports and recent Herdr output if needed. Do not edit or prompt agents. Return RETRY only if safe, WAIT if actually active/quota/network, ESCALATE for technical blockers, MANUAL for permission/uncertain side effects.`,
        { target: j.id }
      );
      const r = await progress(
        sj,
        ls,
        (rep) => must(rep.status === 'DONE' && ['RETRY', 'WAIT', 'ESCALATE', 'MANUAL'].includes(rep.decision) && str(rep.reason) && typeof rep.advice === 'string', 'Invalid supervisor decision'),
        true
      );
      if (!r) {
        if (sj.issue) {
          if (recoverStalledAux(sj, ls)) return;
          note(`Supervisor needs attention: ${sj.id} (target ${j.id}: ${j.issue})`);
        }
        return;
      }
      if (r.decision === 'ESCALATE') {
        const mgr = j.agent === role('strategist').name ? role('lead') : role('strategist');
        const eid = `${j.id}-advice-a${j.attempt}`;
        const busyMgr = Object.values(s.jobs).some((k) => k.agent === mgr.name && k.id !== eid && ['sent', 'intent'].includes(k.status));
        if (busyMgr) return;
        const ej = createJob(
          eid,
          'advice',
          mgr,
          j.inputSha,
          `Read supervisor report and blocker for ${j.id}. Diagnose a safe solution without changing source, scope or permissions yourself. If a worker objective legitimately requires missing scoped files or dependent tasks, choose REPLAN: the controller will plan the unfinished batch with fresh validated scopes, preserve previous commits and enforce protection. Choose MANUAL for real permission, protected-path, quota, or environment decisions. No direct dispatch.`,
          { target: j.id, supervisorReport: r }
        );
        const er = await progress(
          ej,
          ls,
          (rep) => must(rep.status === 'DONE' && ['RETRY', 'WAIT', 'ESCALATE', 'MANUAL', 'REPLAN'].includes(rep.decision) && str(rep.reason) && typeof rep.advice === 'string', 'Invalid escalation advice'),
          true
        );
        if (!er) {
          if (ej.issue) recoverStalledAux(ej, ls);
          return;
        }
        if (er.decision === 'ESCALATE' && mgr.role !== 'lead') {
          const lj = createJob(
            `${j.id}-lead-advice-a${j.attempt}`,
            'advice',
            role('lead'),
            j.inputSha,
            `Provide read-only technical guidance for ${j.id} after supervisor and strategist escalation. No source edits, no dispatch; advise safe retry or MANUAL.`,
            { target: j.id, strategyAdvice: er }
          );
          const lr = await progress(
            lj,
            ls,
            (rep) => must(rep.status === 'DONE' && ['RETRY', 'WAIT', 'ESCALATE', 'MANUAL'].includes(rep.decision) && str(rep.reason) && typeof rep.advice === 'string', 'Invalid lead advice'),
            true
          );
          if (!lr) {
            if (lj.issue) recoverStalledAux(lj, ls);
            return;
          }
          j.supervisedAttempt = j.attempt;
          save('lead-escalation', { id: j.id, decision: lr.decision });
          if (lr.decision === 'RETRY') {
            try { retry(j, listAgents(), 'lead guidance', lr.advice); } catch (e) { note(`${j.id}: ${e.message}`); }
          } else note(`Lead advice: ${lr.reason}`);
          return;
        }
        if (er.decision === 'REPLAN' && j.kind === 'worker' && cfg.autoScopeReplan !== false) {
          try {
            requestScopeReplan(s, cfg, j.id, 'strategist');
            j.supervisedAttempt = j.attempt;
            save('scope-replan-requested', { target: j.id, source: 'strategist' });
          } catch (e) {
            j.supervisedAttempt = j.attempt;
            save('supervisor-escalated', { id: j.id, decision: er.decision });
            note(`Scope replan requires attention: ${e.message}`);
          }
        } else {
          j.supervisedAttempt = j.attempt;
          save('supervisor-escalated', { id: j.id, decision: er.decision });
          if (er.decision === 'RETRY') {
            try { retry(j, listAgents(), 'strategist advice', er.advice); } catch (e) { note(`${j.id}: ${e.message}`); }
          } else note(`Higher-tier advice: ${er.reason}`);
        }
        return;
      }
      j.supervisorCountAttempt = j.attempt;
      j.supervisorCount = n + 1;
      if (r.decision === 'WAIT' && n < 1) {
        j.superviseAfter = Date.now() + 90000;
      } else {
        j.supervisedAttempt = j.attempt;
      }
      save('supervisor-decision', { id: j.id, decision: r.decision, reason: r.reason });
      if (r.decision === 'RETRY') {
        try { retry(j, listAgents(), 'supervisor recovery', r.advice); } catch (e) { note(`${j.id}: ${e.message}`); }
      } else {
        note(`${j.id}: ${r.reason}`);
      }
      return;
    }
  }

  async function commands(ls) {
    s.handledCommands ??= [];
    for (const c of store.pending()) {
      if (s.handledCommands.includes(c.id)) {
        store.complete(c.id, 'Already handled');
        continue;
      }
      let result = 'OK';
      try {
        if (c.action === 'pause') {
          s.manualPause = true;
          s.stopRequested = false;
          s.controlStatus = { requested: 'pause', requestedAt: Date.now(), completed: false, completedAt: null, stillExecuting: activeExecutingAgents(ls) };
          save('user-pause');
          interrupts(ls, 'user pause');
          updateControlDrain(listAgents(), 'pause');
          result = s.controlStatus.completed
            ? 'Paused; all managed executions stopped'
            : `Pausing; still executing: ${s.controlStatus.stillExecuting.join(', ')}`;
        } else if (c.action === 'stop') {
          s.stopRequested = true;
          s.manualPause = true;
          s.controlStatus = { requested: 'stop', requestedAt: Date.now(), completed: false, completedAt: null, stillExecuting: activeExecutingAgents(ls) };
          save('user-stop');
          interrupts(ls, 'user stop');
          updateControlDrain(listAgents(), 'stop');
          result = s.controlStatus.completed
            ? 'Stopped; all managed executions stopped'
            : `Stopping; still executing: ${s.controlStatus.stillExecuting.join(', ')}`;
        } else if (c.action === 'resume') {
          s.manualPause = false;
          s.stopRequested = false;
          delete s.controlStatus;
          if (s.quotaState?.recoveredReady) delete s.quotaState;
          if (s.providerBackoff) delete s.providerBackoff;
          s.paused = null;
          resetReconcileBackoff(s);
          save('user-resume');
          if (cfg.autoReconcile !== false && s.stage !== 'PROVISION' && s.stage !== 'COMPLETE') {
            s.reconciling = true;
            save('reconcile-started', { trigger: 'resume' });
            try {
              const rec = await reconcileTeam(s, cfg, save, {
                allowRestart: true,
                force: true,
                pollAttempts: opts.reconcilePollAttempts ?? 15,
                pollDelayMs: opts.reconcilePollDelayMs ?? 1000,
              });
              result = `Resumed (reconnected=${rec.reconnected.length}, restarted=${rec.restarted.length}, failed=${rec.failed.length})`;
            } finally {
              delete s.reconciling;
              save('reconcile-finished', { trigger: 'resume' });
            }
          }
        } else if (c.action === 'recover-agents') {
          resetReconcileBackoff(s);
          s.reconciling = true;
          save('reconcile-started', { trigger: 'command' });
          try {
            const rec = await reconcileTeam(s, cfg, save, {
              allowRestart: true,
              force: true,
              pollAttempts: opts.reconcilePollAttempts ?? 15,
              pollDelayMs: opts.reconcilePollDelayMs ?? 1000,
            });
            result = `Reconciled (healthy=${rec.healthy.length}, reconnected=${rec.reconnected.length}, restarted=${rec.restarted.length}, failed=${rec.failed.length})`;
          } finally {
            delete s.reconciling;
            save('reconcile-finished', { trigger: 'command' });
          }
        } else if (c.action === 'approve-auth') {
          const resolved = resolveAuthorization(s, c.target, 'approve', { by: 'owner' });
          save('authorization-approved', { id: resolved.id, category: resolved.category, scope: resolved.target });
          result = `Approved ${resolved.id}`;
        } else if (c.action === 'deny-auth') {
          const resolved = resolveAuthorization(s, c.target, 'deny', { by: 'owner' });
          save('authorization-denied', { id: resolved.id, category: resolved.category, scope: resolved.target });
          result = `Denied ${resolved.id}`;
        } else if (c.action === 'lead-consult') {
          must(await gate(ls), 'Quota/paused gate not met');
          s.leadConsultUntil = Date.now() + cfg.leadConsultMinutes * 60000;
          save('lead-consult-window', { until: s.leadConsultUntil });
        } else if (c.action === 'retry') {
          retry(s.jobs[c.target], ls, 'operator requested');
        } else if (c.action === 'sync-preview') {
          const approved = Array.isArray(s.phases) ? s.phases : [];
          must(approved.length > 0, 'No approved phases yet to sync to preview branch');
          const latestSha = approved[approved.length - 1].sha;
          const pv = syncPreviewBranch({ ...s, candidate: latestSha }, cfg, (ev, d) => {
            if (d?.branch) s.previewBranch = d.branch;
            if (d?.sha) s.previewSha = d.sha;
            save(ev, d);
          });
          s.previewBranch = pv.branch;
          s.previewSha = pv.sha;
          save('preview-branch-synced', pv);
          result = pv.error ? pv.error : `Synced ${pv.branch} -> ${String(pv.sha).slice(0, 8)}`;
        } else if (c.action === 'verify-retry') {
          const v = s.verifications?.[c.target];
          must(v && ['failed', 'intent'].includes(v.status), 'No failed/uncertain verification');
          must(candidate() === v.sha, 'Verification target changed');
          must(!s.agents.some((a) => lookup(a, ls)?.agent_status === 'working'), 'Stop active agents before retrying verification');
          s.verificationHistory ??= [];
          s.verificationHistory.push({ key: c.target, previous: v });
          delete s.verifications[c.target];
          save('verification-retry', { key: c.target });
        } else if (c.action === 'rebind') {
          const a = agent(c.target);
          must(a, 'Unknown agent');
          must(await gate(ls), 'Quota/paused gate not met');
          if (a.mode !== 'headless') await provision(s, a, save, { rebind: true });
        } else if (c.action === 'replan-task') {
          if (requestScopeReplan(s, cfg, c.target, 'operator')) {
            save('scope-replan-requested', { target: c.target, source: 'operator' });
          }
        } else if (c.action === 'reopen-phase') {
          must(!s.agents.some((a) => lookup(a, ls)?.agent_status === 'working'), 'Wait for active agents to stop before reopening a phase');
          const res = reopenPhaseTransactional(store, s, cfg, c.target, { source: 'operator', verifyGit: true });
          projection(s);
          result = `Reopened ${res.phase} r${res.previousRevision}->r${res.newRevision} (${res.stage}, max=${res.effectiveMaxReviewRounds})`;
          console.log(`REOPENED: ${result}`);
        } else if (c.action === 'set-review-limit') {
          result = applyReviewLimitSetting(c.target, 'operator');
        } else if (c.action === 'set-strictness') {
          result = applyStrictnessSetting(c.target, 'operator');
        } else if (c.action === 'clear-cooldown') {
          result = applyClearCooldown(c.target, ls, 'operator');
        } else if (c.action === 'escalate-task') {
          const j = s.jobs[c.target];
          must(j && j.kind === 'worker' && ['intent', 'sent', 'pending'].includes(j.status), 'Only an unaccepted worker job can be escalated');
          const oldAgent = agent(j.agent);
          must(!detectScopeConflict(j, readReport(j), s.protectedPaths || []), 'Changing workers cannot resolve scope/dependency conflicts; use recover replan-task instead');
          must(oldAgent && ready(lookup(oldAgent, ls)), 'Current worker must be verified idle before escalation');
          must(await gate(ls), 'Quota/paused gate not met');
          const targetRole = cfg.roles.strategist || cfg.roles.lead;
          const existingEsc = s.agents.find(
            (x) =>
              x.role === 'worker' &&
              x.escalatedFrom &&
              x.name !== oldAgent.name &&
              sameWorktree(x, oldAgent) &&
              x.provider === targetRole.provider &&
              !activeFor(x.name) &&
              ready(lookup(x, ls))
          );
          const escAgent = existingEsc || (await createEscalationAgent(s, cfg, oldAgent, 'strategist', save, opts.profiles));
          j.escalatedFromAgent = oldAgent.name;
          j.agent = escAgent.name;
          j.status = 'pending';
          j.body += '\nOperator-approved escalation: continue this task on the preserved worktree and branch using higher-capability reasoning. Preserve all prior commits and edits.';
          delete j.issue;
          delete j.issueAt;
          delete j.issueKind;
          delete j.blockedSince;
          save('task-escalated', { id: j.id, from: oldAgent.name, to: escAgent.name, provider: escAgent.provider, reused: Boolean(existingEsc) });
        }
      } catch (e) {
        result = `Rejected: ${e.message}`;
        note(result);
      }
      s.handledCommands.push(c.id);
      save('control-handled', { id: c.id, action: c.action, result });
      store.complete(c.id, result);
    }
  }

  function inspectContext(ls) {
    for (const a of s.agents.filter((x) => x.role === 'worker' && x.mode !== 'headless')) {
      if (!lookup(a, ls) || Date.now() - (a.contextCheckedAt || 0) < (cfg.contextCheckSeconds || 60) * 1000) continue;
      a.contextCheckedAt = Date.now();
      const c = parseContext(readVisible(a.name, 12));
      a.contextPercent = c?.percent ?? null;
      a.contextTokens = c?.tokensLabel ?? null;
      save('context-snapshot', { agent: a.name, percent: a.contextPercent, type: 'context_window' });
    }
  }

  async function processLeadRequests(ls) {
    const pending = readPendingLeadRequests(dir);
    if (!pending.length) return;
    s.handledLeadRequests ??= [];
    for (const item of pending) {
      let response;
      try {
        must(!item.error, `Unreadable Lead request: ${item.error}`);
        const req = validateLeadRequest(item.data);
        if (s.handledLeadRequests.includes(req.id)) {
          response = { id: req.id, ok: true, status: 'duplicate', result: 'Already handled', at: new Date().toISOString() };
          archiveLeadRequest(dir, item, response);
          continue;
        }
        let result = 'OK';
        if (req.action === 'status') {
          const snap = writeTeamStatusSnapshot(s, store, summarizeOperationalState(s), cfg);
          result = { operationalState: snap?.operationalState || summarizeOperationalState(s), teamStatusPath: path.join(dir, 'team-status.json') };
        } else if (req.action === 'pause') {
          s.manualPause = true;
          s.stopRequested = false;
          s.controlStatus = { requested: 'pause', requestedAt: Date.now(), completed: false, completedAt: null, stillExecuting: activeExecutingAgents(ls) };
          save('lead-pause-requested', { reqId: req.id, reason: req.reason });
          interrupts(ls, req.reason || 'pause requested via Tech Lead');
          updateControlDrain(listAgents(), 'pause');
          result = s.controlStatus;
        } else if (req.action === 'stop') {
          s.stopRequested = true;
          s.manualPause = true;
          s.controlStatus = { requested: 'stop', requestedAt: Date.now(), completed: false, completedAt: null, stillExecuting: activeExecutingAgents(ls) };
          save('lead-stop-requested', { reqId: req.id, reason: req.reason });
          interrupts(ls, req.reason || 'stop requested via Tech Lead');
          updateControlDrain(listAgents(), 'stop');
          result = s.controlStatus;
        } else if (req.action === 'resume') {
          s.manualPause = false;
          s.stopRequested = false;
          delete s.controlStatus;
          if (s.quotaState?.recoveredReady) delete s.quotaState;
          if (s.providerBackoff) delete s.providerBackoff;
          s.paused = null;
          resetReconcileBackoff(s);
          save('lead-resume-requested', { reqId: req.id, reason: req.reason });
          result = 'Resume requested; reconciliation queued';
        } else if (req.action === 'recover-agents') {
          resetReconcileBackoff(s);
          s.reconciling = true;
          save('reconcile-started', { trigger: 'lead-request', reqId: req.id });
          try {
            result = await reconcileTeam(s, cfg, save, {
              allowRestart: true,
              force: true,
              pollAttempts: opts.reconcilePollAttempts ?? 15,
              pollDelayMs: opts.reconcilePollDelayMs ?? 1000,
            });
          } finally {
            delete s.reconciling;
            save('reconcile-finished', { trigger: 'lead-request', reqId: req.id });
          }
        } else if (req.action === 'retry') {
          retry(s.jobs[req.target], ls, req.reason || 'requested via Tech Lead');
          result = `Retry queued for ${req.target}`;
        } else if (req.action === 'replan-task') {
          const queued = requestScopeReplan(s, cfg, req.target, 'lead');
          if (queued) save('scope-replan-requested', { target: req.target, source: 'lead', reason: req.reason });
          result = queued ? `Scope replan queued for ${req.target}` : `Scope replan already pending for ${req.target}`;
        } else if (req.action === 'reopen-phase') {
          must(!s.agents.some((a) => lookup(a, ls)?.agent_status === 'working'), 'Wait for active agents to stop before reopening a phase');
          const res = reopenPhaseTransactional(store, s, cfg, req.target, { source: 'lead', verifyGit: true });
          projection(s);
          result = res;
        } else if (req.action === 'set-review-limit') {
          result = applyReviewLimitSetting(req.target, 'lead');
        } else if (req.action === 'set-strictness') {
          result = applyStrictnessSetting(req.target, 'lead');
        } else if (req.action === 'clear-cooldown') {
          result = applyClearCooldown(req.target, ls, 'lead');
        } else if (req.action === 'escalate-task') {
          store.enqueue('escalate-task', req.target);
          result = `Escalation queued for ${req.target}`;
        } else if (req.action === 'verify-retry') {
          store.enqueue('verify-retry', req.target);
          result = `Verification retry queued for ${req.target}`;
        } else if (req.action === 'update-requirements') {
          s.requirementUpdates ??= [];
          const entry = {
            id: req.id,
            at: new Date().toISOString(),
            note: req.note || req.reason,
            source: 'tech-lead',
          };
          s.requirementUpdates.push(entry);
          save('requirements-updated', { id: req.id });
          result = entry;
        } else if (req.action === 'update-priority') {
          const newOrder = applyPriorityReorder(s, req.priorityOrder);
          save('priority-updated', { id: req.id, order: newOrder });
          result = { unstartedOrder: newOrder };
        } else if (req.action === 'request-authorization') {
          const authRes = recordAuthorizationRequest(s, req);
          save('authorization-requested', { reqId: req.id, status: authRes.status, category: req.category });
          result = authRes;
        }
        s.handledLeadRequests.push(req.id);
        response = { id: req.id, ok: true, action: req.action, status: 'handled', result, at: new Date().toISOString() };
        save('lead-request-handled', { id: req.id, action: req.action });
      } catch (e) {
        const reqId = item?.data?.id || item.name.replace(/\.json$/i, '');
        response = { id: reqId, ok: false, action: item?.data?.action || null, status: 'rejected', error: e.message, at: new Date().toISOString() };
        save('lead-request-rejected', { id: reqId, action: item?.data?.action || null, error: e.message });
      }
      archiveLeadRequest(dir, item, response);
    }
  }

  function guardLead(ls) {
    const a = role('lead');
    const l = lookup(a, ls);
    const officiallyAssigned = Object.values(s.jobs).some(
      (j) => j.agent === a?.name && ['intent', 'sent'].includes(j.status) && ['advice', 'final'].includes(j.kind)
    );
    let requestReady = false;
    try {
      const r = readJson(requestFile);
      requestReady = str(r.objective) && Array.isArray(r.acceptance) && r.acceptance.length > 0;
    } catch {}
    const intake = (s.stage === 'INTRO' && !requestReady) || s.stage === 'PROVISION';
    // Clear legacy Lead-guard pause strings so they do not mask real project blockers.
    if (s.paused?.startsWith('Lead outside authorized job:')) {
      s.paused = null;
      save('legacy-lead-attention-cleared');
    }
    if (l?.agent_status !== 'working') {
      if (s.leadUnexpectedSince || s.leadIdleStopRequested || s.leadDirectUntil || s.leadAttention) {
        delete s.leadUnexpectedSince;
        delete s.leadIdleStopRequested;
        delete s.leadDirectUntil;
        delete s.leadAttention;
        save('lead-idle-guard-cleared');
      }
      return;
    }
    // v1.1.0: Tech Lead is the primary conversational interface. Never interrupt legitimate
    // conversations merely because no implementation job is assigned unless strict mode is opted in.
    if (cfg.leadStrictIdleGuard !== true) {
      if (s.leadUnexpectedSince || s.leadIdleStopRequested || s.leadAttention) {
        delete s.leadUnexpectedSince;
        delete s.leadIdleStopRequested;
        delete s.leadAttention;
        save('lead-consult-allowed');
      }
      return;
    }
    // Grant one bounded direct read-only consultation window when the user focuses Lead.
    // Quota and manual-pause gates stay completely independent and take precedence.
    if (
      !intake &&
      !officiallyAssigned &&
      cfg.leadDirectConsult !== false &&
      l.focused === true &&
      !s.leadDirectUntil &&
      !s.leadIdleStopRequested
    ) {
      s.leadDirectUntil = Date.now() + (cfg.leadDirectConsultMinutes ?? 20) * 60000;
      save('lead-focused-consult-window', { until: s.leadDirectUntil });
    }
    const exempt = intake || officiallyAssigned || Date.now() < Math.max(s.leadConsultUntil || 0, s.leadDirectUntil || 0);
    if (exempt) {
      if (s.leadUnexpectedSince || s.leadIdleStopRequested || s.leadAttention) {
        delete s.leadUnexpectedSince;
        delete s.leadIdleStopRequested;
        delete s.leadAttention;
        save('lead-consult-authorized');
      }
      return;
    }
    if (!s.leadUnexpectedSince) {
      s.leadUnexpectedSince = Date.now();
      save('lead-unexpected-active');
      return;
    }
    if (Date.now() - s.leadUnexpectedSince > cfg.leadIdleGraceSeconds * 1000 && !s.leadIdleStopRequested) {
      s.leadIdleStopRequested = true;
      s.leadAttention = 'Lead outside authorized job: soft stop requested. Use lead-consult for intentional consultation.';
      save('lead-idle-guard-interrupt', { agent: a.name });
      try { sendSoftInterrupt(a.name); } catch {}
      console.log(`LEAD: ${s.leadAttention}`);
    }
  }

  const activeFor = (name) =>
    Object.values(s.jobs).some(
      (j) => j.agent === name && ['pending', 'intent', 'sent'].includes(j.status) && !['intro', 'final'].includes(j.kind)
    );

  const treeAvailable = (a, ls) => !s.agents.some((other) =>
    other.name !== a.name &&
    sameWorktree(a, other) &&
    (activeFor(other.name) || !ready(lookup(other, ls)))
  );
  const safeWorker = (a, ls) =>
    !a.escalatedFrom &&
    !activeFor(a.name) &&
    treeAvailable(a, ls) &&
    (!fs.existsSync(a.cwd) || canUseWorkerBase(s, a));

  async function workerFor(task, ls) {
    const compatible = s.agents.filter(
      (a) => a.role === 'worker' && a.assignedProfile === task.profile && safeWorker(a, ls)
    );
    for (const a of compatible) {
      if (a.mode === 'headless') {
        if (ready(lookup(a, ls))) return a;
        continue;
      }
      if (a.provision !== 'started') {
        ensureTree(s, a, save);
        await provision(s, a, save);
        return a;
      }
      if (ready(lookup(a, ls))) {
        if (a.contextPercent != null && a.contextPercent >= (cfg.contextRotatePercent || 85)) {
          await provision(s, a, save, { rebind: true, rotate: true });
          a.contextPercent = null;
          a.contextCheckedAt = 0;
          save('context-rotation', { agent: a.name });
        }
        return a;
      }
    }
    if (s.agents.filter((a) => a.role === 'worker' && !a.escalatedFrom).length < cfg.maxWorkers && (await gate(ls))) {
      return await createWorker(s, cfg, task.profile, save);
    }
    const replace = s.agents.find(
      (a) =>
        a.role === 'worker' &&
        a.assignedProfile !== task.profile &&
        safeWorker(a, ls) &&
        ready(lookup(a, ls)) &&
        fs.existsSync(a.cwd) &&
        clean(a.cwd) &&
        git(a.cwd, 'branch', '--show-current') === a.branch
    );
    if (replace && (await gate(ls))) {
      return await reprofileWorker(s, replace, cfg, task.profile, save);
    }
    note('No compatible verified idle worker; wait or rebind an existing worker.');
    return null;
  }

  function repairProvenance(j, sha) {
    const a = agent(j.agent);
    const msg = git(s.candidatePath, 'show', '-s', '--format=%B', sha);
    must(git(s.candidatePath, 'show', '-s', '--format=%an', sha) === a.name, 'Merge repair author mismatch');
    const lines = msg.split(/\r?\n/).map((l) => l.trim());
    for (const [k, v] of Object.entries(j.trailers || {})) {
      must(lines.some((l) => l === `${k}: ${v}`), `Merge repair trailer missing: ${k}`);
    }
  }

  function mergeEligibility(j) {
    must(j.status === 'accepted' && j.kind === 'worker', 'No accepted worker evidence');
    must(head(agent(j.agent).cwd) === j.report.commit && clean(agent(j.agent).cwd), 'Accepted worker changed unexpectedly');
  }

  async function mergeTask(j, ls) {
    mergeEligibility(j);
    const target = j.report.commit;
    if (!s.mergeIntent) {
      checkHead();
      s.mergeIntent = { job: j.id, from: s.candidate, commit: target };
      save('merge-intent', s.mergeIntent);
    }
    const m = s.mergeIntent;
    must(m.job === j.id, 'Another merge is already pending');
    const now = head(s.candidatePath);
    if (clean(s.candidatePath) && ancestry(s.candidatePath, m.from, now) && ancestry(s.candidatePath, target, now) && now !== m.from) {
      const repairJob = s.jobs[`${j.id}-merge-repair`];
      if (repairJob && repairJob.status !== 'accepted') {
        const rr = await progress(repairJob, ls, (rep) => {
          must(rep.status === 'DONE' && rep.commit === now && validTests(rep), 'Invalid merge repair evidence');
          repairProvenance(repairJob, now);
        });
        if (!rr) return false;
      }
      must(changed(s.candidatePath, m.from, now).every((f) => scoped(f, j.scope)), 'Integrated diff exceeds task scope');
      s.candidate = now;
      j.integrated = true;
      j.integrationSha = now;
      s.mergeIntent = null;
      save('task-integrated', { id: j.id, commit: target, sha: now });
      updateMemory();
      return true;
    }
    if (now === m.from && clean(s.candidatePath)) {
      try {
        git(
          s.candidatePath,
          '-c', 'user.name=PhaseHerd Controller',
          '-c', 'user.email=controller@local.invalid',
          'merge', '--no-ff',
          '-m', `Integrate ${j.id}`,
          '-m', `Agent: Controller\nProvider: deterministic-git\nModel: none\nReasoning-Effort: none\nPhase: ${j.phase}\nTask: ${j.id}\nWorker-Commit: ${target}`,
          target
        );
        return await mergeTask(j, ls);
      } catch {
        note(`Integration merge did not finish for ${j.id}; preserving candidate state for inspection.`);
      }
    }
    let mergeHead;
    try { mergeHead = git(s.candidatePath, 'rev-parse', '--verify', 'MERGE_HEAD'); } catch {}
    if (!mergeHead) {
      note('Unexpected candidate state after merge intent; operator inspection required.');
      return false;
    }
    must(mergeHead === target && head(s.candidatePath) === m.from, 'Unexpected merge parents');
    const repair = createJob(
      `${j.id}-merge-repair`,
      'merge-repair',
      role('strategist'),
      m.from,
      `Resolve ONLY the existing merge conflict in the candidate worktree. Preserve both parent SHAs ${m.from} and ${target}. No reset, no squash. Scope: ${JSON.stringify(j.scope)}. Commit an ordinary merge with exact job.trailers and report exact SHA.`,
      { scope: j.scope, workerCommit: target, phase: j.phase }
    );
    const rr = await progress(repair, ls, (rep) => {
      must(
        rep.status === 'DONE' &&
          shaOK(rep.commit) &&
          rep.commit === head(s.candidatePath) &&
          clean(s.candidatePath) &&
          ancestry(s.candidatePath, m.from, rep.commit) &&
          ancestry(s.candidatePath, target, rep.commit) &&
          changed(s.candidatePath, m.from, rep.commit).every((f) => scoped(f, j.scope)) &&
          validTests(rep),
        'Invalid merge repair evidence'
      );
      repairProvenance(repair, rep.commit);
    });
    if (rr) return await mergeTask(j, ls);
    return false;
  }

  function verificationResult(c, outputPath) {
    return new Promise((resolve) => {
      const cwd = s.candidatePath;
      const fd = fs.openSync(outputPath, 'w');
      let done = false;
      let timer;
      let child;
      const finish = (exitCode, error) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        try { fs.closeSync(fd); } catch {}
        resolve({ exe: c.exe, args: c.args, exitCode, error: error || null, log: outputPath });
      };
      try {
        child = spawn(c.exe, c.args, { cwd, windowsHide: true, stdio: ['ignore', fd, fd], shell: false });
        child.on('error', (e) => finish(null, e.message));
        child.on('close', (code) => finish(code, null));
        timer = setTimeout(() => {
          try { child.kill(); } catch {}
          finish(null, 'verification timeout');
        }, cfg.verificationTimeoutMinutes * 60000);
      } catch (e) {
        finish(null, e.message);
      }
    });
  }

  async function verifyConfigured(key, checks) {
    must(
      Array.isArray(checks) && checks.every((c) => str(c.exe) && Array.isArray(c.args) && c.args.every((x) => typeof x === 'string')),
      'Invalid user-configured verification commands'
    );
    checkHead();
    s.verifications ??= {};
    let v = s.verifications[key];
    if (v?.status === 'success') return true;
    if (v?.status === 'intent' || v?.status === 'failed') {
      note(`Verification incomplete/failed for ${key}; inspect logs and request verify-retry explicitly.`);
      return false;
    }
    v = { sha: s.candidate, status: 'intent', results: [] };
    s.verifications[key] = v;
    save('verification-intent', { key, sha: v.sha });
    for (const c of checks) {
      const p = verificationResult(c, path.join(reportDir, `${key}-check-${v.results.length + 1}.log`));
      let finished = false;
      let result;
      p.then((res) => { result = res; finished = true; });
      while (!finished) {
        await sleep(1000);
        store.touch();
        if (stop) note('Stop requested while verification runs; waiting for it to exit or timeout.');
        try { await quotas(); } catch {}
      }
      v.results.push(result);
      save('verification-result', { key, result });
      if (result.exitCode !== 0 || result.error) {
        v.status = 'failed';
        save('verification-failed', { key });
        note(`Verification failed: ${key}`);
        return false;
      }
    }
    checkHead();
    v.status = 'success';
    save('verification-success', { key });
    return true;
  }

  // Ensure preview branch reflects the latest approved phase for upgraded v1.0.x/v1.1.0 runs.
  if (Array.isArray(s.phases) && s.phases.length > 0 && !s.previewSha) {
    const latestApproved = s.phases[s.phases.length - 1];
    if (latestApproved?.sha) {
      try {
        syncPreviewBranch({ ...s, candidate: latestApproved.sha }, cfg, (ev, d) => {
          s.previewBranch = d?.branch || cfg.previewBranch || 'pre-main';
          s.previewSha = d?.sha || latestApproved.sha;
          save(ev, d);
        });
      } catch {}
    }
  }

  // Rehydrate read-only projection from authoritative SQLite before any dispatch.
  store.project(s);
  projection(s);
  try { writeTeamStatusSnapshot(s, store, summarizeOperationalState(s), cfg); } catch {}
  console.log(`PhaseHerd Controller: ${s.runId} | ${dir}`);

  // Automatic team reconciliation on startup/resume for existing runs (never breaks fresh PROVISION).
  if (cfg.autoReconcile !== false && s.stage !== 'PROVISION' && s.stage !== 'COMPLETE' && !s.stopRequested) {
    s.reconciling = true;
    save('reconcile-started', { trigger: 'startup' });
    try {
      const rec = await reconcileTeam(s, cfg, save, {
        allowRestart: !s.manualPause,
        force: Boolean(opts.forceReconcile),
        pollAttempts: opts.reconcilePollAttempts ?? 15,
        pollDelayMs: opts.reconcilePollDelayMs ?? 1000,
      });
      if (rec.reconnected.length || rec.restarted.length || rec.failed.length) {
        console.log(
          `Team reconciled: healthy=${rec.healthy.length} reconnected=${rec.reconnected.length} restarted=${rec.restarted.length} deferred=${rec.deferred.length} failed=${rec.failed.length}`
        );
      }
    } catch (e) {
      note(`Startup session reconciliation warning: ${e.message}`);
    } finally {
      delete s.reconciling;
      save('reconcile-finished', { trigger: 'startup' });
    }
  }

  const drainTimeoutMs = opts.drainTimeoutMs ?? 15000;
  let lastAutoReconcile = 0;

  while (!stop) {
    if (Date.now() - lastBeat > 5000) {
      store.touch();
      lastBeat = Date.now();
    }
    try {
      let ls = listAgents();
      let changedStatus = false;
      for (const a of s.agents) {
        const live = lookup(a, ls);
        const status = live?.agent_status || 'unverified';
        if (live && captureSessionId(a, live)) changedStatus = true;
        if (a.liveStatus !== status) {
          a.liveStatus = status;
          a.liveStatusAt = Date.now();
          changedStatus = true;
        }
      }
      if (changedStatus) save('agent-status');
      await processLeadRequests(ls);
      await commands(ls);
      await advanceOwnerBriefs(ls);

      // Handle explicit STOP cleanly: drain executing agents, report honesty, exit loop.
      if (s.stopRequested) {
        interrupts(ls, 'user stop');
        const drain = updateControlDrain(listAgents(), 'stop');
        const waited = Date.now() - (s.stopRequestedAt || drain.requestedAt || Date.now());
        if (drain.completed || waited >= drainTimeoutMs) {
          s.paused = drain.completed
            ? 'Stopped safely; recoverable state preserved.'
            : `Stop requested; controller exiting while agents may still be executing: ${drain.stillExecuting.join(', ')}`;
          save('controller-stopped', { completed: drain.completed, stillExecuting: drain.stillExecuting });
          try { writeTeamStatusSnapshot(s, store, summarizeOperationalState(s), cfg); } catch {}
          console.log(s.paused);
          return;
        }
        await sleep(opts.pollMs || 1000);
        continue;
      }

      // Automatic background reconciliation when required agents or active job owners are missing.
      if (
        cfg.autoReconcile !== false &&
        s.stage !== 'PROVISION' &&
        s.stage !== 'COMPLETE' &&
        !s.manualPause &&
        Date.now() - lastAutoReconcile > (opts.reconcileIntervalMs ?? 15000)
      ) {
        const missingNeeded = s.agents.some((a) => {
          if (a.mode === 'headless' || a.provision === 'retired') return false;
          const isPrimary = a.role !== 'worker';
          const hasJob = Object.values(s.jobs || {}).some(
            (j) => j.agent === a.name && ['pending', 'intent', 'sent'].includes(j.status)
          );
          if (!isPrimary && !hasJob) return false;
          const eligible = !a.reconcileNextAt || Date.now() >= a.reconcileNextAt;
          return eligible && !lookup(a, ls) && (a.reconcileAttempts || 0) < 3;
        });
        if (missingNeeded) {
          lastAutoReconcile = Date.now();
          s.reconciling = true;
          save('reconcile-started', { trigger: 'missing-session' });
          try {
            await reconcileTeam(s, cfg, save, {
              allowRestart: true,
              pollAttempts: opts.reconcilePollAttempts ?? 12,
              pollDelayMs: opts.reconcilePollDelayMs ?? 1000,
            });
          } finally {
            delete s.reconciling;
            save('reconcile-finished', { trigger: 'missing-session' });
          }
          ls = listAgents();
        }
      }

      guardLead(ls);
      inspectContext(ls);
      if (!(await gate(ls))) {
        await sleep(opts.pollMs || 1500);
        continue;
      }

      if (s.stage === 'PROVISION') {
        ensureTree(s, { cwd: s.candidatePath, branch: s.candidateBranch }, save);
        ensureTree(s, { cwd: s.supervisorPath, branch: s.supervisorBranch }, save);
        for (const a of s.agents.filter((x) => x.role !== 'worker')) {
          if (!lookup(a, listAgents())) await provision(s, a, save);
        }
        s.candidate = candidate();
        updateMemory();
        move('INTRO');
        try { herdrExec('workspace', 'focus', s.workspaceId); } catch {}
      } else if (s.stage === 'INTRO') {
        const j = createJob(
          'intro',
          'intro',
          role('lead'),
          s.baseline,
          `You are the sole user interface. Gather the project objective and acceptance criteria. With user approval, write UTF-8 JSON request at ${requestFile} with {"objective":"...","acceptance":["..."],"architecture":"optional architecture notes"}. Inspect the original checkout read-only. Then end your turn immediately: no active waiting, no direct prompts to other agents. The deterministic controller will take over.`
        );
        if (j.status === 'pending') await dispatch(j, ls);
        if (fs.existsSync(requestFile) && ready(lookup(role('lead'), ls))) {
          const r = readJson(requestFile, { normalizeArrays: true });
          must(str(r.objective) && Array.isArray(r.acceptance) && r.acceptance.length > 0 && r.acceptance.every(str), 'Invalid request.json');
          s.request = r;
          j.status = 'accepted';
          j.report = { status: 'DONE', summary: 'User-approved request persisted on disk' };
          atomicWrite(path.join(dir, 'architecture-memory.json'), {
            source: 'Lead request',
            architecture: r.architecture || null,
            objective: r.objective,
            acceptance: r.acceptance,
          });
          move('ROADMAP');
        }
      } else if (s.stage === 'ROADMAP') {
        checkHead();
        const j = createJob(
          'roadmap',
          'roadmap',
          role('strategist'),
          s.candidate,
          'Read request and architecture memory. Produce an ordered roadmap of small independently reviewable phases. Scope each phase so the reviewer can validate the exact diff. Do not implement or dispatch. Each phase requires objective and acceptance criteria.'
        );
        const r = await progress(j, ls, (rep) => {
          must(rep.status === 'DONE' && candidate() === j.inputSha, 'Invalid roadmap or candidate change');
          roadmap(rep.phases, cfg);
        });
        if (r) {
          s.roadmap = r.phases;
          s.phaseIndex = 0;
          s.revision = 1;
          s.phaseBase = s.candidate;
          s.phases = [];
          move('PLAN');
        }
      } else if (s.stage === 'PLAN') {
        checkHead();
        const p = phase();
        const id = `${prefix()}-plan`;
        if (s.revision === 1 && !fs.existsSync(path.join(memoryDir, `phase-${p.id}-base.json`))) {
          const idx = updateMemory();
          atomicWrite(path.join(memoryDir, `phase-${p.id}-base.json`), idx);
        }
        const j = createJob(
          id,
          'plan',
          role('strategist'),
          s.candidate,
          `Plan only phase ${JSON.stringify(p)}. Choose workerCount optimally (1..${cfg.maxWorkers}) and a dependency DAG. Use exact repo-relative scopes. Split tasks into small independently committable changes; declare dependencies for overlapping scopes. Include all affected production files, integration points, and caller tests in declared scopes. For parallel UI or feature slices, explicitly assign a task to wire every component, route, stylesheet, and script into the real application before final smoke validation. Tests-only scopes must not be assigned integration edits. Profiles: ${JSON.stringify(cfg.workerProfiles.map((x) => ({ id: x.id, model: x.model, effort: x.variant || x.effort || 'provider-default' })))}. Review prior findings in controller state. Reuse existing symbols via code memory. No implementation or direct dispatch.`,
          s.findings?.length ? { findings: s.findings } : {}
        );
        const r = await progress(j, ls, (rep) => {
          must(rep.status === 'DONE' && candidate() === j.inputSha, 'Plan changed candidate');
          phasePlan(rep, cfg);
        });
        if (r) {
          const plan = phasePlan(r, cfg);
          s.batch = {
            workerCount: plan.workerCount,
            tasks: plan.tasks.map((t) => ({ ...t, jobId: `${prefix()}-task-${t.id}`, integrated: false })),
          };
          move('WORK');
        }
      } else if (s.stage === 'WORK') {
        const tasks = s.batch.tasks;
        if (s.mergeIntent) {
          const j = s.jobs[s.mergeIntent.job];
          must(j, 'Missing merge intent job');
          if (!(await mergeTask(j, ls))) {
            await supervise(ls);
            await sleep(opts.pollMs || 1500);
            continue;
          }
        }
        checkHead();
        if (s.memory?.sha !== s.candidate) updateMemory();
        for (const t of tasks) {
          if (t.integrated) continue;
          const j = s.jobs[t.jobId];
          if (!j) continue;
          if (s.replanRequest && (j.id === s.replanRequest.target || j.status === 'pending' || (j.status !== 'accepted' && readReport(j)?.status !== 'DONE'))) continue;
          const a = agent(j.agent);
          const r = await progress(j, ls, (rep) => verifyWorker(s, j, a, rep));
          if (r && (await mergeTask(j, ls))) {
            t.integrated = true;
            save('dependency-satisfied', { task: t.id });
          } else if (s.mergeIntent) {
            break;
          }
        }
        if (s.mergeIntent) {
          await supervise(ls);
          await sleep(opts.pollMs || 1500);
          continue;
        }
        for (const t of tasks) {
          if (s.jobs[t.jobId]?.integrated && !t.integrated) {
            t.integrated = true;
            save('dependency-recovered', { task: t.id });
          }
        }
        if (tasks.every((t) => t.integrated)) {
          delete s.replanRequest;
          move('REVIEW_PREP');
          continue;
        }
        if (s.replanRequest) {
          const fresh = listAgents();
          // Wait for running workers to stop and integrate already-approved work.
          const remaining = snapshotUnfinished(s, {
            lookup: (a) => lookup(a, fresh),
            isReady: ready,
            readReport,
            reportFile,
          });
          const strategist = role('strategist');
          const remainingIds = new Set(tasks.filter((t) => !t.integrated).map((t) => t.jobId));
          const auxiliaryBusy = Object.values(s.jobs).some(
            (j) =>
              auxiliary(j) &&
              remainingIds.has(j.target) &&
              ['intent', 'sent'].includes(j.status) &&
              !ready(lookup(agent(j.agent), fresh))
          );
          if (!remaining || auxiliaryBusy || !ready(lookup(strategist, fresh))) {
            note('Scope replan queued; waiting for verified idle workers and completed advice.');
            await sleep(opts.pollMs || 1500);
            continue;
          }
          checkHead();
          const req = s.replanRequest;
          store.backup(`before-scope-replan-${req.phase}-r${s.revision}-n${req.number}`);
          s.replan = {
            ...req,
            revision: s.revision,
            candidate: s.candidate,
            remaining,
            phaseAcceptance: phase().acceptance,
          };
          move('RECOVERY_PLAN');
          continue;
        }
        let active = tasks.filter((t) => !t.integrated && s.jobs[t.jobId]).length;
        for (const t of tasks) {
          if (active >= s.batch.workerCount) break;
          if (t.integrated || s.jobs[t.jobId] || !t.dependsOn.every((d) => tasks.find((x) => x.id === d)?.integrated)) continue;
          const a = await workerFor(t, listAgents());
          if (!a) break;
          checkHead();
          const freshLs = listAgents();
          must(ready(lookup(a, freshLs)) && treeAvailable(a, freshLs), 'Worker or shared worktree not verified idle');
          prepareWorkerBase(s, a, save, () => projection(s));
          must(head(a.cwd) === s.candidate, 'Worker worktree baseline mismatch');
          const recoveryEvidence = buildRecoveryEvidence(s, t);
          const j = createJob(
            t.jobId,
            'worker',
            a,
            s.candidate,
            `Implement only assigned task ${JSON.stringify(t)}. Read the code-memory index and local source first; reuse existing symbols and check interfaces. Commit each change locally using exact author/committer '${a.name} <${a.name}@local.invalid>' (e.g., git -c user.name=${a.name} -c user.email=${a.name}@local.invalid commit ...) and include ALL exact trailers from job.trailers on EVERY commit. Report tests honestly, including unrun integration-only checks. Do not dispatch other agents or modify other worktrees. If recoveryEvidence is present, inspect the preserved commits read-only (git show); reuse only relevant scoped content in NEW commits with the current job trailers. Never merge or cherry-pick a mixed old commit. Verify real application integration, not only an isolated preview or mock.`,
            {
              phase: phase().id,
              scope: t.scope,
              task: t.id,
              ...(recoveryEvidence.length ? { recoveryEvidence } : {}),
            }
          );
          await dispatch(j, listAgents());
          active++;
        }
        await supervise(listAgents());
      } else if (s.stage === 'RECOVERY_PLAN') {
        checkHead();
        const rec = s.replan;
        must(rec && rec.candidate === s.candidate && rec.phase === phase().id, 'Recovery plan state/candidate mismatch');
        const id = `p-${rec.phase}-r${rec.revision}-replan${rec.number}-plan`;
        const j = createJob(
          id,
          'plan',
          role('strategist'),
          s.candidate,
          `Replan ONLY the unfinished batch for the current phase from this exact candidate. Preserve integrated tasks and previous review evidence. Read the recovery data in the job JSON and reports as evidence. Create small dependency-ordered corrective and validation tasks with exact scopes for every needed production caller, route, template, script, configuration, and regression test. Do not assume that a tests-only task can fix production code. Map every oldTask to newTasks in coverage (IDs). Include all remaining objectives and phase acceptance; do not redo integrated work except narrowly required corrections. Do not edit, dispatch, merge, change protected paths, or weaken acceptance. Reuse preserved commits by reading them, not merging mixed or out-of-scope commits. Profiles: ${JSON.stringify(cfg.workerProfiles.map((x) => ({ id: x.id, model: x.model })))}.`,
          { recoveryPlan: true, recovery: rec }
        );
        const r = await progress(j, ls, (rep) => {
          must(candidate() === j.inputSha, 'Recovery plan changed candidate');
          validateRecoveryPlan(s, cfg, rep);
        });
        if (r) {
          installRecoveryPlan(s, cfg, r);
          save('scope-replanned', {
            phase: rec.phase,
            number: rec.number,
            planJob: id,
            tasks: s.batch.tasks.map((t) => ({ id: t.id, scope: t.scope, dependsOn: t.dependsOn })),
          });
          continue;
        }
        await supervise(ls);
      } else if (s.stage === 'REVIEW_PREP') {
        checkHead();
        const baseIdx = readJson(path.join(memoryDir, `phase-${phase().id}-base.json`));
        const afterIdx = updateMemory();
        const duplicates = newDuplicates(baseIdx, afterIdx);
        const dupFile = path.join(memoryDir, `${prefix()}-review.json`);
        atomicWrite(dupFile, {
          base: s.phaseBase,
          candidate: s.candidate,
          phase: phase(),
          duplicates,
          memory: afterIdx.mode,
          semanticGuarantee: false,
          changed: changed(s.candidatePath, s.phaseBase, s.candidate),
        });
        s.duplicateReport = dupFile;
        const slices = reviewSlices(
          git(s.candidatePath, '-c', 'core.quotePath=false', 'diff', '--no-renames', '--numstat', s.phaseBase, s.candidate),
          cfg.maxFilesPerReviewSlice || 20,
          cfg.maxLinesPerReviewSlice || 1200
        );
        s.reviewSlices = slices;
        s.sliceIndex = 0;
        s.sliceReports = [];
        if (slices.length > 1) {
          atomicWrite(path.join(memoryDir, `${prefix()}-slices.json`), { candidate: s.candidate, slices });
          move('REVIEW_SLICES');
        } else {
          move('REVIEW');
        }
      } else if (s.stage === 'REVIEW_SLICES') {
        checkHead();
        const slice = s.reviewSlices[s.sliceIndex];
        const id = `${prefix()}-slice-${s.sliceIndex + 1}`;
        const j = createJob(
          id,
          'review-slice',
          role('reviewer'),
          s.candidate,
          `Review slice ${s.sliceIndex + 1} of phase ${phase().id} against base ${s.phaseBase}. Exact candidate ${s.candidate}. Inspect files ${JSON.stringify(slice.files.map((f) => f.file))}. No code edits. Approve slice only if no blocking findings.${strictnessNote()}`,
          { slice: s.sliceIndex + 1, reviewStrictness: s.reviewStrictness || cfg.reviewStrictness || 'balanced' }
        );
        const r = await progress(j, ls, (rep) => {
          must(['APPROVED', 'CHANGES_REQUIRED'].includes(rep.status) && str(rep.summary) && validTests(rep) && Array.isArray(rep.findings) && candidate() === j.inputSha, 'Invalid slice review evidence');
          must(rep.status === 'APPROVED' ? rep.findings.length === 0 && !rep.tests.some((t) => t.exitCode !== 0) : rep.findings.length > 0, 'Invalid slice verdict');
        });
        if (r) {
          if (!s.sliceReports.some((x) => x.job === id)) {
            s.sliceReports.push({ job: id, sha: s.candidate, report: r });
          }
          if (r.status === 'CHANGES_REQUIRED') {
            s.reviewHistory.push({ phase: phase().id, revision: s.revision, sha: s.candidate, report: r, slice: s.sliceIndex + 1 });
            const maxRounds = effectiveMaxReviewRounds(s, cfg);
            if (s.revision >= maxRounds) {
              s.findings = r.findings;
              s.reviewLimit = {
                phase: phase().id,
                revision: s.revision,
                maxReviewRounds: maxRounds,
                sha: s.candidate,
                fromStage: 'REVIEW_SLICES',
                slice: s.sliceIndex + 1,
                at: Date.now(),
              };
              move('REVIEW_LIMIT');
              note(`Slice review round limit reached (${s.revision}/${maxRounds}) for phase ${phase().id}. Run 'phaseherd recover reopen-phase ${phase().id}' to authorize another review round and continue.`);
              await briefReviewLimit(phase(), maxRounds, r.findings, `بازبینی بخش ${s.sliceIndex + 1}`);
            } else {
              s.findings = r.findings;
              s.revision++;
              const fastPlan = cfg.fastFixEnabled !== false ? buildFastFixPlan(r.findings, cfg, s.revision) : null;
              if (fastPlan) {
                s.batch = {
                  workerCount: fastPlan.workerCount,
                  tasks: fastPlan.tasks.map((t) => ({ ...t, jobId: `${prefix()}-task-${t.id}`, integrated: false })),
                };
                save('review-fast-fix', { phase: phase().id, revision: s.revision, scope: fastPlan.tasks[0].scope });
                move('WORK');
              } else {
                move('PLAN');
              }
            }
          } else {
            s.sliceIndex++;
            save('slice-reviewed', { id, status: r.status });
            if (s.sliceIndex >= s.reviewSlices.length) move('REVIEW');
          }
        } else {
          await supervise(ls);
        }
      } else if (s.stage === 'REVIEW') {
        checkHead();
        const id = `${prefix()}-review`;
        const duplicates = readJson(s.duplicateReport).duplicates || [];
        const j = createJob(
          id,
          'review',
          role('reviewer'),
          s.candidate,
          `Independently review phase ${phase().id} diff ${s.phaseBase}..${s.candidate}. Use accepted slice reviews in controller state when present; verify acceptance criteria, scope, quality, security, tests, and architecture. Inspect ${s.duplicateReport} and disposition every duplicate candidate. Do not edit code. Run feasible checks with exact exit codes.${strictnessNote()}`,
          { reviewStrictness: s.reviewStrictness || cfg.reviewStrictness || 'balanced' }
        );
        const r = await progress(j, ls, (rep) => {
          const okStatus = ['APPROVED', 'CHANGES_REQUIRED'].includes(rep.status);
          const okSummary = str(rep.summary);
          const okTests = validTests(rep);
          const okFindings = Array.isArray(rep.findings);
          const okSha = candidate() === j.inputSha;
          must(
            okStatus && okSummary && okTests && okFindings && okSha,
            `Invalid review evidence or SHA (status=${okStatus}, summary=${okSummary}, tests=${okTests}, findings=${okFindings}, sha=${okSha})`
          );
          if (rep.status === 'APPROVED') {
            must(rep.findings.length === 0 && allSuccess(rep), 'Approval requires passing executed checks and zero findings');
            must(
              Array.isArray(rep.duplicateDispositions) &&
                duplicates.every((d) => rep.duplicateDispositions.some((x) => x.key === d.key && str(x.reason))),
              'Unresolved duplicate candidates'
            );
          } else {
            must(rep.findings.length > 0, 'Rejection requires actionable findings');
          }
        });
        if (r) {
          s.reviewHistory.push({ phase: phase().id, revision: s.revision, sha: s.candidate, report: r });
          if (r.status === 'APPROVED') {
            s.currentReview = { jobId: j.id, sha: s.candidate, reviewer: role('reviewer').name };
            move('PHASE_VERIFY');
          } else {
            const maxRounds = effectiveMaxReviewRounds(s, cfg);
            if (s.revision >= maxRounds) {
              s.findings = r.findings;
              s.reviewLimit = {
                phase: phase().id,
                revision: s.revision,
                maxReviewRounds: maxRounds,
                sha: s.candidate,
                fromStage: 'REVIEW',
                at: Date.now(),
              };
              move('REVIEW_LIMIT');
              note(`Review round limit reached (${s.revision}/${maxRounds}) for phase ${phase().id}. Run 'phaseherd recover reopen-phase ${phase().id}' to authorize another review round and continue.`);
              await briefReviewLimit(phase(), maxRounds, r.findings, 'بازبینی کامل');
            } else {
              s.findings = r.findings;
              s.revision++;
              const fastPlan = cfg.fastFixEnabled !== false ? buildFastFixPlan(r.findings, cfg, s.revision) : null;
              if (fastPlan) {
                s.batch = {
                  workerCount: fastPlan.workerCount,
                  tasks: fastPlan.tasks.map((t) => ({ ...t, jobId: `${prefix()}-task-${t.id}`, integrated: false })),
                };
                save('review-fast-fix', { phase: phase().id, revision: s.revision, scope: fastPlan.tasks[0].scope });
                move('WORK');
              } else {
                move('PLAN');
              }
            }
          }
        } else {
          await supervise(ls);
        }
      } else if (s.stage === 'REVIEW_LIMIT') {
        const p = phase();
        const maxRounds = effectiveMaxReviewRounds(s, cfg);
        if (p && s.revision < maxRounds && Array.isArray(s.findings) && s.findings.length > 0 && candidate() === s.candidate) {
          const prevRev = s.revision;
          s.revision++;
          delete s.reviewLimit;
          delete s.currentReview;
          const fastPlan = cfg.fastFixEnabled !== false ? buildFastFixPlan(s.findings, cfg, s.revision) : null;
          if (fastPlan) {
            s.batch = {
              workerCount: fastPlan.workerCount,
              tasks: fastPlan.tasks.map((t) => ({ ...t, jobId: `${prefix()}-task-${t.id}`, integrated: false })),
            };
            save('review-round-authorized', { phase: p.id, fromRevision: prevRev, revision: s.revision, maxReviewRounds: maxRounds, fastFix: true });
            move('WORK');
          } else {
            delete s.batch;
            save('review-round-authorized', { phase: p.id, fromRevision: prevRev, revision: s.revision, maxReviewRounds: maxRounds, fastFix: false });
            move('PLAN');
          }
          continue;
        }
        note(`Review round limit reached (${s.revision}/${maxRounds}) for phase ${p?.id || 'current'}. Run 'phaseherd recover reopen-phase ${p?.id || '<phase-id>'}' (or raise maxReviewRounds) to authorize another review round.`);
        await briefReviewLimit(p, maxRounds, s.findings, 'بازبینی فاز');
      } else if (s.stage === 'PHASE_VERIFY') {
        checkHead();
        must(s.currentReview.sha === s.candidate, 'Review SHA mismatch');
        const key = `phase-${phase().id}-r${s.revision}`;
        const checks = cfg.phaseChecks?.[phase().id] || [];
        if (checks.length && !(await verifyConfigured(key, checks))) {
          await sleep(opts.pollMs || 1500);
          continue;
        }
        const tag = `phaseherd/${s.runId}/phase-${phase().id}`;
        let existing = null;
        try { existing = git(s.project, 'rev-parse', '--verify', `refs/tags/${tag}^{commit}`); } catch {}
        if (existing) {
          must(existing === s.candidate, 'Checkpoint tag mismatch');
        } else {
          save('checkpoint-intent', { tag, sha: s.candidate });
          git(s.project, 'tag', tag, s.candidate);
        }
        if (!s.phases.some((p) => p.id === phase().id)) {
          s.phases.push({
            id: phase().id,
            title: phase().title,
            base: s.phaseBase,
            sha: s.candidate,
            tag,
            review: s.currentReview,
            checks: checks.length ? 'user-configured checks' : 'independent reviewer executed checks',
          });
          atomicWrite(path.join(dir, 'task-memory.json'), {
            phases: s.phases,
            findings: s.reviewHistory,
            integrated: Object.values(s.jobs)
              .filter((j) => j.integrated)
              .map((j) => ({ id: j.id, agent: j.agent, provider: j.provider, commit: j.report.commit, sha: j.integrationSha })),
          });
          save('phase-approved', { phase: phase().id, sha: s.candidate });
        }
        store.backup(`phase-${phase().id}`);
        // Consolidate every approved phase into the single `pre-main` preview branch (never touches main).
        let pvInfo = null;
        try {
          const pv = syncPreviewBranch(s, cfg, save);
          pvInfo = pv;
          if (pv.updated) console.log(`Preview branch updated: ${pv.branch} -> ${pv.sha.slice(0, 8)}`);
          else if (pv.error) console.log(`Preview branch note: ${pv.error}`);
        } catch (e) {
          save('preview-branch-error', { error: e.message });
        }
        supersedeStalePhaseAuxJobs(phase().id);
        const nextPhase = s.roadmap?.[s.phaseIndex + 1];
        await briefOwner(
          `phase-approved:${phase().id}:${s.candidate.slice(0, 8)}`,
          'phase-approved',
          `فاز «${phase().title || phase().id}» تأیید شد و روی برنچ ${pvInfo?.branch || s.previewBranch || cfg.previewBranch || 'pre-main'} قرار گرفت (${String(pvInfo?.sha || s.candidate).slice(0, 8)}).\n${nextPhase ? `فاز بعدی: ${nextPhase.title || nextPhase.id}` : 'همهٔ فازهای نقشهٔ راه تکمیل شده‌اند و آمادهٔ بررسی نهایی هستیم.'}`,
          [{ label: 'مکث پروژه', action: 'pause', target: null, style: 'warn' }],
          { urgent: false, dispatchLead: false, inputSha: s.candidate }
        );
        move('NEXT');
      } else if (s.stage === 'NEXT') {
        checkHead();
        if (s.phaseIndex + 1 < s.roadmap.length) {
          s.phaseIndex++;
          s.revision = 1;
          s.phaseBase = s.candidate;
          s.findings = [];
          s.currentReview = null;
          s.batch = null;
          move('PLAN');
        } else {
          move('FINAL_VERIFY');
        }
      } else if (s.stage === 'FINAL_VERIFY') {
        checkHead();
        if (!cfg.verificationCommands?.length) {
          note('Final verificationCommands is empty. Configure safe checks in .phaseherd/config.json, pause/exit, and resume. Final approval withheld.');
          await sleep(opts.pollMs || 2000);
          continue;
        }
        if (await verifyConfigured('final', cfg.verificationCommands)) move('FINAL');
      } else if (s.stage === 'FINAL' || s.stage === 'BLOCKED') {
        const approved = s.stage === 'FINAL';
        if (approved) {
          checkHead();
          must(s.phases.length === s.roadmap.length && s.verifications?.final?.status === 'success', 'Final approval gates incomplete');
        }
        const summary = {
          verdict: approved ? 'APPROVED' : 'NOT APPROVED',
          candidate: s.candidate,
          branch: s.candidateBranch,
          phases: s.phases,
          reviewHistory: s.reviewHistory,
          verification: s.verifications || {},
          contributions: Object.values(s.jobs)
            .filter((j) => j.integrated)
            .map((j) => ({
              task: j.id,
              agent: j.agent,
              provider: j.provider,
              model: j.model,
              effort: j.effort,
              commit: j.report.commit,
              tests: j.report.tests,
            })),
          paused: s.paused,
        };
        atomicWrite(path.join(dir, 'final.json'), summary);
        const langNote = reportLang === 'fa'
          ? 'Save a UTF-8 HTML file with lang="fa" dir="rtl" as final-report.html inside stateDir.'
          : 'Save a UTF-8 HTML file with lang="en" dir="ltr" as final-report.html inside stateDir.';
        let finalJobId = s.finalHistory?.length ? `final-r${s.finalHistory.length + 1}` : 'final';
        let finalSuffix = s.finalHistory?.length || 1;
        while (s.jobs[finalJobId]?.status === 'superseded') {
          finalSuffix++;
          finalJobId = `final-r${finalSuffix}`;
        }
        const j = createJob(
          finalJobId,
          'final',
          role('lead'),
          s.candidate,
          `Read ${path.join(dir, 'final.json')}. Provide a concise status summary. ${langNote} No automatic merge or push. Final verdict is ${summary.verdict}.`
        );
        const r = await progress(j, ls, (rep) =>
          must(rep.status === 'DONE' && str(rep.summary) && fs.existsSync(path.join(dir, 'final-report.html')), 'Final report missing')
        );
        if (r) {
          s.final = summary;
          if (approved) {
            try { syncPreviewBranch(s, cfg, save); } catch (e) { save('preview-branch-error', { error: e.message }); }
          }
          move('COMPLETE');
          console.log(`Final evidence: ${path.join(dir, 'final.json')}`);
          if (approved) console.log(`Preview branch '${s.previewBranch || cfg.previewBranch || 'pre-main'}' ready. Promote to main when ready: phaseherd promote-main`);
          return;
        }
      } else if (s.stage === 'COMPLETE') {
        console.log(`Already completed: ${path.join(dir, 'final.json')}`);
        return;
      } else {
        throw Error(`Unknown workflow stage: ${s.stage}`);
      }
    } catch (e) {
      note(e.message);
    }
    await sleep(opts.pollMs || 1500);
  }

  try { interrupts(listAgents(), 'controller stopping'); } catch {}
  s.manualPause = true;
  try { updateControlDrain(listAgents(), s.stopRequested ? 'stop' : 'pause'); } catch {}
  save('controller-stop');
  try { writeTeamStatusSnapshot(s, store, summarizeOperationalState(s), cfg); } catch {}
  console.log('Stopped. Durable state retained. Resume via: phaseherd resume');
}
