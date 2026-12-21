import fs from 'node:fs';
import path from 'node:path';
import { PACKAGE_ROOT } from '../src/core.mjs';

const IGNORE_DIRS = new Set(['.git', 'node_modules', 'dist', '.phaseherd', 'runs']);
const SELF_FILE = path.normalize('scripts/security-scan.mjs');

const RULES = [
  { name: 'Private project name', re: /stitch_sports_network_web_app/i },
  { name: 'Hardcoded Windows user path', re: /C:\\Users\\[A-Za-z0-9._-]+/i },
  { name: 'Hardcoded POSIX user home path', re: /\/home\/[A-Za-z0-9._-]+\// },
  { name: 'Hardcoded macOS user home path', re: /\/Users\/[A-Za-z0-9._-]+\// },
  { name: 'Potential OpenAI API key', re: /\bsk-[A-Za-z0-9_-]{24,}\b/ },
  { name: 'Potential GitHub token', re: /\bgh[pousr]_[A-Za-z0-9]{24,}\b/ },
  { name: 'Potential Google API key', re: /\bAIza[0-9A-Za-z_-]{30,}\b/ },
  { name: 'Private key header', re: /-----BEGIN (RSA |EC |OPENSSH )?PRIVATE KEY-----/ },
];

const findings = [];

function walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (IGNORE_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    const rel = path.relative(PACKAGE_ROOT, full);
    if (entry.isDirectory()) {
      walk(full);
    } else if (entry.isFile()) {
      if (path.normalize(rel) === SELF_FILE) continue;
      if (!/\.(mjs|js|cjs|json|md|ps1|sh|yml|yaml|txt)$/i.test(entry.name) && entry.name !== '.gitignore') continue;
      const content = fs.readFileSync(full, 'utf8');
      const lines = content.split(/\r?\n/);
      lines.forEach((line, idx) => {
        for (const rule of RULES) {
          if (rule.re.test(line)) {
            findings.push({ file: rel, line: idx + 1, rule: rule.name, snippet: line.trim().slice(0, 100) });
          }
        }
      });
    }
  }
}

walk(PACKAGE_ROOT);

if (findings.length) {
  console.error('Security/leak scan FAILED:');
  for (const f of findings) {
    console.error(`  ${f.file}:${f.line} [${f.rule}] ${f.snippet}`);
  }
  process.exit(1);
}

console.log('PASS security scan: no author paths, private project names, or hardcoded credentials found.');
