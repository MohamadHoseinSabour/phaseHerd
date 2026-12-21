import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { atomicWrite, git, head, resolveBin, runSoft } from './core.mjs';

const CODE_EXT = /\.(py|js|mjs|cjs|jsx|ts|tsx|cs|java|go|rs|php|rb|c|cpp|h|hpp|kt|swift|vue|svelte)$/i;

const SYMBOL_PATTERNS = [
  [/^\s*(?:(?:public|private|protected|internal|static|virtual|override|async|sealed|final|abstract|synchronized)\s+)+(?:[\w.$<>,?\[\] ]+)\s+([A-Za-z_$][\w$]*)\s*\([^;]*\)\s*(?:\{|=>|$)/, 'function'],
  [/^\s*(?:(?:export|default|public|private|protected|abstract|sealed|static|internal|partial|final)\s+)*(class|interface|struct|enum|trait|type)\s+([A-Za-z_$][\w$]*)/, 'type'],
  [/^\s*(?:(?:export|default|async|public|private|protected|static|override|virtual)\s+)*(?:def|function|func|fn)\s+([A-Za-z_$][\w$]*)\s*\(/, 'function'],
  [/^\s*(?:(?:export|static)\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[\w$]+)\s*=>/, 'function'],
];

export function detectOptionalCodeMemoryTools(env = process.env) {
  const ctagsBin = resolveBin('ctags', env);
  let ctagsJson = false;
  let ctagsVersion = null;
  if (ctagsBin) {
    const feat = runSoft(ctagsBin, ['--list-features'], { env, timeout: 5000 });
    ctagsJson = feat.ok && /json/i.test(feat.stdout);
    const ver = runSoft(ctagsBin, ['--version'], { env, timeout: 5000 });
    ctagsVersion = ver.ok ? ver.stdout.split(/\r?\n/)[0] : null;
  }
  const serenaBin = resolveBin('serena', env);
  const uvxBin = resolveBin('uvx', env);
  return {
    lexical: { available: true, mode: 'built-in', note: 'Heuristic local symbol index (not a semantic uniqueness proof).' },
    ctags: {
      available: Boolean(ctagsBin && ctagsJson),
      installed: Boolean(ctagsBin),
      jsonSupport: ctagsJson,
      bin: ctagsBin,
      version: ctagsVersion,
    },
    serena: {
      available: Boolean(serenaBin),
      bin: serenaBin,
      uvxAvailable: Boolean(uvxBin),
      note: serenaBin
        ? 'Serena binary detected. Configure MCP integration in your agent CLI separately if desired.'
        : 'Optional semantic code memory tool not installed. Not required by PhaseHerd.',
    },
  };
}

function indexFileList(cwd, files, config = {}) {
  const warnings = [];
  let rows = [];
  let mode = 'lexical';

  if (config.ctags) {
    if (!files.length) return { rows: [], mode: 'ctags', warnings: [] };
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'phaseherd-ctags-'));
    try {
      const listFile = path.join(temp, 'files');
      if (files.some((f) => /[\r\n]/.test(f))) throw Error('Unsupported file name containing newline for ctags');
      fs.writeFileSync(listFile, files.join('\n') + '\n', 'utf8');
      const raw = execFileSync(
        config.ctags,
        ['--options=NONE', '--output-format=json', '--fields=+nKls', '--extras=-F', '--sort=no', '-f', '-', '-L', listFile],
        { cwd, encoding: 'utf8', windowsHide: true, maxBuffer: 100 * 1024 * 1024, timeout: 120000 }
      );
      rows = raw
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line))
        .filter((x) => x._type === 'tag' && x.name && x.path)
        .map((x) => ({
          name: x.name,
          kind: x.kind || 'symbol',
          scope: x.scope || '',
          file: x.path.replaceAll('\\', '/'),
          line: x.line || 0,
          language: x.language || '',
        }));
      mode = 'ctags';
    } finally {
      fs.rmSync(temp, { recursive: true, force: true });
    }
  } else {
    for (const f of files) {
      const full = path.join(cwd, f);
      let st;
      try { st = fs.lstatSync(full); } catch { warnings.push(f); continue; }
      if (!st.isFile() || st.size > 2 * 1024 * 1024) {
        warnings.push(f);
        continue;
      }
      const lines = fs.readFileSync(full, 'utf8').split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        for (const [re, kind] of SYMBOL_PATTERNS) {
          const m = re.exec(lines[i]);
          if (!m) continue;
          rows.push({
            name: kind === 'type' ? m[2] : m[1],
            kind,
            scope: '',
            file: f,
            line: i + 1,
            language: path.extname(f),
          });
          break;
        }
      }
    }
  }

  return { rows, mode, warnings };
}

