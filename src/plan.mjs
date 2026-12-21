export const idOK = (s) => typeof s === 'string' && /^[a-zA-Z0-9_-]{1,35}$/.test(s);
export const str = (s) => typeof s === 'string' && s.trim().length > 0;
export const shaOK = (s) => typeof s === 'string' && /^[a-f0-9]{40,64}$/.test(s);

const check = (cond, msg) => { if (!cond) throw Error(msg); };
const norm = (s) => (process.platform === 'win32' ? s.toLowerCase() : s);

export const scoped = (f, scope) =>
  scope.some((x) => x === '.' || norm(f) === norm(x) || norm(f).startsWith(norm(x) + '/'));

export const overlap = (a, b) =>
  a.some((x) => b.some((y) => scoped(x, [y]) || scoped(y, [x])));

const unique = (xs) => new Set(xs.map((x) => x.toLowerCase())).size === xs.length;

const RESERVED_PREFIXES = ['.git', '.phaseherd', 'herdr-team', 'herdr-team-v3'];

export function roadmap(phases, cfg) {
  check(Array.isArray(phases) && phases.length > 0 && phases.length <= cfg.maxPhases, 'Invalid phase count');
  check(
    phases.every((p) => idOK(p.id) && str(p.title) && str(p.objective) && Array.isArray(p.acceptance) && p.acceptance.length > 0 && p.acceptance.every(str)),
    'Invalid phase schema'
  );
  check(unique(phases.map((p) => p.id)), 'Duplicate phase IDs');
  return phases;
}

export function phasePlan(r, cfg) {
  check(Number.isInteger(r.workerCount) && r.workerCount >= 1 && r.workerCount <= cfg.maxWorkers, 'Invalid requested workerCount');
  check(Array.isArray(r.tasks) && r.tasks.length > 0 && r.tasks.length <= cfg.maxTasksPerPhase, 'Invalid task count');
  const profiles = cfg.workerProfiles.map((p) => p.id);
  check(
    r.tasks.every((t) =>
      idOK(t.id) &&
      str(t.objective) &&
      t.objective.length <= 8000 &&
      profiles.includes(t.profile) &&
      Array.isArray(t.scope) &&
      t.scope.length > 0 &&
      Array.isArray(t.dependsOn) &&
      t.dependsOn.every(idOK) &&
      t.scope.every((p) =>
        str(p) &&
        p.length < 256 &&
        !p.includes('\\') &&
        !p.startsWith('/') &&
        !p.includes(':') &&
        !p.split('/').includes('..') &&
        !p.split('/').includes('.') &&
        !p.split('/').includes('') &&
        !RESERVED_PREFIXES.some((x) => p.toLowerCase() === x || p.toLowerCase().startsWith(x + '/'))
      )
    ),
    'Invalid task schema, profile, or file scope'
  );
  check(unique(r.tasks.map((t) => t.id)), 'Duplicate task IDs');
  for (const t of r.tasks) {
    check(!overlap(t.scope, cfg.protectedPaths || []), `Task touches a protected path: ${t.id}`);
  }
  const map = new Map(r.tasks.map((t) => [t.id, t]));
  const closure = (id, stack = []) => {
    check(map.has(id), `Unknown dependency: ${id}`);
    check(!stack.includes(id), `Cyclic dependency involving: ${id}`);
    const out = new Set();
    for (const d of map.get(id).dependsOn) {
      out.add(d);
      for (const x of closure(d, [...stack, id])) out.add(x);
    }
    return out;
  };
  const ancestors = new Map(r.tasks.map((t) => [t.id, closure(t.id)]));
  for (let i = 0; i < r.tasks.length; i++) {
    for (let j = i + 1; j < r.tasks.length; j++) {
      const a = r.tasks[i];
      const b = r.tasks[j];
      if (overlap(a.scope, b.scope)) {
        check(
          ancestors.get(a.id).has(b.id) || ancestors.get(b.id).has(a.id),
          `Overlapping independent tasks '${a.id}' and '${b.id}' must declare a dependency`
        );
      }
    }
  }
  return { workerCount: Math.min(r.workerCount, r.tasks.length), tasks: r.tasks };
}

export function isSafeScopePath(p) {
  return (
    str(p) &&
    p.length < 256 &&
    !p.includes('\\') &&
    !p.startsWith('/') &&
    !p.includes(':') &&
    !p.split('/').includes('..') &&
    !p.split('/').includes('.') &&
    !p.split('/').includes('') &&
    !RESERVED_PREFIXES.some((x) => p.toLowerCase() === x || p.toLowerCase().startsWith(x + '/'))
  );
}

// Build a minimal targeted Fast Fix task list from <=2 structured review findings with valid scopes.
// Returns null if findings are plain strings, too broad, or touch protected/reserved paths.
export function buildFastFixPlan(findings, cfg, revision) {
  if (!Array.isArray(findings) || findings.length === 0 || findings.length > 2) return null;
  const protectedPaths = cfg.protectedPaths || [];
  const profileId = cfg.workerProfiles?.[0]?.id;
  if (!profileId) return null;
  const scopes = [];
  const notes = [];
  for (const f of findings) {
    if (!f || typeof f !== 'object' || f.scopeComplete !== true || !str(f.message) || !Array.isArray(f.scope) || !f.scope.length) {
      return null;
    }
    for (const s of f.scope) {
      if (!isSafeScopePath(s) || overlap([s], protectedPaths)) return null;
      if (!scopes.includes(s)) scopes.push(s);
    }
    notes.push(f.message.trim());
  }
  return {
    workerCount: 1,
    tasks: [
      {
        id: `fastfix-r${revision}`,
        objective: `Fast fix for review findings: ${notes.join(' | ')}`,
        scope: scopes,
        dependsOn: [],
        profile: profileId,
        fastFix: true,
      },
    ],
  };
}

export function reviewSlices(numstat, limitFiles = 20, limitLines = 1200) {
  const rows = String(numstat || '')
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [added, removed, ...rest] = line.split('\t');
      return {
        file: rest.join('\t'),
        lines: (Number(added) || 0) + (Number(removed) || 0),
        binary: added === '-' || removed === '-',
      };
    })
    .filter((x) => x.file);
  const slices = [];
  let slice = { files: [], lines: 0 };
  for (const r of rows) {
    if (slice.files.length && (slice.files.length >= limitFiles || slice.lines + r.lines > limitLines)) {
      slices.push(slice);
      slice = { files: [], lines: 0 };
    }
    slice.files.push(r);
    slice.lines += r.lines;
  }
  if (slice.files.length) slices.push(slice);
  return slices;
}
