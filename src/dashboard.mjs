import http from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { classifyBlocker, summarizeOperationalState, summarizeRunStatus } from './recovery.mjs';

// Expose only sanitized operational state: never raw prompts, credentials, or terminal logs.
export function sanitizeDashboardState(s, db) {
  const statusSummary = summarizeRunStatus(s);
  const operationalState = statusSummary.operationalState || summarizeOperationalState(s);
  const jobs = Object.values(s.jobs || {});
  const activeTask = jobs.find((j) => j.kind === 'worker' && ['pending', 'intent', 'sent'].includes(j.status))
    || jobs.find((j) => ['pending', 'intent', 'sent'].includes(j.status) && j.kind !== 'intro')
    || null;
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
    currentTask: activeTask ? { id: activeTask.id, kind: activeTask.kind, agent: activeTask.agent, status: activeTask.status, issue: activeTask.issue || null } : null,
    approved: (s.phases || []).map((p) => ({ id: p.id, title: p.title, sha: p.sha, tag: p.tag })),
    paused: s.paused || null,
    leadAttention: s.leadAttention || null,
    replan: s.replanRequest || s.replan || null,
    lastReconcile: s.lastReconcile || null,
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
          accounts: (s.quota.accounts || []).map((a) => ({
            name: a.name,
            accountKey: a.accountKey,
            provider: a.provider,
            roles: a.roles || [],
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
    agents: (s.agents || []).map((a) => ({
      name: a.name,
      label: a.label,
      role: a.role,
      provider: a.provider,
      profileId: a.profileId || 'default',
      model: a.model,
      effort: a.effort,
      provision: a.provision,
      liveStatus: a.liveStatus,
      sessionBound: Boolean(a.sessionId || (a.provision === 'started' && a.terminalId)),
      contextPercent: a.contextPercent ?? null,
      lastReconcileError: a.lastReconcileError || null,
      job:
        jobs.find(
          (j) => j.agent === a.name && ['pending', 'intent', 'sent'].includes(j.status) && j.kind !== 'intro'
        )?.id || null,
    })),
    jobs: jobs.map((j) => ({
      id: j.id,
      kind: j.kind,
      agent: j.agent,
      provider: j.provider || null,
      status: j.status,
      attempt: j.attempt,
      issue: j.issue || null,
      blocker: j.issue ? classifyBlocker(j, null, s.protectedPaths || []) : null,
      integrated: Boolean(j.integrated),
      commit: j.report?.commit || null,
    })),
    commands: db.commands(30),
    events: db.events(40).map((e) => ({
      at: e.at,
      event: e.event,
      seq: e.seq,
      detail: e.detail?.id || e.detail?.agent || e.detail?.stage || e.detail?.phase || e.detail?.action || '',
    })),
  };
}

function renderHtml(token, nonce, lang = 'en') {
  const rtl = lang === 'fa';
  const t = rtl
    ? {
        title: 'PhaseHerd — مرکز کنترل',
        connecting: 'در حال اتصال…',
        pause: 'مکث کل پروژه',
        stop: 'توقف ایمن پروژه',
        resume: 'ادامه / بازیابی خودکار',
        consult: 'مشورت محدود با لیدر',
        recoverAgents: 'همگام‌سازی ایجنت‌ها',
        authSection: 'تصمیم‌های منتظر تأیید مالک',
        approve: 'تأیید',
        deny: 'رد',
        recoverySection: 'فعالیت بازیابی و همگام‌سازی',
        quotaSection: 'وضعیت، مانع فعلی و سهمیه',
        agentsSection: 'تیم و وضعیت زنده ایجنت‌ها',
        jobsSection: 'وظایف و Checkpoint',
        phasesSection: 'فازهای تأییدشده',
        eventsSection: 'رخدادهای اخیر',
        commandsSection: 'دستورهای کنترلی',
        retry: 'تلاش مجدد',
        replan: 'بازبرنامه‌ریزی',
        leadNotice: 'اعلان لیدر',
        noAlert: 'بدون مانع فعال',
        unknownQuota: 'نامشخص (نامحدود نیست)',
        freeModel: 'مدل رایگان',
        resetPrefix: 'بازنشانی: ',
      }
    : {
        title: 'PhaseHerd Control Center',
        connecting: 'Connecting…',
        pause: 'Pause Project',
        stop: 'Stop Project',
        resume: 'Resume / Auto-Restore',
        consult: 'Lead Consult Window',
        recoverAgents: 'Reconcile Team',
        authSection: 'Pending Owner Authorizations',
        approve: 'Approve',
        deny: 'Deny',
        recoverySection: 'Recovery & Session Activity',
        quotaSection: 'Status, Blocker & Quota',
        agentsSection: 'Team & Live Agent Status',
        jobsSection: 'Jobs & Checkpoints',
        phasesSection: 'Approved Phases',
        eventsSection: 'Recent Events',
        commandsSection: 'Control Commands',
        retry: 'Retry',
        replan: 'Replan',
        leadNotice: 'Lead Notice',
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
:root{font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;color:#e7edf7;background:#0f1724;color-scheme:dark}
*{box-sizing:border-box}
body{max-width:1440px;margin:auto;padding:24px}
header{display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap}
h1{font-size:22px;margin:0}h2{font-size:16px;margin:0 0 12px}p{color:#aebbd0;margin:4px 0 0}
section{border:1px solid #263246;background:#141e2e;border-radius:12px;padding:16px;margin:16px 0;overflow:auto}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:12px}
.metric{background:#1b283d;padding:14px;border-radius:9px}
.metric b{display:block;font-size:20px;margin-top:6px}
button{background:#234166;border:1px solid #3f6391;border-radius:8px;color:#f0f6ff;padding:8px 13px;cursor:pointer}
button:disabled{opacity:.45;cursor:default}
button.warn{background:#663c24;border-color:#9e603b}
table{width:100%;border-collapse:collapse;font-size:13px;min-width:660px}
th,td{text-align:start;padding:8px 10px;border-bottom:1px solid #253145;vertical-align:top}
th{color:#94a8c7}
.ltr{direction:ltr;unicode-bidi:isolate;overflow-wrap:anywhere}
.bar{height:7px;background:#2f3d54;border-radius:6px;overflow:hidden;margin-top:6px}
.bar>i{display:block;height:100%;background:#4fd19e}
.badge{border-radius:24px;padding:3px 9px;background:#28364a;white-space:nowrap;font-size:12px}
.ok{background:#144f3a}.alert{background:#783d29}
small{color:#96a6bc}#attention{color:#ffc186;white-space:pre-wrap;margin-bottom:10px}#connection{color:#9ed4b5}
.actions{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
</style>
</head>
<body>
<header>
  <div><h1>${t.title}</h1><p id="connection">${t.connecting}</p></div>
  <div class="actions">
    <button id="resume">${t.resume}</button>
    <button id="pause" class="warn">${t.pause}</button>
    <button id="stop" class="warn">${t.stop}</button>
    <button id="recover">${t.recoverAgents}</button>
    <button id="consult">${t.consult}</button>
    <span id="message"></span>
  </div>
</header>
<section class="grid" id="metrics"></section>
<section id="auth-section" hidden><h2>${t.authSection}</h2><div id="auths"></div></section>
<section><h2>${t.quotaSection}</h2><div id="attention"></div><div id="lead-attention"></div><div class="grid" id="quota"></div></section>
<section><h2>${t.recoverySection}</h2><div id="recovery"></div></section>
<section><h2>${t.agentsSection}</h2><table><thead><tr><th>Agent</th><th>Provider / Model / Effort</th><th>Session</th><th>Active Job</th></tr></thead><tbody id="agents"></tbody></table></section>
<section><h2>${t.jobsSection}</h2><table><thead><tr><th>Job ID</th><th>Status</th><th>Attempt</th><th>Issue / Commit</th><th>Action</th></tr></thead><tbody id="jobs"></tbody></table></section>
<section><h2>${t.phasesSection}</h2><div id="phases"></div></section>
<section><h2>${t.eventsSection}</h2><table><tbody id="events"></tbody></table></section>
<section><h2>${t.commandsSection}</h2><table><tbody id="commands"></tbody></table></section>
<script nonce="${nonce}">
const token=${JSON.stringify(token)};
const el=id=>document.getElementById(id);
const tx=(e,v)=>{e.textContent=v??'—';};
const node=(tag,label,cls)=>{const x=document.createElement(tag);if(label!=null)tx(x,label);if(cls)x.className=cls;return x;};
const table=(id,rows)=>el(id).replaceChildren(...rows);
const row=vals=>{const tr=node('tr');for(const v of vals){const td=node('td');if(v instanceof Node)td.append(v);else tx(td,v);tr.append(td);}return tr;};
let busy=false;
async function command(action,target){
  if(busy)return;
  if(!confirm('Confirm action: '+action+(target?' ('+target+')':'')+'?'))return;
  busy=true;
  try{
    const r=await fetch('/control',{method:'POST',headers:{'Content-Type':'application/json','X-Local-Token':token},body:JSON.stringify({action,target})});
    const d=await r.json();
    tx(el('message'),d.id?'Queued: '+d.id:d.error);
  }catch(e){tx(el('message'),'Error: '+e.message);}finally{busy=false;}
}
el('pause').onclick=()=>command('pause');
el('stop').onclick=()=>command('stop');
el('resume').onclick=()=>command('resume');
el('recover').onclick=()=>command('recover-agents');
el('consult').onclick=()=>command('lead-consult');
const isRtl=${rtl};
async function refresh(){
  try{
    const r=await fetch('/state',{cache:'no-store',headers:{'X-Local-Token':token}});
    const s=await r.json();
    if(!r.ok)throw Error(s.error||'HTTP '+r.status);
    const age=s.heartbeat?Math.round((Date.now()-s.heartbeat)/1000):null;
    const op=s.operationalState||s.statusSummary;
    const opLabel=(isRtl&&op?.labelFa)?op.labelFa:(op?.label||s.stage);
    tx(el('connection'),s.runId+' | '+(age===null?'No controller':age<20?'Controller active':'Stale heartbeat')+' | '+(age??'—')+'s');
    const metrics=[
      [isRtl?'وضعیت عملیاتی':'Operational State',opLabel],
      [isRtl?'فاز':'Phase',s.phaseIndex!=null?s.phaseIndex+' / '+s.total+(s.phase?' ('+s.phase+')':''):'—'],
      [isRtl?'وظیفه فعلی':'Current Task',s.currentTask?s.currentTask.id:'—'],
      [isRtl?'فازهای تأییدشده':'Approved Phases',s.approved.length],
      [isRtl?'کارهای پذیرفته‌شده':'Accepted Jobs',s.jobs.filter(j=>j.status==='accepted').length+' / '+s.jobs.length],
      [isRtl?'مرحله داخلی':'Stage',s.stage]
    ];
    el('metrics').replaceChildren(...metrics.map(([k,v])=>{const x=node('div',null,'metric');x.append(node('small',k),node('b',v));return x;}));
    const auths=s.pendingAuthorizations||[];
    el('auth-section').hidden=auths.length===0;
    el('auths').replaceChildren(...auths.map(a=>{
      const box=node('div',null,'metric');
      box.append(node('b',a.question),node('small',(a.category||'owner_decision')+' • '+(a.target||'project')));
      const acts=node('div',null,'actions');
      const okBtn=node('button',${JSON.stringify(t.approve)});
      okBtn.onclick=()=>command('approve-auth',a.id);
      const noBtn=node('button',${JSON.stringify(t.deny)},'warn');
      noBtn.onclick=()=>command('deny-auth',a.id);
      acts.append(okBtn,noBtn);
      box.append(acts);
      return box;
    }));
    const still=s.controlStatus?.stillExecuting||[];
    const blockerText=(s.paused||op?.reason||${JSON.stringify(t.noAlert)})+(still.length?' | Executing: '+still.join(', '):'');
    tx(el('attention'),blockerText);
    tx(el('lead-attention'),s.leadAttention?${JSON.stringify(t.leadNotice)}+': '+s.leadAttention:'');
    const lr=s.lastReconcile;
    const recText=lr?('Last reconcile: '+lr.at+' | healthy='+lr.healthy+' reconnected='+lr.reconnected+' restarted='+lr.restarted+' failed='+(lr.failed?.length||0)):'No reconciliation recorded yet';
    tx(el('recovery'),recText+(s.scopeReplans?.length?' | Scope replans: '+s.scopeReplans.length:''));
    el('quota').replaceChildren(...(s.quota?.accounts||[]).map(a=>{
      const x=node('div',null,'metric'),b=node('div',null,'bar'),i=node('i');
      const pct=a.remaining;
      i.style.width=(pct??0)+'%';
      if(pct==null||pct<=8)i.style.background='#ed8e59';
      b.append(i);
      const val=pct==null?(a.unlimited?${JSON.stringify(t.freeModel)}:${JSON.stringify(t.unknownQuota)}):pct.toFixed(1)+'%';
      x.append(node('small',a.name),node('b',val),b);
      if(a.resetAt)x.append(node('small',${JSON.stringify(t.resetPrefix)}+a.resetAt));
      return x;
    }));
    table('agents',s.agents.map(a=>row([
      a.label,
      node('span',a.provider+' / '+a.model+' / '+a.effort+(a.contextPercent==null?'':' / ctx '+a.contextPercent+'%'),'ltr'),
      a.liveStatus||a.provision,
      node('span',a.job,'ltr')
    ])));
    table('jobs',s.jobs.map(j=>{
      const st=node('span',j.integrated?'integrated':j.status,'badge '+(j.integrated||j.status==='accepted'?'ok':j.issue?'alert':''));
      const btn=node('button',${JSON.stringify(t.retry)});
      btn.disabled=!j.issue||!['intent','sent'].includes(j.status)||['intro','final','supervise','advice'].includes(j.kind);
      btn.onclick=()=>command('retry',j.id);
      const actions=node('div',null,'actions');
      actions.append(btn);
      if(j.kind==='worker'&&j.issue&&['intent','sent'].includes(j.status)&&s.stage==='WORK'){
        const rp=node('button',${JSON.stringify(t.replan)});
        rp.disabled=Boolean(s.replan);
        rp.onclick=()=>command('replan-task',j.id);
        actions.append(rp);
      }
      const detail=j.issue?(j.blocker?.label?'['+j.blocker.label+'] ':'')+j.issue:(j.commit||'—');
      return row([node('span',j.id,'ltr'),st,j.attempt,node('div',detail,'ltr'),actions]);
    }));
    el('phases').replaceChildren(...s.approved.map(p=>node('p',p.title+' • '+p.sha.slice(0,12)+' • '+p.tag,'ltr')));
    table('events',s.events.slice().reverse().map(e=>row([e.at,e.event,e.detail])));
    table('commands',s.commands.map(c=>row([c.at,c.action,c.target,c.status,c.result])));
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
    const json = (code, obj) => {
      res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(obj));
    };
    if (req.headers.host !== host) {
      json(403, { error: 'Local host header required' });
      return;
    }
    if (req.method === 'GET' && req.url === '/') {
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'`,
      });
      res.end(renderHtml(token, nonce, lang));
      return;
    }
    if (req.method === 'GET' && req.url === '/state') {
      if (!validToken(req.headers['x-local-token'], token)) {
        json(403, { error: 'Invalid local authorization' });
        return;
      }
      try {
        json(200, sanitizeDashboardState(db.load(), db));
      } catch (e) {
        json(500, { error: e.message });
      }
      return;
    }
    if (req.method === 'POST' && req.url === '/control') {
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
          if (!['pause', 'stop', 'resume', 'retry', 'recover-agents', 'lead-consult', 'replan-task', 'reopen-phase', 'approve-auth', 'deny-auth'].includes(body.action)) {
            throw Error('Invalid control action');
          }
          json(200, { id: db.enqueue(body.action, body.target || null) });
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