export function indexCodebase(cwd, config = {}) {
  const exclusions = config.exclude || [];
  const warnings = [];
  const files = git(cwd, 'ls-files', '-z')
    .split('\0')
    .filter(Boolean)
    .filter((f) => CODE_EXT.test(f) && !exclusions.some((x) => f === x || f.startsWith(x + '/')))
    .filter((f) => {
      try {
        const st = fs.lstatSync(path.join(cwd, f));
        if (st.isFile() && st.size <= 2 * 1024 * 1024) return true;
      } catch {}
      warnings.push(f);
      return false;
    });

  if (files.length > (config.maxFiles || 20000)) {
    throw Error('Code memory file limit exceeded; narrow codeMemory.exclude deliberately');
  }

  const { rows, mode, warnings: idxWarnings } = indexFileList(cwd, files, config);
  rows.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
  return {
    version: 1,
    sha: head(cwd),
    mode,
    incremental: false,
    semanticGuarantee: false,
    files: files.length,
    skipped: [...warnings, ...idxWarnings],
    symbols: rows,
  };
}

export function duplicateCandidates(idx) {
  const groups = new Map();
  for (const sym of idx.symbols || []) {
    const key = [sym.language, sym.kind, sym.scope, sym.name].join('|');
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(sym);
  }
  return [...groups]
    .filter(([, xs]) => new Set(xs.map((x) => x.file)).size > 1)
    .map(([key, locations]) => ({ key, locations }));
}

export function newDuplicates(before, after) {
  const old = new Set(
    duplicateCandidates(before).map((x) => `${x.key}|${x.locations.map((y) => y.file).sort().join('|')}`)
  );
  return duplicateCandidates(after).filter(
    (x) => !old.has(`${x.key}|${x.locations.map((y) => y.file).sort().join('|')}`)
  );
}

export function refreshMemory(cwd, config, outFile) {
  const data = indexCodebase(cwd, config);
  atomicWrite(outFile, data);
  return data;
}

// Incremental update: re-indexes only files changed since prevIndex.sha when safe.
export function refreshMemoryIncremental(cwd, config, outFile, prevIndex = null) {
  let prev = prevIndex;
  if (!prev && fs.existsSync(outFile)) {
    try { prev = JSON.parse(fs.readFileSync(outFile, 'utf8')); } catch { prev = null; }
  }
  const desiredMode = config?.ctags ? 'ctags' : 'lexical';
  const currentSha = head(cwd);

  if (prev && prev.sha === currentSha && prev.mode === desiredMode) {
    return prev;
  }

  if (!prev || !prev.sha || prev.mode !== desiredMode || !Array.isArray(prev.symbols)) {
    return refreshMemory(cwd, config, outFile);
  }

  let changedFiles;
  try {
    changedFiles = git(cwd, 'diff', '--no-renames', '--name-only', '-z', prev.sha, currentSha)
      .split('\0')
      .filter(Boolean);
  } catch {
    return refreshMemory(cwd, config, outFile);
  }

  // Fallback to full re-index for huge diffs.
  if (prev.files > 0 && changedFiles.length > Math.max(200, prev.files * 0.5)) {
    return refreshMemory(cwd, config, outFile);
  }

  const exclusions = config.exclude || [];
  const changedSet = new Set(changedFiles);
  const retained = prev.symbols.filter((s) => !changedSet.has(s.file));
  const toReindex = changedFiles.filter((f) => {
    if (!CODE_EXT.test(f) || exclusions.some((x) => f === x || f.startsWith(x + '/'))) return false;
    try {
      const st = fs.lstatSync(path.join(cwd, f));
      return st.isFile() && st.size <= 2 * 1024 * 1024;
    } catch {
      return false;
    }
  });

  const { rows: updatedRows, mode, warnings } = indexFileList(cwd, toReindex, config);
  const symbols = [...retained, ...updatedRows].sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
  const trackedCount = git(cwd, 'ls-files', '-z')
    .split('\0')
    .filter((f) => f && CODE_EXT.test(f) && !exclusions.some((x) => f === x || f.startsWith(x + '/')))
    .length;

  const data = {
    version: 1,
    sha: currentSha,
    mode,
    incremental: true,
    updatedFiles: changedFiles.length,
    semanticGuarantee: false,
    files: trackedCount,
    skipped: warnings,
    symbols,
  };
  atomicWrite(outFile, data);
  return data;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const [cmd, p, query] = process.argv.slice(2);
    if (cmd === 'find') {
      if (!query) throw Error('Usage: node memory.mjs find <index.json> <symbol>');
      const data = JSON.parse(fs.readFileSync(p, 'utf8'));
      const q = query.toLowerCase();
      console.log(JSON.stringify((data.symbols || []).filter((x) => x.name.toLowerCase().includes(q)).slice(0, 100), null, 2));
    } else if (cmd === 'index') {
      console.log(JSON.stringify(indexCodebase(p || process.cwd(), {}), null, 2));
    } else if (cmd === 'tools') {
      console.log(JSON.stringify(detectOptionalCodeMemoryTools(), null, 2));
    } else {
      throw Error('Commands: find <index.json> <query> | index <worktree> | tools');
    }
  } catch (e) {
    console.error(e.message);
    process.exitCode = 1;
  }
}
