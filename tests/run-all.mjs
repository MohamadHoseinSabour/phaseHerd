import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const testsDir = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(testsDir, '..');

const suites = [
  'unit.mjs',
  'providers.mjs',
  'improvements.mjs',
  'doctor.mjs',
  'dashboard.mjs',
  'guard.mjs',
  'engine.mjs',
  'lifecycle.mjs',
];

let passed = 0;
for (const file of suites) {
  const full = path.join(testsDir, file);
  const res = spawnSync(process.execPath, [full], { cwd: rootDir, stdio: 'inherit' });
  if (res.status !== 0) {
    console.error(`\nFAIL: ${file} (exit ${res.status ?? res.signal})`);
    process.exit(res.status || 1);
  }
  passed++;
}

console.log(`\nALL ${passed}/${suites.length} mock/provider-independent test suites PASSED.`);
