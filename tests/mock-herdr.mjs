import fs from 'node:fs';

// Cross-platform mock Herdr CLI (CommonJS string injected via writeMockShim).
export const MOCK_HERDR_SOURCE = `
const fs = require('fs');
const path = require('path');
const cp = require('child_process');
const a = process.argv.slice(2);
const stateFile = process.env.MOCK_HERDR_STATE;
const record = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
const write = () => fs.writeFileSync(stateFile, JSON.stringify(record));
const gitExe = process.platform === 'win32' ? 'git.exe' : 'git';
const g = (cwd, ...args) => {
  const r = cp.spawnSync(gitExe, args, { cwd, encoding: 'utf8', windowsHide: true });
  if (r.status) throw Error(r.stderr + ' ' + args.join(' '));
  return r.stdout.trim();
};
function pane(args) {
  const no = ++record.counter;
  const id = 'p' + no;
  const tab = 't' + no;
  const cwd = args[args.indexOf('--cwd') + 1];
  record.panes.push({ pane_id: id, tab_id: tab, cwd, terminal_id: 'term-' + no, agent_status: 'idle', agent: null });
  return { root_pane: { pane_id: id }, tab: { tab_id: tab }, workspace: { workspace_id: 'ws1' } };
}
let result = {};
try {
  if (a[0] === '--version') { console.log('herdr 0.9.5'); process.exit(0); }
  if (a[0] === 'workspace' && a[1] === 'list') result = { workspaces: [{ workspace_id: 'ws1' }] };
  else if (a[0] === 'workspace' && a[1] === 'create') result = pane(a);
  else if (a[0] === 'tab' && a[1] === 'create') result = pane(a);
  else if (a[0] === 'pane' && a[1] === 'run') {
    const x = record.panes.find(q => q.pane_id === a[2]);
    x.agent = a[3].startsWith('codex') ? 'codex' : a[3].startsWith('agy') ? 'agy' : a[3].startsWith('claude') ? 'claude' : 'opencode';
    write();
    process.exit(0); // Match real Herdr 0.9.5 non-JSON output for pane run.
  }
  else if (a[0] === 'agent' && a[1] === 'list') result.agents = record.panes.filter(x => x.agent);
  else if (a[0] === 'agent' && a[1] === 'rename') {
    const x = record.panes.find(q => q.pane_id === a[2]);
    x.name = a[3];
  }
  else if (a[0] === 'agent' && a[1] === 'read') { console.log('10.0K (12%) ctrl+p commands'); process.exit(0); }
  else if (a[0] === 'agent' && a[1] === 'send-keys') {
    const x = record.panes.find(q => q.name === a[2]);
    if (x) x.agent_status = 'idle';
    record.interrupts.push(a[2]);
  }
  else if (a[0] === 'agent' && a[1] === 'prompt') {
    const x = record.panes.find(q => q.name === a[2]);
    if (!x || x.agent_status !== 'idle') throw Error('Duplicate/busy dispatch');
    const match = a[3].match(/Read ("(?:[^"\\\\]|\\\\.)*") and /);
    if (!match) throw Error('No job spec path found in prompt');
    const j = JSON.parse(fs.readFileSync(JSON.parse(match[1]), 'utf8'));
    record.prompts.push({ id: j.id, kind: j.kind, attempt: j.attempt, sha: j.inputSha, agent: x.name });
    write();
    const r = { jobId: j.id, attempt: j.attempt, inputSha: j.inputSha, status: 'DONE', summary: 'mock evidence' };
    const state = JSON.parse(fs.readFileSync(j.state, 'utf8'));
    const mkTask = (id, scope, dependsOn = []) => ({ id, objective: 'Add ' + id, scope: [scope], dependsOn, profile: 'standard' });
    if (j.kind === 'intro') {
      fs.writeFileSync(j.request, JSON.stringify({ objective: 'Two phase application', acceptance: ['All files exist'], architecture: 'Mock JS' }));
      x.agent_status = 'working';
      write();
    } else if (j.kind === 'roadmap') {
      r.phases = [
        { id: 'one', title: 'Phase one', objective: 'Foundation', acceptance: ['a,b,c,e'] },
        { id: 'two', title: 'Phase two', objective: 'Final module', acceptance: ['d'] },
      ];
    } else if (j.kind === 'plan') {
      if (j.id === 'p-one-r1-plan') {
        r.workerCount = 2;
        r.tasks = [mkTask('a', 'a.js'), mkTask('b', 'b.js'), mkTask('e', 'e.js'), mkTask('c', 'c.js', ['a', 'b', 'e'])];
      } else if (j.id === 'p-one-r2-plan') {
        r.workerCount = 1;
        r.tasks = [mkTask('fix', 'a.js')];
      } else {
        r.workerCount = 1;
        r.tasks = [mkTask('d', 'd.js')];
      }
    } else if (j.kind === 'worker') {
      if (j.task === 'b' && j.attempt === 1) {
        write();
        console.log(JSON.stringify({ result: { type: 'agent_prompted' } }));
        process.exit(0);
      }
      const f = j.scope[0];
      fs.appendFileSync(path.join(x.cwd, f), 'export function ' + j.task + '(){ return 1; }\\n');
      g(x.cwd, 'add', f);
      const tr = Object.entries(j.trailers).map(([k, v]) => k + ': ' + v).join('\\n');
      g(x.cwd, '-c', 'user.name=' + x.name, '-c', 'user.email=' + x.name + '@local.invalid', 'commit', '-m', 'Implement ' + j.task, '-m', tr);
      r.commit = g(x.cwd, 'rev-parse', 'HEAD');
      const test = cp.spawnSync(process.execPath, ['--check', f], { cwd: x.cwd });
      r.tests = [{ command: 'node --check ' + f, exitCode: test.status }];
      r.unrunChecks = [];
      fs.writeFileSync(j.reportPath, JSON.stringify(r));
      if (j.task === 'a' && process.env.MOCK_CRASH === '1' && !record.crashed) {
        record.crashed = true;
        write();
        const targetPid = Number(process.env.MOCK_CONTROLLER_PID || process.ppid);
        process.kill(targetPid, 'SIGKILL');
      }
    } else if (j.kind === 'supervise') {
      r.decision = 'RETRY';
      r.reason = 'Idle with no report, unchanged worktree';
      r.advice = 'Continue same job';
    } else if (j.kind === 'review' || j.kind === 'review-slice') {
      const check = cp.spawnSync(process.execPath, ['--check', 'a.js'], { cwd: x.cwd });
      r.tests = [{ command: 'node --check a.js', exitCode: check.status }];
      r.duplicateDispositions = [];
      if (j.id === 'p-one-r1-review') {
        r.status = 'CHANGES_REQUIRED';
        r.findings = ['Add approved repair to a.js'];
      } else {
        r.status = 'APPROVED';
        r.findings = [];
      }
    } else if (j.kind === 'final') {
      fs.writeFileSync(path.join(state.stateDir, 'final-report.html'), '<html lang="en" dir="ltr"><title>Final</title></html>');
    } else if (j.kind === 'advice') {
      r.decision = 'RETRY';
      r.reason = 'Mock advice';
      r.advice = 'Continue';
    } else {
      throw Error('Unexpected job kind: ' + j.kind);
    }
    if (j.kind !== 'intro') fs.writeFileSync(j.reportPath, JSON.stringify(r));
    write();
  }
  write();
  console.log(JSON.stringify({ result }));
} catch (e) {
  console.error(e.stack || e.message);
  process.exit(1);
}
`;
void fs;
