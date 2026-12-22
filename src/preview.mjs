import { git, gitSoft, head, must, safeToken } from './core.mjs';

export function resolvePreviewBranch(cfg) {
  const name = cfg?.previewBranch || 'pre-main';
  safeToken(name, 'previewBranch');
  must(!['main', 'master'].includes(name.toLowerCase()), "previewBranch must not be 'main' or 'master'");
  return name;
}

function refSha(repoDir, ref) {
  const r = gitSoft(repoDir, 'rev-parse', '--verify', ref);
  return r.ok && r.stdout ? r.stdout.trim() : null;
}

function isAncestor(repoDir, anc, desc) {
  return gitSoft(repoDir, 'merge-base', '--is-ancestor', anc, desc).ok;
}

/**
 * Safely fast-forward the consolidated preview branch (default: `pre-main`) to the exact
 * approved phase SHA without ever modifying `main`, force-updating divergent history, or
 * touching dirty user working trees.
 */
export function syncPreviewBranch(s, cfg, save) {
  const branch = resolvePreviewBranch(cfg);
  const targetSha = s.candidate;
  const ref = `refs/heads/${branch}`;
  const existing = refSha(s.project, ref);

  if (!existing) {
    git(s.project, 'branch', branch, targetSha);
    s.previewBranch = branch;
    s.previewSha = targetSha;
    save('preview-branch-created', { branch, sha: targetSha, approvedPhases: (s.phases || []).length });
    return { created: true, updated: true, branch, sha: targetSha, previousSha: null };
  }

  if (existing === targetSha) {
    s.previewBranch = branch;
    s.previewSha = targetSha;
    return { created: false, updated: false, branch, sha: targetSha, previousSha: existing };
  }

  if (!isAncestor(s.project, existing, targetSha)) {
    const warn = `Preview branch '${branch}' (${existing.slice(0, 8)}) has commits not in approved SHA (${targetSha.slice(0, 8)}); refusing non-fast-forward update.`;
    save('preview-branch-diverged', { branch, existing, targetSha, warn });
    return { created: false, updated: false, diverged: true, branch, sha: existing, targetSha, error: warn };
  }

  const currentBranch = git(s.project, 'branch', '--show-current');
  if (currentBranch === branch) {
    const status = git(s.project, 'status', '--porcelain=v1', '--untracked-files=all', '--', '.', ':(exclude).phaseherd', ':(exclude)Herdr-Team', ':(exclude)Herdr-Team-V3');
    if (status) {
      const warn = `Preview branch '${branch}' is checked out with uncommitted changes; commit/stash before advancing.`;
      save('preview-branch-dirty', { branch, existing, targetSha, warn });
      return { created: false, updated: false, dirty: true, branch, sha: existing, targetSha, error: warn };
    }
    git(s.project, 'merge', '--ff-only', targetSha);
  } else {
    // Atomic compare-and-swap ref update (never force-overwrites concurrent commits).
    git(s.project, 'update-ref', ref, targetSha, existing);
  }

  s.previewBranch = branch;
  s.previewSha = targetSha;
  save('preview-branch-updated', { branch, previousSha: existing, sha: targetSha, approvedPhases: (s.phases || []).length });
  return { created: false, updated: true, branch, sha: targetSha, previousSha: existing };
}

/**
 * Inspect preview branch status relative to the user's primary branch (`main` / `master`).
 */
export function getPreviewBranchInfo(s, cfg) {
  const branch = cfg?.previewBranch || s?.previewBranch || 'pre-main';
  if (!s?.project) return { branch, sha: s?.previewSha || null, exists: false, aheadOfMain: 0, mainBranch: 'main', mainSha: null };
  const mainRef = refSha(s.project, 'refs/heads/main') ? 'main' : (refSha(s.project, 'refs/heads/master') ? 'master' : 'main');
  const mainSha = refSha(s.project, `refs/heads/${mainRef}`);
  const previewSha = refSha(s.project, `refs/heads/${branch}`) || s.previewSha || null;
  let aheadOfMain = 0;
  if (mainSha && previewSha) {
    const cnt = gitSoft(s.project, 'rev-list', '--count', `${mainSha}..${previewSha}`);
    if (cnt.ok) aheadOfMain = Number(cnt.stdout) || 0;
  }
  return {
    branch,
    sha: previewSha,
    exists: Boolean(refSha(s.project, `refs/heads/${branch}`)),
    mainBranch: mainRef,
    mainSha,
    aheadOfMain,
    promoted: s.promotedToMain || null,
    canPromote: Boolean(s.stage === 'COMPLETE' && s.final?.verdict === 'APPROVED' && previewSha && previewSha !== mainSha),
  };
}

/**
 * Explicitly promote a FULLY APPROVED completed run from `pre-main` into `main` (owner-triggered only).
 */
export function promotePreviewToMain(s, cfg, save) {
  must(
    s.stage === 'COMPLETE' && s.final?.verdict === 'APPROVED',
    'Only a COMPLETE run with verdict APPROVED can be promoted to main.'
  );
  const info = getPreviewBranchInfo(s, cfg);
  const sourceBranch = info.exists ? info.branch : s.candidateBranch;
  const sourceSha = info.exists ? info.sha : s.candidate;
  must(sourceSha && sourceSha === s.final.candidate, 'Preview branch SHA does not match final APPROVED candidate SHA.');

  const currentBranch = git(s.project, 'branch', '--show-current');
  must(
    currentBranch === info.mainBranch,
    `Checkout '${info.mainBranch}' in ${s.project} before promoting (currently on '${currentBranch || 'detached HEAD'}').`
  );
  const dirty = git(s.project, 'status', '--porcelain=v1', '--untracked-files=all', '--', '.', ':(exclude).phaseherd', ':(exclude)Herdr-Team', ':(exclude)Herdr-Team-V3');
  must(!dirty, 'Main repository has uncommitted changes; commit or stash before promoting to main.');

  const beforeSha = head(s.project);
  git(
    s.project,
    'merge', '--no-ff',
    '-m', `Promote PhaseHerd run ${s.runId} (${info.branch}) to ${info.mainBranch}`,
    sourceSha
  );
  const mergedSha = head(s.project);
  s.promotedToMain = {
    at: new Date().toISOString(),
    fromBranch: sourceBranch,
    fromSha: sourceSha,
    toBranch: info.mainBranch,
    beforeSha,
    sha: mergedSha,
  };
  save('promoted-to-main', s.promotedToMain);
  return s.promotedToMain;
}
