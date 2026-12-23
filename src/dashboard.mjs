import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { spawn } from 'node:child_process';
import { PACKAGE_ROOT, appendJsonl, readJson } from './core.mjs';
import { listAgents, liveFor, readVisible, ready, sendPrompt } from './herdr.mjs';
import { loadProfiles } from './config.mjs';
import { getProvider } from './providers/index.mjs';
import { selectPoolAccount } from './quota.mjs';
import { matchAgentCandidate, switchAgentAccount } from './reconcile.mjs';
import { getPreviewBranchInfo } from './preview.mjs';
import { classifyBlocker, summarizeOperationalState, summarizeRunStatus } from './recovery.mjs';

const SECRET_TEXT_RE = /\b(sk-[a-zA-Z0-9_-]{16,}|gh[pousr]_[a-zA-Z0-9]{20,}|xox[baprs]-[a-zA-Z0-9-]{16,}|AIza[0-9A-Za-z_-]{20,}|Bearer\s+[A-Za-z0-9._-]{16,})\b/g;

export function redactSecrets(val) {
  if (typeof val !== 'string') return val;
  return val.replace(SECRET_TEXT_RE, '[REDACTED]');
}

export function leadChatRepliesDir(stateDir) {
  return path.join(stateDir, 'lead-chat-replies');
}

function readChatHistory(stateDir, limit = 40) {
  if (!stateDir) return [];
  const p = path.join(stateDir, 'lead-chat.jsonl');
  const repliesDir = leadChatRepliesDir(stateDir);
  const replies = new Map();
  if (fs.existsSync(repliesDir)) {
    for (const name of fs.readdirSync(repliesDir)) {
      if (!name.endsWith('.json')) continue;
      try {
        const r = readJson(path.join(repliesDir, name));
        const id = r.id || name.replace(/\.json$/i, '');
        if (typeof r.text === 'string' && r.text.trim()) {
          replies.set(id, {
            id: `${id}-reply`,
            replyTo: id,
            at: r.at || new Date().toISOString(),
            role: 'lead',
            accountProfile: r.accountProfile || null,
            proactive: Boolean(r.proactive),
            urgent: Boolean(r.urgent),
            event: r.event || null,
            actions: Array.isArray(r.actions)
              ? r.actions.slice(0, 6).map((a) => ({
                  label: redactSecrets(String(a?.label || '')).slice(0, 80),
                  action: String(a?.action || ''),
                  target: a?.target == null ? null : String(a.target),
                  style: a?.style === 'warn' ? 'warn' : a?.style === 'good' ? 'good' : 'chip',
                })).filter((a) => a.label && a.action)
              : [],
            text: redactSecrets(r.text.trim()).slice(0, 8000),
          });
        }
      } catch {}
    }
  }
  const base = [];
  if (fs.existsSync(p)) {
    try {
      for (const line of fs.readFileSync(p, 'utf8').split(/\r?\n/).filter(Boolean)) {
        try {
          const item = JSON.parse(line);
          base.push(item);
          if (item.role === 'user' && replies.has(item.id)) {
            base.push(replies.get(item.id));
            replies.delete(item.id);
          }
        } catch {}
      }
    } catch {}
  }
  for (const extra of replies.values()) base.push(extra);
  base.sort((a, b) => String(a.at || '').localeCompare(String(b.at || '')));
  return base.slice(-limit);
}

function readSanitizedReport(stateDir, j) {
  if (!stateDir || !j?.id || !j?.attempt) return null;
  const p = path.join(stateDir, 'reports', `${j.id}-a${j.attempt}.json`);
  if (!fs.existsSync(p)) return null;
  try {
    const r = readJson(p);
    return {
      status: r.status || null,
      summary: redactSecrets(String(r.summary || '')).slice(0, 1800),
      decision: r.decision || null,
      reason: r.reason ? redactSecrets(String(r.reason)).slice(0, 800) : null,
      advice: r.advice ? redactSecrets(String(r.advice)).slice(0, 800) : null,
      commit: r.commit || null,
      blocker: r.blocker || null,
      findings: Array.isArray(r.findings)
        ? r.findings.slice(0, 12).map((f) => typeof f === 'string'
            ? redactSecrets(f).slice(0, 500)
            : { message: redactSecrets(String(f?.message || '')).slice(0, 500), scope: f?.scope || [], scopeComplete: Boolean(f?.scopeComplete) })
        : [],
      tests: Array.isArray(r.tests) ? r.tests.slice(0, 15).map((t) => ({ command: redactSecrets(String(t?.command || '')), exitCode: t?.exitCode })) : [],
      unrunChecks: Array.isArray(r.unrunChecks) ? r.unrunChecks.slice(0, 10).map((x) => redactSecrets(String(x))) : [],
    };
  } catch {
    return null;
  }
}

function roleFromName(agentName, agents) {
  if (agentName === 'controller') return 'Controller';
  const a = agents.find((x) => x.name === agentName);
  return a ? `${a.role}${a.role === 'worker' ? ` (${a.name.split('-').pop()})` : ''}` : agentName;
}

function buildFlowTimeline(s) {
  const agents = s.agents || [];
  const jobs = Object.values(s.jobs || {});
  return jobs
    .slice()
    .sort((a, b) => (b.sentAt || b.createdAt || 0) - (a.sentAt || a.createdAt || 0))
    .slice(0, 30)
    .map((j) => {
      let from = 'Controller';
      if (j.kind === 'supervise' || j.kind === 'owner-brief') from = 'Controller';
      else if (j.kind === 'advice') from = j.supervisorReport ? 'Supervisor' : (j.strategyAdvice ? 'Strategist' : 'Controller');
      else if (j.kind === 'worker') from = 'Strategist';
      else if (j.kind === 'review' || j.kind === 'review-slice') from = 'Integration';
      else if (j.kind === 'intro') from = 'User';
      return {
        id: j.id,
        kind: j.kind,
        from,
        to: j.agent,
        toRole: roleFromName(j.agent, agents),
        status: j.integrated ? 'integrated' : j.status,
        attempt: j.attempt || 0,
        at: j.sentAt || j.createdAt || null,
        issue: j.issue ? redactSecrets(String(j.issue)).slice(0, 220) : null,
        summary: j.report?.summary ? redactSecrets(String(j.report.summary)).slice(0, 200) : null,
        accountProfile: j.accountProfile || null,
      };
    });
}

