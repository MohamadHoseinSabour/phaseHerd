import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { acquireRunLocks, git } from '../src/core.mjs';
import { createDefaultConfig, validateConfig } from '../src/config.mjs';
import { buildFastFixPlan } from '../src/plan.mjs';
import { detectSuggestedChecks } from '../src/detect-checks.mjs';
import { indexCodebase, refreshMemoryIncremental } from '../src/memory.mjs';
import { getProvider } from '../src/providers/index.mjs';
import { Store } from '../src/store.mjs';
import { formatRoleTable } from '../src/ui.mjs';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'phaseherd-impr-'));
try {
  // 1. Per-account locking: unrelated accounts run concurrently; shared account blocked
  const globalRoot = path.join(temp, 'global');
  const projA = path.join(temp, 'projA');
  const projB = path.join(temp, 'projB');
  const projC = path.join(temp, 'projC');
  const relA = acquireRunLocks(globalRoot, projA, ['codex:acc1', 'opencode:free'], 'A');
  // Separate account (claude) + shared opencode:free MUST succeed concurrently
  const relB = acquireRunLocks(globalRoot, projB, ['claude:default', 'opencode:free'], 'B');
  // Same account (codex:acc1) on another project MUST fail cleanly
  assert.throws(() => acquireRunLocks(globalRoot, projC, ['codex:acc1'], 'C'), /already running.*codex:acc1/);
  // Same project lock MUST fail cleanly
  assert.throws(() => acquireRunLocks(globalRoot, projA, ['antigravity:default'], 'A'), /already running/);
  relA();
  relB();
  // After release, projC acquires cleanly
  const relC = acquireRunLocks(globalRoot, projC, ['codex:acc1'], 'C');
  relC();

  // 2. Fast Fix planner (requires confirmed scopeComplete: true)
  const cfg = createDefaultConfig({ preset: 'codex-opencode' });
  const fast = buildFastFixPlan([{ message: 'Fix typo', scope: ['src/app.js'], scopeComplete: true }], cfg, 2);
  assert.ok(fast);
  assert.equal(fast.workerCount, 1);
  assert.deepEqual(fast.tasks[0].scope, ['src/app.js']);
  assert.equal(fast.tasks[0].fastFix, true);
  // Missing scopeComplete, plain string findings, >2, or protected paths fall back to null (full PLAN)
  assert.equal(buildFastFixPlan([{ message: 'Fix typo', scope: ['src/app.js'] }], cfg, 2), null);
  assert.equal(buildFastFixPlan(['Fix typo'], cfg, 2), null);
  assert.equal(buildFastFixPlan([
    { message: '1', scope: ['a.js'], scopeComplete: true },
    { message: '2', scope: ['b.js'], scopeComplete: true },
    { message: '3', scope: ['c.js'], scopeComplete: true },
  ], cfg, 2), null);
  assert.equal(buildFastFixPlan([{ message: 'bad', scope: ['.phaseherd/config.json'], scopeComplete: true }], cfg, 2), null);

  // 3. Headless OpenCode mode & variant support
  const oc = getProvider('opencode');
  const tuiEffort = oc.resolveReasoningEffort('high', { id: 'opencode/deepseek-v4.1-flash-free', variants: ['low', 'high'] }, { mode: 'tui' });
  assert.equal(tuiEffort.applied, false);
  assert.equal(tuiEffort.value, 'provider-default');

  const hlEffort = oc.resolveReasoningEffort('high', { id: 'opencode/deepseek-v4.1-flash-free', variants: ['low', 'high'] }, { mode: 'headless' });
  assert.equal(hlEffort.applied, true);
  assert.equal(hlEffort.value, 'high');

  const hlCmd = oc.buildHeadlessCommand({
    model: 'opencode/deepseek-v4.1-flash-free',
    variant: 'high',
    modelInfo: { id: 'opencode/deepseek-v4.1-flash-free', variants: ['low', 'high'] },
    prompt: 'Implement task',
    title: 't1',
  });
  assert.ok(hlCmd.args.includes('run'));
  assert.ok(hlCmd.args.includes('--variant') && hlCmd.args.includes('high'));
  assert.ok(!hlCmd.args.includes('--auto'));

  // Config validates workerProfiles[].mode
  cfg.workerProfiles[0].mode = 'headless';
  assert.equal(validateConfig(cfg).valid, true);
  cfg.workerProfiles[0].mode = 'bogus';
  assert.throws(() => validateConfig(cfg), /Invalid mode/);

  // 4. Suggested verification command detection
  const nodeRepo = path.join(temp, 'node-repo');
  fs.mkdirSync(nodeRepo);
  fs.writeFileSync(path.join(nodeRepo, 'package.json'), JSON.stringify({ scripts: { build: 'tsc', test: 'node --test' } }));
  const nodeSuggestions = detectSuggestedChecks(nodeRepo);
  assert.equal(nodeSuggestions.length, 2);
  assert.ok(nodeSuggestions.some((s) => s.label === 'npm run build'));
  assert.ok(nodeSuggestions.some((s) => s.label === 'npm test'));

  const goRepo = path.join(temp, 'go-repo');
  fs.mkdirSync(goRepo);
  fs.writeFileSync(path.join(goRepo, 'go.mod'), 'module example.com/test\n');
  assert.equal(detectSuggestedChecks(goRepo)[0].label, 'go test ./...');

  const pyRepo = path.join(temp, 'py-repo');
  fs.mkdirSync(pyRepo);
  fs.writeFileSync(path.join(pyRepo, 'pyproject.toml'), '[project]\nname="x"\n');
  assert.equal(detectSuggestedChecks(pyRepo)[0].label, 'pytest');

  // 5. Incremental code memory indexing
  const memRepo = path.join(temp, 'mem-repo');
  fs.mkdirSync(memRepo);
  git(memRepo, 'init');
  git(memRepo, 'config', 'user.name', 'Test');
  git(memRepo, 'config', 'user.email', 'test@local.invalid');
  fs.writeFileSync(path.join(memRepo, 'a.js'), 'export function alpha() {}\n');
  fs.writeFileSync(path.join(memRepo, 'b.js'), 'export function beta() {}\n');
  git(memRepo, 'add', '.');
  git(memRepo, 'commit', '-m', 'base');
  const outIdx = path.join(temp, 'mem-index.json');
  const baseIdx = indexCodebase(memRepo, {});
  fs.writeFileSync(outIdx, JSON.stringify(baseIdx));
  assert.equal(baseIdx.symbols.length, 2);

  // Modify a.js, delete b.js, add c.js
  fs.writeFileSync(path.join(memRepo, 'a.js'), 'export function alphaRenamed() {}\n');
  fs.unlinkSync(path.join(memRepo, 'b.js'));
  fs.writeFileSync(path.join(memRepo, 'c.js'), 'export function gamma() {}\n');
  git(memRepo, 'add', '-A');
  git(memRepo, 'commit', '-m', 'update');
  const incIdx = refreshMemoryIncremental(memRepo, {}, outIdx, baseIdx);
  assert.equal(incIdx.incremental, true);
  const names = incIdx.symbols.map((s) => s.name).sort();
  assert.deepEqual(names, ['alphaRenamed', 'gamma']);

  // 6. Session resume commands across all 4 adapters
  assert.ok(getProvider('codex').buildResumeCommand({ sessionId: 'sess-1', effort: 'high' }).command.includes('resume sess-1'));
  assert.ok(getProvider('antigravity').buildResumeCommand({ sessionId: 'conv-2', effort: 'medium' }).command.includes('--conversation conv-2'));
  assert.ok(getProvider('claude').buildResumeCommand({ sessionId: 'cl-3', effort: 'low' }).command.includes('--resume cl-3'));
  assert.ok(getProvider('opencode').buildResumeCommand({ sessionId: 'oc-4' }).command.includes('--session oc-4'));
  assert.equal(getProvider('codex').buildResumeCommand({ sessionId: null }), null);

  // 7. escalate-task control command accepted by Store
  const db = new Store(path.join(temp, 'esc-db'), true);
  const cmdId = db.enqueue('escalate-task', 'p-one-r1-task-a');
  assert.equal(db.pending()[0].id, cmdId);
  assert.equal(db.pending()[0].action, 'escalate-task');
  db.close();

  // 8. Visual role summary table renders all roles and worker modes
  const tbl = formatRoleTable(createDefaultConfig({ preset: 'recommended' }));
  assert.ok(tbl.includes('lead') && tbl.includes('reviewer') && tbl.includes('worker:standard') && tbl.includes('headless') === false);
  const hlCfg = createDefaultConfig({ preset: 'recommended' });
  hlCfg.workerProfiles[0].mode = 'headless';
  hlCfg.workerProfiles[0].variant = 'high';
  assert.ok(formatRoleTable(hlCfg).includes('headless') && formatRoleTable(hlCfg).includes('high'));

  console.log('PASS improvements: per-account locks, Fast Fix, headless OpenCode --variant, check detection, incremental code memory, session resume, escalate-task');
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}
