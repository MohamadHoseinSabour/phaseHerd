import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const testsDir = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(testsDir, '..');

const suites = [
  { file: 'unit.mjs', args: [], env: {} },
  { file: 'providers.mjs', args: [], env: {} },
  { file: 'improvements.mjs', args: [], env: {} },
  { file: 'recovery.mjs', args: [], env: {} },
  { file: 'recovery-engine.mjs', args: ['--experimental-test-module-mocks', '--test'], env: { PHASEHERD_TEST_AUTO: '0' } },
  { file: 'recovery-engine.mjs', args: ['--experimental-test-module-mocks', '--test'], env: { PHASEHERD_TEST_AUTO: '1' } },
  { file: 'reopen.mjs', args: [], env: {} },
  { file: 'reopen-engine.mjs', args: ['--experimental-test-module-mocks', '--test'], env: {} },
  { file: 'v110-lifecycle.mjs', args: [], env: {} },
  { file: 'v110-engine.mjs', args: ['--experimental-test-module-mocks', '--test'], env: {} },
  { file: 'v120.mjs', args: [], env: {} },
  { file: 'v130-stress.mjs', args: [], env: {} },
  { file: 'v140.mjs', args: ['--experimental-test-module-mocks', '--test'], env: {} },
  { file: 'doctor.mjs', args: [], env: {} },
  { file: 'dashboard.mjs', args: [], env: {} },
  { file: 'guard.mjs', args: [], env: {} },
  { file: 'engine.mjs', args: [], env: {} },
  { file: 'lifecycle.mjs', args: [], env: {} },
];

let passed = 0;
for (const entry of suites) {
  const full = path.join(testsDir, entry.file);
  const res = spawnSync(process.execPath, [...entry.args, full], {
    cwd: rootDir,
    stdio: 'inherit',
    env: { ...process.env, ...entry.env },
  });
  if (res.status !== 0) {
    console.error(`\nFAIL: ${entry.file} (exit ${res.status ?? res.signal})`);
    process.exit(res.status || 1);
  }
  passed++;
}

console.log(`\nALL ${passed}/${suites.length} mock/provider-independent test suites PASSED.`);