// Expose only sanitized operational state: never raw prompts, credentials, or env secrets.
export function sanitizeDashboardState(s, db, cfg = null) {
  const statusSummary = summarizeRunStatus(s);
  const operationalState = statusSummary.operationalState || summarizeOperationalState(s);
  const jobs = Object.values(s.jobs || {});
  const activeTask = jobs.find((j) => j.kind === 'worker' && ['pending', 'intent', 'sent'].includes(j.status))
    || jobs.find((j) => ['pending', 'intent', 'sent'].includes(j.status) && j.kind !== 'intro')
    || null;
  const preview = getPreviewBranchInfo(s, cfg);
  return {
    runId: s.runId,
    stage: s.stage,
    operationalState,
    statusSummary,
    controlStatus: s.controlStatus || null,
    phase: s.roadmap?.[s.phaseIndex]?.title || null,
    phaseId: s.roadmap?.[s.phaseIndex]?.id || null,
    phaseIndex: s.phaseIndex == null ? null : s.phaseIndex + 1,
    total: s.roadmap?.length || 0,
    roadmap: (s.roadmap || []).map((p, idx) => ({
      id: p.id,
      title: p.title,
      approved: (s.phases || []).some((ap) => ap.id === p.id),
      current: idx === s.phaseIndex,
    })),
    currentTask: activeTask ? { id: activeTask.id, kind: activeTask.kind, agent: activeTask.agent, status: activeTask.status, issue: activeTask.issue || null } : null,
    preview,
    approved: (s.phases || []).map((p) => ({ id: p.id, title: p.title, sha: p.sha, tag: p.tag })),
    paused: s.paused || null,
    leadAttention: s.leadAttention || null,
    reviewStrictness: s.reviewStrictness || cfg?.reviewStrictness || 'balanced',
    reviewLimitOverride: s.reviewLimitOverride ?? null,
    proactiveLeadBriefs: cfg?.proactiveLeadBriefs !== false,
    replan: s.replanRequest || s.replan || null,
    lastReconcile: s.lastReconcile || null,
    accountPools: cfg?.quota?.accountPools || {},
    accountSwitchHistory: (s.accountSwitchHistory || []).slice(-12),
    scopeReplans: (s.replanHistory || []).map((h) => ({ phase: h.phase, number: h.number, target: h.target, source: h.source, planJob: h.planJob })),
    manualPause: Boolean(s.manualPause),
    stopRequested: Boolean(s.stopRequested),
    pendingAuthorizations: (s.pendingAuthorizations || []).filter((p) => p.status === 'pending'),
    candidate: s.candidate || null,
    quotaState: s.quotaState || null,
    quota: s.quota
      ? {
          checkedAt: s.quota.checkedAt,
          policy: s.quota.policy,
          loadBalanceStrategy: cfg?.quota?.loadBalanceStrategy || 'highest_remaining',
          accounts: (s.quota.accounts || []).map((a) => ({
            name: a.name,
            accountKey: a.accountKey,
            profileId: a.profileId || null,
            provider: a.provider,
            roles: a.roles || [],
            inPool: Boolean(a.inPool),
            telemetryType: a.telemetryType,
            supported: Boolean(a.supported),
            unlimited: a.telemetryType === 'free_model' && a.provider === 'opencode',
            remaining: a.remaining,
            resetAt: a.resetAt || null,
            error: a.error || null,
          })),
        }
      : null,
    heartbeat: db.heartbeat(),
    memory: s.memory || null,
    agents: (s.agents || []).map((a) => {
      const activeJob = jobs.find((j) => j.agent === a.name && ['pending', 'intent', 'sent'].includes(j.status) && j.kind !== 'intro') || null;
      const latestJob = jobs.filter((j) => j.agent === a.name).sort((x, y) => (y.sentAt || y.createdAt || 0) - (x.sentAt || x.createdAt || 0))[0] || null;
      return {
        name: a.name,
        label: a.label,
        role: a.role,
        provider: a.provider,
        profileId: a.profileId || 'default',
        model: a.model,
        effort: a.effort,
        provision: a.provision,
        liveStatus: a.liveStatus || 'unverified',
        sessionBound: Boolean(a.sessionId || (a.provision === 'started' && a.terminalId)),
        sessionId: a.sessionId || null,
        contextPercent: a.contextPercent ?? null,
        lastReconcileError: a.lastReconcileError || null,
        job: activeJob?.id || null,
        jobStatus: activeJob?.status || null,
        jobCount: jobs.filter((j) => j.agent === a.name).length,
        latestSummary: latestJob?.report?.summary ? redactSecrets(String(latestJob.report.summary)).slice(0, 180) : null,
      };
    }),
    jobs: jobs.map((j) => ({
      id: j.id,
      kind: j.kind,
      agent: j.agent,
      provider: j.provider || null,
      accountProfile: j.accountProfile || null,
      status: j.status,
      attempt: j.attempt,
      issue: j.issue ? redactSecrets(String(j.issue)) : null,
      blocker: j.issue ? classifyBlocker(j, null, s.protectedPaths || []) : null,
      integrated: Boolean(j.integrated),
      commit: j.report?.commit || null,
      summary: j.report?.summary ? redactSecrets(String(j.report.summary)).slice(0, 260) : null,
    })),
    flow: buildFlowTimeline(s),
    leadChat: readChatHistory(s.stateDir, 30),
    commands: db.commands(30),
    events: db.events(40).map((e) => ({
      at: e.at,
      event: e.event,
      seq: e.seq,
      detail: e.detail?.id || e.detail?.agent || e.detail?.stage || e.detail?.phase || e.detail?.action || e.detail?.branch || '',
    })),
  };
}

export function buildAgentDetail(s, agentName, { includeVisible = true } = {}) {
  const a = (s.agents || []).find((x) => x.name === agentName);
  if (!a) return null;
  const jobs = Object.values(s.jobs || {})
    .filter((j) => j.agent === a.name)
    .sort((x, y) => (y.sentAt || y.createdAt || 0) - (x.sentAt || x.createdAt || 0))
    .slice(0, 20)
    .map((j) => ({
      id: j.id,
      kind: j.kind,
      status: j.integrated ? 'integrated' : j.status,
      attempt: j.attempt || 0,
      accountProfile: j.accountProfile || null,
      issue: j.issue ? redactSecrets(String(j.issue)) : null,
      commit: j.report?.commit || null,
      sentAt: j.sentAt || j.createdAt || null,
      report: readSanitizedReport(s.stateDir, j) || (j.report ? {
        status: j.report.status || null,
        summary: redactSecrets(String(j.report.summary || '')).slice(0, 1200),
        decision: j.report.decision || null,
        reason: j.report.reason ? redactSecrets(String(j.report.reason)).slice(0, 600) : null,
        advice: j.report.advice ? redactSecrets(String(j.report.advice)).slice(0, 600) : null,
        commit: j.report.commit || null,
      } : null),
    }));

  let visibleOutput = null;
  if (includeVisible && a.mode !== 'headless') {
    try {
      const raw = readVisible(a.name, 40);
      if (raw) visibleOutput = redactSecrets(raw);
    } catch {}
  }

  return {
    agent: {
      name: a.name,
      label: a.label,
      role: a.role,
      provider: a.provider,
      profileId: a.profileId || 'default',
      accountKey: a.accountKey || null,
      model: a.model,
      effort: a.effort,
      liveStatus: a.liveStatus || 'unverified',
      provision: a.provision,
      sessionId: a.sessionId || null,
      branch: a.branch || null,
      worktree: a.cwd || null,
      lastReconcileError: a.lastReconcileError || null,
    },
    jobs,
    visibleOutput,
    switches: (s.accountSwitchHistory || []).filter((sw) => sw.agent === a.name).slice(-10),
  };
}

