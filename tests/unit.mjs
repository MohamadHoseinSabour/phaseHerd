import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseAgyUsage, parseAgyModels } from '../src/providers/antigravity.mjs';
import { parseCodexRateLimits } from '../src/providers/codex.mjs';
import { parseClaudeAuth } from '../src/providers/claude.mjs';
import { parseOpenCodeModelsVerbose, parseOpenCodeModelsPlain, isExplicitFreeModelId } from '../src/providers/opencode.mjs';
import { allowed, evaluateQuotaGate } from '../src/quota.mjs';
import { roadmap, phasePlan, reviewSlices } from '../src/plan.mjs';
import { Store } from '../src/store.mjs';
import { indexCodebase, newDuplicates } from '../src/memory.mjs';
import { git } from '../src/core.mjs';
import { parseContext } from '../src/context.mjs';
import { assertNoSecrets, migrateV3TeamJson, createDefaultConfig, validateConfig } from '../src/config.mjs';

// Context-window parser (distinct from quota)
assert.deepEqual(
  parseContext('esc interrupt 145.0K (73%) ctrl+p commands • OpenCode'),
  { type: 'context_window', tokensLabel: '145.0K', percent: 73 }
);
assert.equal(parseContext('98% quota'), null);

// DAG, scope, overlap, review slices
const planCfg = { maxPhases: 10, maxTasksPerPhase: 8, maxWorkers: 3, workerProfiles: [{ id: 'standard' }] };
const task = (id, scope, dependsOn = []) => ({ id, objective: `Implement ${id}`, scope: [scope], dependsOn, profile: 'standard' });
assert.throws(() => phasePlan({ workerCount: 2, tasks: [task('a', 'src'), task('b', 'src/a.js')] }, planCfg), /Overlapping/);
assert.throws(() => phasePlan({ workerCount: 2, tasks: [task('a', 'a', ['b']), task('b', 'b', ['a'])] }, planCfg), /Cyclic/);
assert.throws(() => phasePlan({ workerCount: 2, tasks: [task('a', 'a', ['missing'])] }, planCfg), /Unknown dependency/);
assert.throws(() => phasePlan({ workerCount: 1, tasks: [task('a', '../secret')] }, planCfg));
assert.throws(() => phasePlan({ workerCount: 1, tasks: [task('a', '.phaseherd/config.json')] }, planCfg));
assert.equal(phasePlan({ workerCount: 3, tasks: [task('a', 'src'), task('b', 'src/a.js', ['a'])] }, planCfg).workerCount, 2);
assert.equal(reviewSlices('20\t10\ta.js\n10\t2\tb.js', 1, 100).length, 2);
assert.throws(() => roadmap([{ id: 'x', title: 'x', objective: 'x', acceptance: [] }], planCfg));

// Quota parsers & boundaries
assert.equal(
  parseAgyUsage({ status: 'SUCCESS', command: { name: 'usage', data: { groups: [{ buckets: [{ remaining_fraction: 0.25 }] }] } } })[0].remaining,
  25
);
assert.deepEqual(parseAgyModels('Fetching available models...\ngemini-test\tGemini Test\n').map((m) => m.id), ['gemini-test']);
assert.deepEqual(
  parseCodexRateLimits({ rateLimits: { primary: { usedPercent: 95 }, secondary: { usedPercent: 10 } } }).map((x) => x.remaining),
  [5, 90]
);
assert.throws(() => parseCodexRateLimits({ rateLimits: { primary: { usedPercent: null } } }));
assert.equal(allowed([{ supported: true, telemetryType: 'account_quota', remaining: 5 }], 5, 'strict'), false);
assert.equal(allowed([{ supported: true, telemetryType: 'account_quota', remaining: null }], 5, 'strict'), false);
assert.equal(allowed([{ supported: true, telemetryType: 'account_quota', remaining: 8 }], 8, 'strict'), false);
assert.equal(allowed([{ supported: true, telemetryType: 'account_quota', remaining: 8.1 }], 8, 'strict'), true);
assert.equal(
  evaluateQuotaGate([{ name: 'Claude', provider: 'claude', supported: false, telemetryType: 'unknown', remaining: null }], 8, 'strict').allowed,
  false
);
assert.equal(
  evaluateQuotaGate([{ name: 'Claude', provider: 'claude', supported: false, telemetryType: 'unknown', remaining: null }], 8, 'conservative').allowed,
  true
);
assert.equal(parseClaudeAuth({ loggedIn: false, authMethod: 'none' }).authenticated, false);
assert.equal(parseClaudeAuth({ loggedIn: true, authMethod: 'oauth' }).authenticated, true);

