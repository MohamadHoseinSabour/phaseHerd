import fs from 'node:fs';
import { atomicWrite, git, head, must, normalizeReportArrays, readJson } from './core.mjs';
import { scoped, str } from './plan.mjs';

/**
 * Deterministic UTF-8 atomic report writer for agents.
 * Eliminates PowerShell 5.1 ConvertTo-Json array-wrapping bugs ({ value, Count }),
 * UTF-8 BOM glitches, and missing jobId/attempt/inputSha/tests validation mistakes.
 */
export function writeReportHelper({ specPath, inputPath = null, rawJson = null }) {
  must(specPath && fs.existsSync(specPath), `Job spec file not found: ${specPath}`);
  const spec = readJson(specPath);
  must(spec.reportPath, 'Job spec missing reportPath');

  let payload;
  if (rawJson != null) {
    payload = JSON.parse(String(rawJson).replace(/^\uFEFF/, ''));
  } else if (inputPath) {
    payload = readJson(inputPath, { normalizeArrays: true });
  } else {
    throw Error('Provide either --input <file> or JSON via stdin');
  }
  payload = normalizeReportArrays(payload);
  must(payload && typeof payload === 'object' && !Array.isArray(payload), 'Report payload must be a JSON object');

  // Stamp exact authoritative identity fields from the controller job spec.
  payload.jobId = spec.id;
  payload.attempt = spec.attempt;
  payload.inputSha = spec.inputSha;

  const allowedStatuses = ['DONE', 'BLOCKED', 'APPROVED', 'CHANGES_REQUIRED'];
  must(allowedStatuses.includes(payload.status), `Invalid report status '${payload.status}'. Expected one of: ${allowedStatuses.join(', ')}`);
  must(str(payload.summary), 'Report summary must be a non-empty string');

  if (spec.kind === 'review' || spec.kind === 'review-slice') {
    must(['APPROVED', 'CHANGES_REQUIRED', 'BLOCKED'].includes(payload.status), `Review status must be APPROVED, CHANGES_REQUIRED, or BLOCKED (got '${payload.status}')`);
    must(Array.isArray(payload.findings), 'Review findings must be an array');
    must(Array.isArray(payload.tests) && payload.tests.every((t) => str(t?.command) && Number.isInteger(t?.exitCode)), 'Review tests must be an array of { command, exitCode } objects');
    if (payload.status === 'APPROVED') {
      must(payload.findings.length === 0, 'APPROVED review must have empty findings array');
      must(payload.tests.length > 0 && payload.tests.every((t) => t.exitCode === 0), 'APPROVED review requires nonempty passing tests (exitCode: 0)');
    }
    if (payload.status === 'CHANGES_REQUIRED') {
      must(payload.findings.length > 0, 'CHANGES_REQUIRED review requires at least one actionable finding');
    }
  } else if (spec.kind === 'worker' || spec.kind === 'merge-repair') {
    if (payload.status === 'DONE') {
      must(str(payload.commit), 'DONE worker report requires full commit SHA');
      must(Array.isArray(payload.tests) && payload.tests.every((t) => str(t?.command) && Number.isInteger(t?.exitCode)), 'Worker tests must be an array of { command, exitCode } objects');
      must(!payload.tests.some((t) => t.exitCode !== 0), 'DONE worker report cannot include failing tests (exitCode != 0)');
    }
  } else if (spec.kind === 'supervise' || spec.kind === 'advice') {
    const allowedDecisions = spec.kind === 'advice'
      ? ['RETRY', 'WAIT', 'ESCALATE', 'MANUAL', 'REPLAN']
      : ['RETRY', 'WAIT', 'ESCALATE', 'MANUAL'];
    must(allowedDecisions.includes(payload.decision), `Invalid decision '${payload.decision}'. Expected: ${allowedDecisions.join(', ')}`);
    must(str(payload.reason), 'Supervisor/advice report requires non-empty reason');
    must(typeof payload.advice === 'string', 'Supervisor/advice report requires advice string');
  }

  atomicWrite(spec.reportPath, payload);
  return { reportPath: spec.reportPath, status: payload.status, jobId: payload.jobId, attempt: payload.attempt };
}

/**
 * Deterministic Git commit helper for workers & merge-repair agents.
 * Enforces exact author/committer identity, ALL required job trailers, and declared scope
 * BEFORE committing — preventing "Unexpected Git author" and missing-trailer rejections.
 */
export function commitWithProvenanceHelper({ specPath, message }) {
  must(specPath && fs.existsSync(specPath), `Job spec file not found: ${specPath}`);
  must(str(message), 'Commit message is required');
  const spec = readJson(specPath);
  must(spec.worktree && fs.existsSync(spec.worktree), `Worktree missing: ${spec.worktree}`);
  must(spec.agent, 'Job spec missing agent name');
  must(spec.trailers && typeof spec.trailers === 'object', 'Job spec missing required trailers');

  const cwd = spec.worktree;
  const staged = git(cwd, 'diff', '--cached', '--no-renames', '--name-only', '-z').split('\0').filter(Boolean);
  must(staged.length > 0, 'No staged changes to commit. Run git add <scoped-files> first.');

  if (Array.isArray(spec.scope) && spec.scope.length > 0) {
    const outOfScope = staged.filter((f) => !scoped(f, spec.scope));
    must(outOfScope.length === 0, `Staged files exceed declared task scope: ${outOfScope.join(', ')}`);
  }

  const protectedHit = staged.filter((f) => /^(\.phaseherd|herdr-team(-v3)?)\//i.test(f));
  must(protectedHit.length === 0, `Refusing to commit protected paths: ${protectedHit.join(', ')}`);

  const trailerBlock = Object.entries(spec.trailers)
    .map(([k, v]) => `${k}: ${v}`)
    .join('\n');

  const authorEmail = `${spec.agent}@local.invalid`;
  git(
    cwd,
    '-c', `user.name=${spec.agent}`,
    '-c', `user.email=${authorEmail}`,
    'commit',
    '-m', message.trim(),
    '-m', trailerBlock
  );
  const commitSha = head(cwd);
  return { commit: commitSha, author: spec.agent, files: staged, trailers: spec.trailers };
}