function renderHtml(token, nonce, lang = 'en') {
  const rtl = lang === 'fa';
  const t = rtl
    ? {
        title: 'PhaseHerd — مرکز کنترل زنده',
        connecting: 'در حال اتصال…',
        pause: 'مکث پروژه',
        stop: 'توقف ایمن',
        resume: 'ادامه / بازیابی',
        recoverAgents: 'همگام‌سازی تیم',
        syncPreview: 'به‌روزرسانی pre-main',
        consult: 'مشورت لیدر',
        flowTitle: 'شماتیک زندهٔ گردش کار تیم (روی هر ایجنت کلیک کنید)',
        inspectorTitle: 'بازرس ایجنت انتخاب‌شده',
        inspectorEmpty: 'یک ایجنت را از نقشه یا جدول انتخاب کنید تا تسک‌ها، پاسخ‌ها و خروجی زندهٔ آن را ببینید.',
        refreshOut: 'تازه‌سازی خروجی زنده',
        chatTitle: 'چت مستقیم با Tech Lead',
        chatPlaceholder: 'پیام خود را برای Tech Lead بنویسید…',
        chatSend: 'ارسال',
        quickStatus: 'گزارش وضعیت',
        quickPause: 'مکث',
        quickResume: 'ادامه',
        quickStop: 'توقف',
        previewTitle: 'برنچ پیش‌نمایش (فازهای تأییدشده)',
        authSection: 'تصمیم‌های منتظر تأیید مالک',
        approve: 'تأیید',
        deny: 'رد',
        quotaSection: 'سهمیه، لودبالانس و مانع فعلی',
        handoffsTitle: 'گردش تسک‌ها و پاسخ‌های بین ایجنت‌ها',
        agentsSection: 'اعضای تیم',
        jobsSection: 'وظایف و Checkpoint',
        eventsSection: 'رخدادهای اخیر',
        retry: 'تلاش مجدد',
        replan: 'بازبرنامه‌ریزی',
        noAlert: 'بدون مانع فعال',
        unknownQuota: 'نامشخص (نامحدود نیست)',
        freeModel: 'مدل رایگان',
        resetPrefix: 'بازنشانی: ',
      }
    : {
        title: 'PhaseHerd Live Control Center',
        connecting: 'Connecting…',
        pause: 'Pause Project',
        stop: 'Stop Project',
        resume: 'Resume / Restore',
        recoverAgents: 'Reconcile Team',
        syncPreview: 'Sync pre-main',
        consult: 'Lead Consult',
        flowTitle: 'Live Team Workflow (click any agent node)',
        inspectorTitle: 'Agent Inspector',
        inspectorEmpty: 'Select any agent from the schematic or table to view its tasks, structured responses, and live terminal output.',
        refreshOut: 'Refresh Output',
        chatTitle: 'Direct Tech Lead Chat',
        chatPlaceholder: 'Message your Tech Lead…',
        chatSend: 'Send',
        quickStatus: 'Status Report',
        quickPause: 'Pause',
        quickResume: 'Resume',
        quickStop: 'Stop',
        previewTitle: 'Consolidated Preview Branch (approved phases)',
        authSection: 'Pending Owner Authorizations',
        approve: 'Approve',
        deny: 'Deny',
        quotaSection: 'Quota, Load Balance & Blocker',
        handoffsTitle: 'Task & Response Handoffs',
        agentsSection: 'Team Members',
        jobsSection: 'Jobs & Checkpoints',
        eventsSection: 'Recent Events',
        retry: 'Retry',
        replan: 'Replan',
        noAlert: 'No active blocker',
        unknownQuota: 'UNKNOWN (not unlimited)',
        freeModel: 'FREE MODEL',
        resetPrefix: 'Reset: ',
      };

  return `<!doctype html>
<html lang="${rtl ? 'fa' : 'en'}" dir="${rtl ? 'rtl' : 'ltr'}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${t.title}</title>
<style>
:root{font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;color:#e7edf7;background:#0b1220;color-scheme:dark}
*{box-sizing:border-box}
body{max-width:1520px;margin:auto;padding:20px}
header{display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;margin-bottom:14px}
h1{font-size:21px;margin:0}h2{font-size:15px;margin:0 0 10px;color:#dbeafe}p{color:#9fb0c8;margin:3px 0 0}
section{border:1px solid #223048;background:#111a2c;border-radius:12px;padding:15px;margin:14px 0;overflow:auto}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(165px,1fr));gap:10px}
.two-col{display:grid;grid-template-columns:1.55fr 1fr;gap:14px;align-items:stretch}
@media(max-width:1050px){.two-col{grid-template-columns:1fr}}
.metric{background:#18243a;padding:12px;border-radius:9px;border:1px solid #24334d}
.metric b{display:block;font-size:17px;margin-top:5px}
button{background:#234166;border:1px solid #3f6391;border-radius:8px;color:#f0f6ff;padding:7px 12px;cursor:pointer;font-size:13px}
button:hover{background:#2d5280}
button:disabled{opacity:.45;cursor:default}
button.warn{background:#663c24;border-color:#9e603b}
button.good{background:#16543f;border-color:#268a68}
button.chip{padding:4px 9px;font-size:12px;background:#1b2b45}
input[type=text],textarea{width:100%;background:#0d1524;border:1px solid #2c3e5e;border-radius:8px;color:#e7edf7;padding:8px 10px;font-family:inherit;font-size:13px}
table{width:100%;border-collapse:collapse;font-size:12.5px;min-width:600px}
th,td{text-align:start;padding:7px 9px;border-bottom:1px solid #202d44;vertical-align:top}
th{color:#8fa6c8;font-weight:600}
tr.clickable{cursor:pointer}tr.clickable:hover{background:#1a2842}tr.selected{background:#1e3557}
.ltr{direction:ltr;unicode-bidi:isolate;overflow-wrap:anywhere}
.bar{height:7px;background:#2a3852;border-radius:6px;overflow:hidden;margin-top:6px}
.bar>i{display:block;height:100%;background:#34d399;transition:width .3s}
.badge{border-radius:20px;padding:2px 9px;background:#25344d;white-space:nowrap;font-size:11.5px;display:inline-block}
.ok{background:#14533d;color:#a7f3d0}.work{background:#0f5132;color:#6ee7b7;box-shadow:0 0 8px rgba(52,211,153,.45)}
.alert{background:#783d29;color:#fed7aa}.idle{background:#1e3a5f;color:#bae6fd}.muted{background:#293244;color:#94a3b8}
small{color:#94a7c4}#attention{color:#ffc186;white-space:pre-wrap;margin-bottom:8px;font-size:13px}#connection{color:#86efac;font-size:12.5px}
.actions{display:flex;gap:7px;align-items:center;flex-wrap:wrap}
/* SVG workflow */
.svg-wrap{background:#0c1424;border:1px solid #202f49;border-radius:10px;padding:8px;overflow:auto}
svg text{font-family:system-ui,-apple-system,Segoe UI,sans-serif;user-select:none}
.node{cursor:pointer;transition:filter .2s}
.node:hover rect{stroke-width:2.5}
.node rect{stroke-width:1.6;rx:10;ry:10}
.node.status-working rect{fill:#0d3b2d;stroke:#34d399;animation:pulse 1.8s infinite}
.node.status-idle rect,.node.status-done rect{fill:#142842;stroke:#60a5fa}
.node.status-blocked rect{fill:#472d16;stroke:#fbbf24}
.node.status-unverified rect,.node.status-unknown rect{fill:#3f1d28;stroke:#f87171}
.node.status-retired rect{fill:#1d2432;stroke:#64748b;opacity:.65}
.node.is-selected rect{stroke:#f8fafc;stroke-width:2.8}
@keyframes pulse{0%,100%{filter:drop-shadow(0 0 2px rgba(52,211,153,.35))}50%{filter:drop-shadow(0 0 9px rgba(52,211,153,.8))}}
.edge{stroke:#334a6e;stroke-width:1.8;fill:none}
.edge.active{stroke:#34d399;stroke-width:2.6;stroke-dasharray:7 5;animation:flow 1.2s linear infinite}
@keyframes flow{to{stroke-dashoffset:-24}}
/* Chat */
.chat-box{display:flex;flex-direction:column;height:100%;min-height:280px;max-height:360px}
.chat-log{flex:1;overflow:auto;background:#0c1424;border:1px solid #202f49;border-radius:8px;padding:10px;display:flex;flex-direction:column;gap:8px;margin-bottom:8px}
.msg{padding:7px 10px;border-radius:9px;font-size:12.5px;line-height:1.55;white-space:pre-wrap;overflow-wrap:anywhere;text-align:start;unicode-bidi:plaintext}
.msg.user{background:#1d3b66;align-self:flex-end;max-width:88%}
.msg.lead{background:#16302a;border:1px solid #245749;align-self:flex-start;max-width:92%}
.msg.lead.proactive{border-color:#3b82f6;background:#132642}
.msg.lead.urgent{border-color:#f59e0b;background:#3a2812}
.msg-actions{display:flex;gap:6px;flex-wrap:wrap;margin-top:6px}
.msg.err{background:#4f211c;border:1px solid #8a372f}
.chat-input{display:flex;gap:7px}
pre.term{background:#090f1b;border:1px solid #223048;border-radius:8px;padding:10px;font-size:11.5px;line-height:1.4;max-height:260px;overflow:auto;white-space:pre-wrap;overflow-wrap:anywhere;direction:ltr;text-align:left;color:#cbd5e1}
.report-card{background:#162238;border:1px solid #253654;border-radius:8px;padding:10px;margin:8px 0;font-size:12.5px}
.dot{display:inline-block;width:9px;height:9px;border-radius:50%;margin-inline-end:6px}
.dot.working{background:#34d399;box-shadow:0 0 6px #34d399}.dot.idle,.dot.done{background:#60a5fa}.dot.blocked{background:#fbbf24}.dot.unverified{background:#f87171}.dot.retired{background:#64748b}
.flow-item{display:flex;gap:8px;align-items:center;padding:6px 8px;border-bottom:1px solid #1e2c44;cursor:pointer;font-size:12.5px}
.flow-item:hover{background:#192842}
.legend{display:flex;gap:12px;flex-wrap:wrap;font-size:11.5px;color:#9fb0c8;margin-top:8px}
</style>
</head>
<body>
<header>
  <div><h1>${t.title}</h1><p id="connection">${t.connecting}</p></div>
  <div class="actions">
    <button id="resume" class="good">${t.resume}</button>
    <button id="pause" class="warn">${t.pause}</button>
    <button id="stop" class="warn">${t.stop}</button>
    <button id="recover">${t.recoverAgents}</button>
    <button id="sync-pv">${t.syncPreview}</button>
    <button id="notif-toggle" class="chip" title="Toggle browser notifications">🔔</button>
    <span id="message"></span>
  </div>
</header>

<section class="grid" id="metrics"></section>

<div class="two-col">
  <section style="margin:0">
    <h2>${t.flowTitle}</h2>
    <div class="svg-wrap" id="flow-map"></div>
    <div class="legend">
      <span><i class="dot working"></i>${rtl ? 'در حال کار' : 'Working'}</span>
      <span><i class="dot idle"></i>${rtl ? 'آماده' : 'Idle / Ready'}</span>
      <span><i class="dot blocked"></i>${rtl ? 'نیازمند توجه/مسدود' : 'Blocked'}</span>
      <span><i class="dot unverified"></i>${rtl ? 'قطع/نامشخص' : 'Unverified'}</span>
      <span><i class="dot retired"></i>${rtl ? 'بازنشسته' : 'Retired'}</span>
    </div>
  </section>
  <section style="margin:0" class="chat-box">
    <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px">
      <h2 style="margin:0">${t.chatTitle}</h2>
      <div class="actions">
        <button class="chip" id="q-status">${t.quickStatus}</button>
        <button class="chip" id="q-pause">${t.quickPause}</button>
        <button class="chip" id="q-resume">${t.quickResume}</button>
        <button class="chip" id="q-stop">${t.quickStop}</button>
      </div>
    </div>
    <div class="chat-log" id="chat-log"></div>
    <div class="chat-input">
      <input type="text" id="chat-msg" placeholder="${t.chatPlaceholder}">
      <button id="chat-send">${t.chatSend}</button>
    </div>
  </section>
</div>

<section id="inspector-section">
  <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px">
    <h2 style="margin:0" id="inspector-title">${t.inspectorTitle}</h2>
    <button id="inspector-refresh" class="chip">${t.refreshOut}</button>
  </div>
  <div id="inspector-body"><p>${t.inspectorEmpty}</p></div>
</section>

<section id="auth-section" hidden><h2>${t.authSection}</h2><div id="auths"></div></section>

<div class="two-col">
  <section style="margin:0">
    <h2>${t.previewTitle}</h2>
    <div id="preview-box"></div>
  </section>
  <section style="margin:0">
    <h2>${t.quotaSection}</h2>
    <div id="attention"></div>
    <div class="grid" id="quota"></div>
    <div id="rebalance" style="margin-top:8px;font-size:12px;color:#94a7c4"></div>
  </section>
</div>

<section><h2>${t.handoffsTitle}</h2><div id="handoffs"></div></section>
<section><h2>${t.agentsSection}</h2><table><thead><tr><th>Agent</th><th>Provider / Account / Model</th><th>Status</th><th>Active Job</th></tr></thead><tbody id="agents"></tbody></table></section>
<section><h2>${t.jobsSection}</h2><table><thead><tr><th>Job ID</th><th>Status</th><th>Account</th><th>Attempt</th><th>Summary / Issue</th><th>Action</th></tr></thead><tbody id="jobs"></tbody></table></section>
<section><h2>${t.eventsSection}</h2><table><tbody id="events"></tbody></table></section>

<script nonce="${nonce}">
const token=${JSON.stringify(token)};
const isRtl=${rtl};
const el=id=>document.getElementById(id);
const tx=(e,v)=>{e.textContent=v??'—';};
const node=(tag,label,cls)=>{const x=document.createElement(tag);if(label!=null)tx(x,label);if(cls)x.className=cls;return x;};
const table=(id,rows)=>el(id).replaceChildren(...rows);
const row=(vals,cls)=>{const tr=node('tr',null,cls);for(const v of vals){const td=node('td');if(v instanceof Node)td.append(v);else tx(td,v);tr.append(td);}return tr;};
const svgEl=(tag,attrs={})=>{const x=document.createElementNS('http://www.w3.org/2000/svg',tag);for(const [k,v] of Object.entries(attrs))x.setAttribute(k,String(v));return x;};

let busy=false;
let selectedAgent=null;
let lastState=null;
const baseTitle=document.title;
let unreadCount=0;
let seenLeadIds=null;
let notifEnabled=false;
try{notifEnabled=localStorage.getItem('ph_notif')==='1'&&typeof Notification!=='undefined'&&Notification.permission==='granted';}catch{}
function syncNotifBtn(){const b=el('notif-toggle');if(!b)return;b.textContent=notifEnabled?'🔔':'🔕';b.style.opacity=notifEnabled?'1':'0.65';}
syncNotifBtn();
el('notif-toggle').onclick=async()=>{
  if(typeof Notification==='undefined'){tx(el('message'),isRtl?'مرورگر از اعلان پشتیبانی نمی‌کند':'Browser notifications unavailable');return;}
  if(notifEnabled){notifEnabled=false;try{localStorage.setItem('ph_notif','0');}catch{}syncNotifBtn();return;}
  const perm=await Notification.requestPermission();
  notifEnabled=(perm==='granted');
  try{localStorage.setItem('ph_notif',notifEnabled?'1':'0');}catch{}
  syncNotifBtn();
  tx(el('message'),notifEnabled?(isRtl?'اعلان مرورگر فعال شد':'Notifications enabled'):(isRtl?'مجوز اعلان داده نشد':'Notification permission denied'));
};
window.addEventListener('focus',()=>{unreadCount=0;document.title=baseTitle;});

async function command(action,target){
  if(busy)return;
  if(!confirm((isRtl?'تأیید عملیات: ':'Confirm action: ')+action+(target?' ('+target+')':'')+'?'))return;
  busy=true;
  try{
    const r=await fetch('/control',{method:'POST',headers:{'Content-Type':'application/json','X-Local-Token':token},body:JSON.stringify({action,target})});
    const d=await r.json();
    tx(el('message'),d.spawnedController?(isRtl?'کنترلر در حال راه‌اندازی…':'Starting controller…'):(d.id?('OK: '+d.id.slice(0,8)):(d.error||'Error')));
  }catch(e){tx(el('message'),'Error: '+e.message);}finally{busy=false;}
}
el('pause').onclick=()=>command('pause');
el('stop').onclick=()=>command('stop');
el('resume').onclick=()=>command('resume');
el('recover').onclick=()=>command('recover-agents');
el('sync-pv').onclick=()=>command('sync-preview');
el('q-pause').onclick=()=>command('pause');
el('q-resume').onclick=()=>command('resume');
el('q-stop').onclick=()=>command('stop');
el('q-status').onclick=()=>{el('chat-msg').value=isRtl?'وضعیت فعلی پروژه، فاز، ایجنت‌ها، سهمیه‌ها و مشکلات را دقیق گزارش بده.':'Give me an accurate status report of phase, agents, quotas, and blockers.';sendChat();};

async function sendChat(){
  const input=el('chat-msg');
  const msg=input.value.trim();
  if(!msg)return;
  el('chat-send').disabled=true;
  try{
    const r=await fetch('/chat',{method:'POST',headers:{'Content-Type':'application/json','X-Local-Token':token},body:JSON.stringify({message:msg})});
    const d=await r.json();
    if(d.ok){input.value='';tx(el('message'),isRtl?'پیام به Tech Lead ارسال شد':'Sent to Tech Lead');}
    else tx(el('message'),d.error||'Failed to send');
    await refresh();
    const lead=lastState?.agents?.find(a=>a.role==='lead');
    if(lead)await loadAgent(lead.name);
  }catch(e){tx(el('message'),'Chat error: '+e.message);}
  finally{el('chat-send').disabled=false;}
}
el('chat-send').onclick=sendChat;
el('chat-msg').addEventListener('keydown',e=>{if(e.key==='Enter')sendChat();});

async function loadAgent(name){
  selectedAgent=name;
  tx(el('inspector-title'),${JSON.stringify(t.inspectorTitle)}+': '+name);
  try{
    const r=await fetch('/agent?name='+encodeURIComponent(name),{cache:'no-store',headers:{'X-Local-Token':token}});
    const d=await r.json();
    if(!r.ok)throw Error(d.error||'HTTP '+r.status);
    const wrap=node('div');
    const meta=node('div',null,'grid');
    const a=d.agent;
    const pairs=[
      [isRtl?'نقش':'Role',a.role],
      [isRtl?'وضعیت زنده':'Live Status',a.liveStatus],
      [isRtl?'سرویس‌دهنده / اکانت':'Provider / Account',a.provider+' : '+a.profileId],
      [isRtl?'مدل / تلاش':'Model / Effort',a.model+' / '+a.effort],
      [isRtl?'شناسه نشست':'Session ID',a.sessionId||'—'],
      [isRtl?'برنچ':'Branch',a.branch||'—']
    ];
    for(const [k,v] of pairs){const m=node('div',null,'metric');m.append(node('small',k),node('b',v,'ltr'));meta.append(m);}
    wrap.append(meta);
    if(d.visibleOutput){
      wrap.append(node('h2',isRtl?'آخرین خروجی زندهٔ پنل':'Live Terminal Output'));
      wrap.append(node('pre',d.visibleOutput,'term'));
    }
    wrap.append(node('h2',isRtl?'تسک‌ها و پاسخ‌های ساختاریافته':'Jobs & Structured Responses'));
    if(!d.jobs.length)wrap.append(node('p',isRtl?'هنوز تسکی برای این ایجنت ثبت نشده.':'No jobs recorded for this agent yet.'));
    for(const j of d.jobs){
      const card=node('div',null,'report-card');
      const head=node('div',null,'actions');
      head.append(node('b',j.id,'ltr'),node('span',j.status,'badge '+(j.status==='integrated'||j.status==='accepted'?'ok':j.issue?'alert':'idle')));
      if(j.accountProfile)head.append(node('span','acct: '+j.accountProfile,'badge'));
      card.append(head);
      if(j.issue)card.append(node('p',j.issue,'ltr'));
      if(j.report){
        if(j.report.decision)card.append(node('div','Decision: '+j.report.decision+(j.report.reason?' — '+j.report.reason:'')));
        if(j.report.summary)card.append(node('div',j.report.summary));
        if(j.report.advice)card.append(node('small','Advice: '+j.report.advice));
        if(j.report.findings?.length){
          const ul=node('ul');
          for(const f of j.report.findings){ul.append(node('li',typeof f==='string'?f:f.message));}
          card.append(ul);
        }
        if(j.report.commit)card.append(node('small','Commit: '+j.report.commit,'ltr'));
      }
      wrap.append(card);
    }
    el('inspector-body').replaceChildren(wrap);
  }catch(e){el('inspector-body').replaceChildren(node('p','Error: '+e.message));}
}
el('inspector-refresh').onclick=()=>{if(selectedAgent)loadAgent(selectedAgent);};

function renderWorkflow(s){
  const byRole=r=>s.agents.filter(a=>a.role===r&&a.provision!=='retired');
  const lead=byRole('lead')[0];
  const strat=byRole('strategist')[0];
  const sup=byRole('supervisor')[0];
  const rev=byRole('reviewer')[0];
  const workers=byRole('worker');
  const W=880,H=Math.max(290,110+Math.max(1,workers.length)*62);
  const svg=svgEl('svg',{viewBox:'0 0 '+W+' '+H,width:'100%',style:'max-height:380px'});
  const defs=svgEl('defs');
  const mk=svgEl('marker',{id:'arr',markerWidth:8,markerHeight:8,refX:7,refY:3,orient:'auto'});
  mk.append(svgEl('path',{d:'M0,0 L0,6 L7,3 z',fill:'#4b6b99'}));
  const mka=svgEl('marker',{id:'arr-a',markerWidth:8,markerHeight:8,refX:7,refY:3,orient:'auto'});
  mka.append(svgEl('path',{d:'M0,0 L0,6 L7,3 z',fill:'#34d399'}));
  defs.append(mk,mka);svg.append(defs);

  const drawEdge=(x1,y1,x2,y2,active)=>{
    const mx=(x1+x2)/2;
    const p=svgEl('path',{d:'M'+x1+','+y1+' C'+mx+','+y1+' '+mx+','+y2+' '+x2+','+y2,class:'edge'+(active?' active':''),'marker-end':active?'url(#arr-a)':'url(#arr)'});
    svg.append(p);
  };
  const drawNode=(x,y,w,h,title,sub,status,clickName,extraClass='')=>{
    const g=svgEl('g',{class:'node status-'+(status||'unverified')+(selectedAgent&&selectedAgent===clickName?' is-selected':'')+' '+extraClass});
    g.append(svgEl('rect',{x,y,width:w,height:h}));
    const t1=svgEl('text',{x:x+w/2,y:y+20,'text-anchor':'middle',fill:'#f1f5f9','font-size':12,'font-weight':700});
    t1.textContent=title;g.append(t1);
    const t2=svgEl('text',{x:x+w/2,y:y+36,'text-anchor':'middle',fill:'#94a3b8','font-size':10});
    t2.textContent=sub;g.append(t2);
    if(clickName)g.addEventListener('click',()=>{loadAgent(clickName);renderWorkflow(lastState);});
    svg.append(g);
  };

  const midY=H/2-24;
  // Edges first
  if(lead&&strat)drawEdge(150,midY+24,210,midY+24,strat.liveStatus==='working'||lead.liveStatus==='working');
  if(strat){
    const wList=workers.length?workers:[null];
    const step=(H-60)/Math.max(1,wList.length);
    wList.forEach((wk,i)=>{
      const wy=30+i*step+(step-48)/2;
      drawEdge(365,midY+24,430,wy+24,wk?.liveStatus==='working');
      if(rev)drawEdge(590,wy+24,650,midY+24,rev.liveStatus==='working');
    });
  }
  if(sup&&strat)drawEdge(288,H-66,288,midY+48,sup.liveStatus==='working');
  if(rev)drawEdge(785,midY+24,812,midY+24,s.preview?.exists);

  // Nodes
  if(lead)drawNode(16,midY,134,48,'Tech Lead',(lead.profileId||'default')+' • '+lead.liveStatus,lead.liveStatus,lead.name);
  if(strat)drawNode(210,midY,155,48,'Strategist',(strat.profileId||'default')+' • '+strat.liveStatus,strat.liveStatus,strat.name);
  if(sup)drawNode(210,H-66,155,46,'Supervisor',(sup.profileId||'default')+' • '+sup.liveStatus,sup.liveStatus,sup.name);
  const wList=workers.length?workers:[null];
  const step=(H-60)/Math.max(1,wList.length);
  wList.forEach((wk,i)=>{
    const wy=30+i*step+(step-48)/2;
    if(wk)drawNode(430,wy,160,48,wk.name.split('-').pop().toUpperCase()+' Worker',(wk.job?wk.job.slice(-14):wk.liveStatus),wk.liveStatus,wk.name);
    else drawNode(430,wy,160,48,'Workers','On demand','idle',null);
  });
  if(rev)drawNode(650,midY,135,48,'Reviewer',(rev.profileId||'default')+' • '+rev.liveStatus,rev.liveStatus,rev.name);
  drawNode(812,midY,58,48,s.preview?.branch||'pre-main',s.preview?.sha?s.preview.sha.slice(0,7):'empty',s.preview?.exists?'done':'idle',null);

  el('flow-map').replaceChildren(svg);
}

async function refresh(){
  try{
    const r=await fetch('/state',{cache:'no-store',headers:{'X-Local-Token':token}});
    const s=await r.json();
    if(!r.ok)throw Error(s.error||'HTTP '+r.status);
    lastState=s;
    const age=s.heartbeat?Math.round((Date.now()-s.heartbeat)/1000):null;
    const op=s.operationalState||s.statusSummary;
    const opLabel=(isRtl&&op?.labelFa)?op.labelFa:(op?.label||s.stage);
    tx(el('connection'),s.runId+' | '+(age===null?'Offline':age<20?'Controller live':'Stale heartbeat')+' | '+(age??'—')+'s');

    const metrics=[
      [isRtl?'وضعیت':'State',opLabel],
      [isRtl?'فاز':'Phase',s.phaseIndex!=null?s.phaseIndex+' / '+s.total+(s.phase?' ('+s.phase+')':''):'—'],
      [isRtl?'وظیفه فعال':'Active Task',s.currentTask?s.currentTask.id:'—'],
      [isRtl?'فازهای تأییدشده':'Approved',s.approved.length+' / '+(s.total||0)],
      [isRtl?'پیش‌نمایش':'Preview',s.preview?.branch+': '+(s.preview?.sha?s.preview.sha.slice(0,7):'—')],
      [isRtl?'سخت‌گیری بازبینی':'Strictness',(s.reviewStrictness||'balanced').toUpperCase()+(s.reviewLimitOverride?' (max '+s.reviewLimitOverride+')':'')],
      [isRtl?'مرحله داخلی':'Stage',s.stage]
    ];
    el('metrics').replaceChildren(...metrics.map(([k,v])=>{const m=node('div',null,'metric');m.append(node('small',k),node('b',v));return m;}));

    renderWorkflow(s);

    // Chat log + unread/notification pings for proactive Lead briefings
    const chat=el('chat-log');
    const items=s.leadChat||[];
    const leadIds=items.filter(m=>m.role==='lead'&&!m.error).map(m=>m.id);
    if(seenLeadIds===null){seenLeadIds=new Set(leadIds);}
    else{
      for(const m of items){
        if(m.role==='lead'&&!m.error&&!seenLeadIds.has(m.id)){
          seenLeadIds.add(m.id);
          if(document.hidden||!document.hasFocus()){
            unreadCount++;
            document.title='('+unreadCount+') '+baseTitle;
          }
          if(notifEnabled&&typeof Notification!=='undefined'&&Notification.permission==='granted'){
            try{new Notification(m.urgent?(isRtl?'PhaseHerd — نیاز به تصمیم':'PhaseHerd — Action Needed'):'PhaseHerd Tech Lead',{body:String(m.text||'').slice(0,180)});}catch{}
          }
        }
      }
    }
    if(!items.length)chat.replaceChildren(node('small',isRtl?'هنوز پیامی ارسال نشده. از اینجا مستقیم با Tech Lead گفتگو کنید.':'No messages yet. Chat directly with your Tech Lead here.'));
    else{
      chat.replaceChildren(...items.map(m=>{
        const label=m.role==='user'?'You: ':'Lead'+(m.accountProfile?' ('+m.accountProfile+')':'')+(m.proactive?' • '+(m.event||'alert'):'')+': ';
        const cls='msg '+(m.role==='user'?'user':m.error?'err':('lead'+(m.urgent?' urgent':m.proactive?' proactive':'')));
        const d=node('div',null,cls);
        d.setAttribute('dir','auto');
        d.append(node('span',label+m.text));
        if(Array.isArray(m.actions)&&m.actions.length){
          const bar=node('div',null,'msg-actions');
          for(const act of m.actions){
            const btn=node('button',act.label,act.style==='good'?'good chip':act.style==='warn'?'warn chip':'chip');
            btn.onclick=()=>command(act.action,act.target??undefined);
            bar.append(btn);
          }
          d.append(bar);
        }
        return d;
      }));
      chat.scrollTop=chat.scrollHeight;
    }

    // Preview card
    const pv=s.preview||{};
    const pvWrap=node('div');
    pvWrap.append(node('p',(isRtl?'برنچ: ':'Branch: ')+(pv.branch||'pre-main')+' | SHA: '+(pv.sha?pv.sha.slice(0,10):'—')+' | '+(isRtl?'کامیت جلوتر از ':'Ahead of ')+pv.mainBranch+': '+(pv.aheadOfMain||0),'ltr'));
    if(pv.exists)pvWrap.append(node('pre','git push origin '+pv.branch,'term'));
    if(pv.canPromote)pvWrap.append(node('small',isRtl?'کل پروژه APPROVED شده! با phaseherd promote-main به main منتقل کنید.':'Fully APPROVED! Run phaseherd promote-main to merge into main.'));
    el('preview-box').replaceChildren(pvWrap);

    // Pending owner auths
    const auths=s.pendingAuthorizations||[];
    el('auth-section').hidden=auths.length===0;
    el('auths').replaceChildren(...auths.map(a=>{
      const box=node('div',null,'metric');
      box.append(node('b',a.question),node('small',(a.category||'owner_decision')+' • '+(a.target||'project')));
      const acts=node('div',null,'actions');
      const okBtn=node('button',${JSON.stringify(t.approve)},'good');okBtn.onclick=()=>command('approve-auth',a.id);
      const noBtn=node('button',${JSON.stringify(t.deny)},'warn');noBtn.onclick=()=>command('deny-auth',a.id);
      acts.append(okBtn,noBtn);box.append(acts);return box;
    }));

    // Blocker & quota
    const still=s.controlStatus?.stillExecuting||[];
    const attBox=el('attention');
    tx(attBox,(s.paused||op?.reason||${JSON.stringify(t.noAlert)})+(still.length?' | Executing: '+still.join(', '):''));
    if(s.stage==='REVIEW_LIMIT'&&s.phaseId){
      const rBtn=node('button',isRtl?'مجوز دور بعدی بازبینی ('+s.phaseId+')':'Authorize Next Review Round ('+s.phaseId+')','good');
      rBtn.style.marginInlineStart='10px';
      rBtn.onclick=()=>command('reopen-phase',s.phaseId);
      attBox.append(' ',rBtn);
    }
    el('quota').replaceChildren(...(s.quota?.accounts||[]).map(a=>{
      const x=node('div',null,'metric'),b=node('div',null,'bar'),i=node('i');
      const pct=a.remaining;
      i.style.width=(pct??0)+'%';
      if(pct==null||pct<=8)i.style.background='#ed8e59';
      b.append(i);
      const val=pct==null?(a.unlimited?${JSON.stringify(t.freeModel)}:${JSON.stringify(t.unknownQuota)}):pct.toFixed(1)+'%';
      x.append(node('small',a.name+(a.inPool?' [POOL]':'')),node('b',val),b);
      if(a.resetAt)x.append(node('small',${JSON.stringify(t.resetPrefix)}+a.resetAt));
      return x;
    }));
    const sw=s.accountSwitchHistory||[];
    tx(el('rebalance'),sw.length?(isRtl?'آخرین جابه‌جایی سهمیه: ':'Last rebalance: ')+sw[sw.length-1].agent+' ('+sw[sw.length-1].from+' → '+sw[sw.length-1].to+')':'');

    // Handoffs timeline
    el('handoffs').replaceChildren(...(s.flow||[]).slice(0,14).map(f=>{
      const div=node('div',null,'flow-item');
      div.append(
        node('span',f.from+' → '+f.toRole,'ltr'),
        node('span',f.id,'ltr badge'),
        node('span',f.status,'badge '+(f.status==='integrated'||f.status==='accepted'?'ok':f.issue?'alert':'idle')),
        node('small',f.issue||f.summary||'')
      );
      div.onclick=()=>loadAgent(f.to);
      return div;
    }));

    // Agents table
    table('agents',s.agents.map(a=>row([
      node('span',a.label+(a.role==='worker'?' ('+a.name.split('-').pop()+')':'')),
      node('span',a.provider+' / '+a.profileId+' / '+a.model,'ltr'),
      node('span',a.liveStatus,'badge '+(a.liveStatus==='working'?'work':a.liveStatus==='idle'||a.liveStatus==='done'?'idle':a.liveStatus==='blocked'?'alert':a.liveStatus==='retired'?'muted':'alert')),
      node('span',a.job||'—','ltr')
    ],'clickable'+(selectedAgent===a.name?' selected':''))));
    el('agents').querySelectorAll('tr').forEach((tr,idx)=>{tr.onclick=()=>{loadAgent(s.agents[idx].name);renderWorkflow(lastState);};});

    // Jobs table
    table('jobs',s.jobs.slice().reverse().slice(0,40).map(j=>{
      const st=node('span',j.integrated?'integrated':j.status,'badge '+(j.integrated||j.status==='accepted'?'ok':j.issue?'alert':'idle'));
      const actions=node('div',null,'actions');
      const btn=node('button',${JSON.stringify(t.retry)},'chip');
      btn.disabled=!j.issue||!['intent','sent'].includes(j.status)||['intro','final','supervise','advice','owner-brief'].includes(j.kind);
      btn.onclick=e=>{e.stopPropagation();command('retry',j.id);};
      actions.append(btn);
      if(j.kind==='worker'&&j.issue&&['intent','sent'].includes(j.status)&&s.stage==='WORK'){
        const rp=node('button',${JSON.stringify(t.replan)},'chip');
        rp.disabled=Boolean(s.replan);
        rp.onclick=e=>{e.stopPropagation();command('replan-task',j.id);};
        actions.append(rp);
      }
      const tr=row([node('span',j.id,'ltr'),st,node('span',j.accountProfile||'—','ltr'),j.attempt,node('div',j.issue||j.summary||j.commit||'—','ltr'),actions],'clickable');
      tr.onclick=()=>loadAgent(j.agent);
      return tr;
    }));

    table('events',s.events.slice().reverse().slice(0,25).map(e=>row([e.at,e.event,e.detail])));
  }catch(e){tx(el('connection'),'Connection error: '+e.message);}
}
refresh();setInterval(refresh,2500);
</script>
</body>
</html>`;
}

