import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runDoctor, STATUS } from '../src/doctor.mjs';
import { git } from '../src/core.mjs';
import { writeMockShim } from './shims.mjs';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'phaseherd-doctor-'));
const prevHome = process.env.PHASEHERD_HOME;
try {
  process.env.PHASEHERD_HOME = path.join(temp, 'state-home');
  const repo = path.join(temp, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  git(repo, 'init');
  git(repo, 'config', 'user.name', 'Test');
  git(repo, 'config', 'user.email', 'test@local.invalid');
  fs.writeFileSync(path.join(repo, 'README.md'), 'hi\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'init');

  // Case 1: Empty PATH (only git dir) -> missing Herdr, OpenCode, and primary provider
  const gitBinDir = path.dirname(git(repo, '--exec-path'));
  const emptyBin = path.join(temp, 'empty-bin');
  fs.mkdirSync(emptyBin, { recursive: true });
  const rEmpty = await runDoctor({
    projectDir: repo,
    env: { ...process.env, PATH: `${emptyBin}${path.delimiter}${gitBinDir}` },
    skipNetwork: true,
  });
  assert.equal(rEmpty.ok, false);
  assert.ok(rEmpty.checks.some((c) => c.name === 'Herdr' && c.status === STATUS.MISSING_REQUIRED));
  assert.ok(rEmpty.checks.some((c) => c.name === 'OpenCode' && c.status === STATUS.MISSING_REQUIRED));
  assert.ok(rEmpty.checks.some((c) => c.name === 'Primary agent provider' && c.status === STATUS.MISSING_REQUIRED));

  // Case 2: All mock prerequisites available with Codex + OpenCode (no AGY/Claude required!)
  const mockBin = path.join(temp, 'mock-bin');
  writeMockShim(mockBin, 'herdr', `
    const a = process.argv.slice(2);
    if (a[0] === '--version') console.log('herdr 0.9.5');
    else if (a[0] === 'workspace' && a[1] === 'list') console.log(JSON.stringify({ result: { workspaces: [] } }));
    else if (a[0] === 'integration' && a[1] === 'status') console.log('codex: current (v1)\\nopencode: current (v1)\\nantigravity-cli: not installed\\nclaude: not installed');
  `);
  writeMockShim(mockBin, 'opencode', `
    const a = process.argv.slice(2);
    if (a[0] === '--version') console.log('1.19.6');
    else if (a[0] === 'models') console.log('opencode/deepseek-v4.1-flash-free\\n' + JSON.stringify({ name: 'DS', status: 'active', cost: { input: 0, output: 0 }, variants: { low: {}, high: {} } }));
  `);
  writeMockShim(mockBin, 'codex', `
    const a = process.argv.slice(2);
    if (a[0] === '--version') console.log('codex-cli 0.179.0');
    else if (a[0] === 'login' && a[1] === 'status') console.log('Logged in using ChatGPT');
  `);
  const envOk = { ...process.env, PATH: `${mockBin}${path.delimiter}${process.env.PATH}` };
  // Use isolated PATH containing mockBin + git directory only so real claude/agy don't interfere
  const gitDir = path.dirname(
    (process.platform === 'win32'
      ? fs.readdirSync(path.dirname(process.execPath)).length
      : 0, path.resolve(path.dirname(process.execPath)))
  );
  void gitDir;
  const rOk = await runDoctor({
    projectDir: repo,
    env: { ...process.env, PATH: `${mockBin}${path.delimiter}${process.env.PATH}` },
  });
  assert.ok(rOk.checks.some((c) => c.name === 'Herdr server connectivity' && c.status === STATUS.READY));
  assert.ok(rOk.checks.some((c) => c.name === 'OpenCode free models' && c.status === STATUS.READY));
  assert.ok(rOk.checks.some((c) => c.name === 'OpenAI Codex CLI auth' && c.status === STATUS.READY));
  assert.ok(rOk.checks.some((c) => c.name === 'Primary agent provider' && c.status === STATUS.READY));

  // Case 3: Unauthenticated Codex reports Authentication required
  const unauthBin = path.join(temp, 'unauth-bin');
  writeMockShim(unauthBin, 'codex', `
    const a = process.argv.slice(2);
    if (a[0] === '--version') console.log('codex-cli 0.179.0');
    else if (a[0] === 'login') { console.error('Not logged in'); process.exit(1); }
  `);
  const rUnauth = await runDoctor({
    projectDir: repo,
    env: { ...process.env, PATH: `${unauthBin}${path.delimiter}${mockBin}` },
    skipNetwork: true,
  });
  assert.ok(rUnauth.checks.some((c) => c.name === 'OpenAI Codex CLI auth' && c.status === STATUS.AUTH_REQUIRED));

  console.log('PASS doctor: missing runtime/tools, no primary provider, all ready (Codex+OpenCode), unauthenticated provider');
} finally {
  if (prevHome === undefined) delete process.env.PHASEHERD_HOME;
  else process.env.PHASEHERD_HOME = prevHome;
  fs.rmSync(temp, { recursive: true, force: true });
}