// OpenCode free model & variant parsing
const verboseSample = [
  'opencode/deepseek-v4.1-flash-free',
  JSON.stringify({ name: 'DeepSeek Free', status: 'active', cost: { input: 0, output: 0 }, variants: { low: {}, high: {} } }),
  'opencode/some-paid-model',
  JSON.stringify({ name: 'Paid', status: 'active', cost: { input: 1, output: 2 }, variants: {} }),
].join('\n');
const parsedVerbose = parseOpenCodeModelsVerbose(verboseSample);
assert.equal(parsedVerbose.length, 2);
assert.equal(parsedVerbose[0].free, true);
assert.deepEqual(parsedVerbose[0].variants, ['low', 'high']);
assert.equal(parsedVerbose[1].free, false);
assert.equal(isExplicitFreeModelId('opencode/some-paid-model'), false);
assert.equal(isExplicitFreeModelId('opencode/deepseek-v4.1-flash-free'), true);
assert.equal(parseOpenCodeModelsPlain('opencode/big-pickle\nopencode/other-paid')[0].free, true);
assert.equal(parseOpenCodeModelsPlain('opencode/big-pickle\nopencode/other-paid')[1].free, false);

// Secret rejection & V3 migration
const fakeKey = 'sk-' + 'a1b2c3d4'.repeat(4);
assert.throws(() => assertNoSecrets({ apiKey: fakeKey }));
assert.throws(() => assertNoSecrets({ note: fakeKey }));
const migrated = migrateV3TeamJson({
  leadCodexHome: '~/.codex-accounts/gpt-01',
  reviewerCodexHome: '~/.codex-accounts/gpt-02',
  workerProfiles: [{ id: 'standard', model: 'opencode/deepseek-v4.1-flash-free', variant: null }],
  maxWorkers: 4,
});
assert.equal(validateConfig(migrated.config).valid, true);
assert.equal(migrated.config.maxWorkers, 4);

// Reject paid OpenCode model in config
const badCfg = createDefaultConfig({ preset: 'codex-opencode' });
badCfg.workerProfiles[0].model = 'opencode/paid-only-model';
assert.throws(() => validateConfig(badCfg), /not an explicitly free/);

// SQLite WAL, events, commands, backups, code memory duplicates
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'phaseherd-unit-'));
try {
  const db = new Store(path.join(temp, 'state'), true);
  const s = { seq: 0, stage: 'PLAN' };
  db.save(s, 'created');
  s.stage = 'WORK';
  db.save(s, 'stage');
  db.touch();
  assert.equal(db.load().stage, 'WORK');
  assert.equal(db.events().length, 2);
  assert.ok(db.heartbeat());
  const cid = db.enqueue('retry', 'job-1');
  assert.equal(db.pending()[0].id, cid);
  db.complete(cid, 'ok');
  assert.equal(db.pending().length, 0);
  assert.ok(fs.existsSync(db.backup('p1')));
  db.close();

  const repo = path.join(temp, 'repo');
  fs.mkdirSync(repo);
  git(repo, 'init');
  git(repo, 'config', 'user.name', 'Test');
  git(repo, 'config', 'user.email', 'test@local.invalid');
  fs.writeFileSync(path.join(repo, 'a.py'), 'def reusable():\n    pass\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'base');
  const before = indexCodebase(repo, {});
  fs.writeFileSync(path.join(repo, 'b.py'), 'def reusable():\n    return 1\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'duplicate');
  const after = indexCodebase(repo, {});
  assert.equal(newDuplicates(before, after).length, 1);
  assert.equal(after.semanticGuarantee, false);
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}

console.log('PASS unit: quota, DAG, scopes, review slices, parsers, secrets, V3 migration, SQLite WAL/backup, code memory');