function validToken(supplied, expected) {
  if (typeof supplied !== 'string' || !/^[a-f0-9]{48}$/.test(supplied)) return false;
  return timingSafeEqual(Buffer.from(supplied), Buffer.from(expected));
}

export async function dashboard(db, cfg, project) {
  const token = randomBytes(24).toString('hex');
  const nonce = randomBytes(16).toString('hex');
  const port = cfg.dashboardPort || 47631;
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw Error('Invalid dashboard port');
  const host = `127.0.0.1:${port}`;
  const origin = `http://${host}`;
  const lang = cfg.reportLanguage || 'en';

  const server = http.createServer((req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    const urlObj = new URL(req.url || '/', origin);
    const json = (code, obj) => {
      res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(obj));
    };
    if (req.headers.host !== host) {
      json(403, { error: 'Local host header required' });
      return;
    }
    if (req.method === 'GET' && urlObj.pathname === '/') {
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'`,
      });
      res.end(renderHtml(token, nonce, lang));
      return;
    }
    if (req.method === 'GET' && urlObj.pathname === '/state') {
      if (!validToken(req.headers['x-local-token'], token)) {
        json(403, { error: 'Invalid local authorization' });
        return;
      }
      try {
        json(200, sanitizeDashboardState(db.load(), db, cfg));
      } catch (e) {
        json(500, { error: e.message });
      }
      return;
    }
    if (req.method === 'GET' && urlObj.pathname === '/agent') {
      if (!validToken(req.headers['x-local-token'], token)) {
        json(403, { error: 'Invalid local authorization' });
        return;
      }
      const name = urlObj.searchParams.get('name');
      if (!name || name.length > 120) {
        json(400, { error: 'Valid agent name required' });
        return;
      }
      try {
        const detail = buildAgentDetail(db.load(), name, { includeVisible: urlObj.searchParams.get('visible') !== '0' });
        if (!detail) {
          json(404, { error: 'Agent not found' });
          return;
        }
        json(200, detail);
      } catch (e) {
        json(500, { error: e.message });
      }
      return;
    }
    if (req.method === 'POST' && urlObj.pathname === '/chat') {
      if (req.headers.origin !== origin || !validToken(req.headers['x-local-token'], token)) {
        json(403, { error: 'Invalid local authorization' });
        return;
      }
      let raw = '';
      req.on('data', (chunk) => {
        raw += chunk;
        if (raw.length > 8192) req.destroy();
      });
      req.on('end', async () => {
        try {
          const body = JSON.parse(raw);
          const message = typeof body.message === 'string' ? body.message.trim() : '';
          if (!message || message.length > 2000) throw Error('Message must be 1..2000 characters');
          const s = db.load();
          let lead = (s.agents || []).find((a) => a.role === 'lead');
          if (!lead) throw Error('Tech Lead agent not configured');
          const chatId = randomBytes(6).toString('hex');
          const chatFile = path.join(s.stateDir, 'lead-chat.jsonl');
          const repliesDir = leadChatRepliesDir(s.stateDir);
          fs.mkdirSync(repliesDir, { recursive: true });
          const replyPath = path.join(repliesDir, `${chatId}.json`);
          appendJsonl(chatFile, { id: chatId, at: new Date().toISOString(), role: 'user', text: redactSecrets(message) });
          let delivered = false;
          let deliverError = null;
          let switchedTo = null;
          try {
            const allLive = listAgents();
            const matched = matchAgentCandidate(lead, allLive, new Set(), s.agents || []);
            let live = matched?.entry || null;
            if (!live) throw Error('Tech Lead session not currently live in Herdr; click Reconcile Team or run phaseherd resume.');
            // Quota-aware pool rebalancing for direct chat when Lead is idle & low on quota.
            const poolCfg = cfg.quota?.accountPools?.[lead.provider];
            if (Array.isArray(poolCfg) && poolCfg.length >= 2 && ready(live) && Array.isArray(s.quota?.accounts)) {
              const profilesObj = loadProfiles();
              s.rrCounters ??= {};
              const choice = selectPoolAccount(lead, cfg, s.quota.accounts, profilesObj, s.rrCounters);
              if (choice) {
                const adapter = getProvider(lead.provider);
                if (adapter) {
                  if (typeof choice.nextCursor === 'number') s.rrCounters[lead.provider] = choice.nextCursor;
                  const sw = await switchAgentAccount(s, lead, choice, adapter, (ev, d) => db.save(s, ev, d), { pollAttempts: 12, pollDelayMs: 800, restartInPane: true });
                  if (sw.restarted) {
                    switchedTo = choice.profileId;
                    live = liveFor(lead, listAgents()) || live;
                  }
                }
              }
            }
            const prompt = `Direct user message via Dashboard (${chatId}): ${message}\nRead ${path.join(s.stateDir, 'team-status.json')} for live project status. Answer concisely in the user's language. Write your full reply atomically as UTF-8 JSON {"id":"${chatId}","at":"<ISO>","accountProfile":"${lead.profileId || 'default'}","text":"<your reply>"} to ${JSON.stringify(replyPath)} so it renders cleanly inside the Dashboard chat box. Do not modify source code or state directly; use phaseherd lead-request if a controller action is requested.`;
            sendPrompt(live.name || live.pane_id, prompt);
            delivered = true;
          } catch (e) {
            deliverError = e.message;
            appendJsonl(chatFile, { id: `${chatId}-err`, at: new Date().toISOString(), role: 'lead', error: true, text: deliverError });
          }
          json(delivered ? 200 : 409, { ok: delivered, id: chatId, delivered, accountProfile: lead.profileId || 'default', switchedTo, error: deliverError });
        } catch (e) {
          json(400, { error: e.message });
        }
      });
      return;
    }
    if (req.method === 'POST' && urlObj.pathname === '/control') {
      if (req.headers.origin !== origin || !validToken(req.headers['x-local-token'], token)) {
        json(403, { error: 'Invalid local authorization' });
        return;
      }
      let raw = '';
      req.on('data', (chunk) => {
        raw += chunk;
        if (raw.length > 4096) req.destroy();
      });
      req.on('end', () => {
        try {
          const body = JSON.parse(raw);
          if (!['pause', 'stop', 'resume', 'retry', 'recover-agents', 'sync-preview', 'lead-consult', 'replan-task', 'reopen-phase', 'set-review-limit', 'set-strictness', 'clear-cooldown', 'approve-auth', 'deny-auth'].includes(body.action)) {
            throw Error('Invalid control action');
          }
          const id = db.enqueue(body.action, body.target || null);
          let spawnedController = false;
          if (body.action === 'resume') {
            const beat = db.heartbeat();
            const stale = !beat || (Date.now() - beat > 25000);
            if (stale) {
              try {
                const child = spawn(
                  process.execPath,
                  [path.join(PACKAGE_ROOT, 'bin', 'phaseherd.mjs'), 'resume', '--project', project],
                  { detached: true, stdio: 'ignore', windowsHide: true }
                );
                child.unref();
                spawnedController = true;
              } catch {}
            }
          }
          json(200, { id, spawnedController });
        } catch (e) {
          json(400, { error: e.message });
        }
      });
      return;
    }
    json(404, { error: 'Not found' });
  });

  await new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(port, '127.0.0.1', () => {
      console.log(`Dashboard: ${origin} | ${project} (localhost only). Press Ctrl+C to stop.`);
    });
    process.once('SIGINT', () => server.close(resolve));
    process.once('SIGTERM', () => server.close(resolve));
  });
  db.close();
}
