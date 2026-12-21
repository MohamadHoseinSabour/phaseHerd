import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { atomicWrite, git } from '../src/core.mjs';
import { initProject, planUpgrade, runUninstall } from '../src/lifecycle.mjs';
import { runConfigure } from '../src/configure.mjs';
import { currentPointerPath, Store } from '../src/store.mjs';
import { projectConfigPath } from '../src/config.mjs';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'phaseherd-lifecycle-'));
const prevHome = process.env.PHASEHERD_HOME;
try {
  process.env.PHASEHERD_HOME = path.join(temp, 'global-state');
  const project = path.join(temp, 'my-app');
  fs.mkdirSync(project, { recursive: true });
  git(project, 'init');
  git(project, 'config', 'user.name', 'Test');
  git(project, 'config', 'user.email', 'test@local.invalid');
  fs.writeFileSync(path.join(project, 'app.js'), 'console.log("hello");\n');
  git(project, 'add', '.');
  git(project, 'commit', '-m', 'base');

  // 1. init non-interactively with preset
  await initProject({ projectDir: project, preset: 'claude-opencode', nonInteractive: true });
  assert.ok(fs.existsSync(projectConfigPath(project)));

  // 2. Export sanitized config (must not contain credentials or confirmation flags)
  const expPath = path.join(temp, 'exported.json');
  const exported = await runConfigure({ projectDir: project, exportPath: expPath });
  assert.equal(exported.quota.agyCreditsDisabledConfirmed, false);
  assert.equal(exported.preset, 'claude-opencode');

  // 3. Re-import config cleanly
  await runConfigure({ projectDir: project, importPath: expPath });
  assert.ok(fs.existsSync(projectConfigPath(project)));

  // 4. Create an active (incomplete) run and verify upgrade preserves config/state/worktrees
  const pointer = currentPointerPath(project);
  const runDir = path.join(path.dirname(pointer), 'runs', 'ph-test');
  const db = new Store(runDir, true);
  db.save({ version: 4, runId: 'ph-test', stage: 'WORK', phases: [], jobs: {}, seq: 0 }, 'init');
  db.close();
  atomicWrite(pointer, { project, stateDir: runDir, runId: 'ph-test', version: 4 });

  const upg = planUpgrade({ projectDir: project });
  assert.equal(upg.preserves.projectConfig, projectConfigPath(project));
  assert.ok(upg.preserves.stateDirectory);
  assert.ok(upg.preserves.worktrees);

  // 5. Uninstall refuses to remove active run state without --yes
  await assert.rejects(
    () => runUninstall({ projectDir: project, removeState: true, yes: false }),
    /Active\/incomplete run/
  );
  // Source code is intact
  assert.ok(fs.existsSync(path.join(project, 'app.js')));

  // 6. Uninstall with --yes removes ONLY PhaseHerd metadata, NEVER source code
  await runUninstall({ projectDir: project, removeConfig: true, removeState: true, yes: true });
  assert.equal(fs.existsSync(projectConfigPath(project)), false);
  assert.equal(fs.existsSync(runDir), false);
  assert.ok(fs.existsSync(path.join(project, 'app.js')));

  console.log('PASS lifecycle: init, sanitized export/import, upgrade preservation plan, safe uninstall protects source & active runs');
} finally {
  if (prevHome === undefined) delete process.env.PHASEHERD_HOME;
  else process.env.PHASEHERD_HOME = prevHome;
  fs.rmSync(temp, { recursive: true, force: true });
}
