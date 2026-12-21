import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { PACKAGE_ROOT, packageVersion, win } from '../src/core.mjs';

const INCLUDE = [
  'package.json',
  'LICENSE',
  'README.md',
  'CHANGELOG.md',
  'CONTRIBUTING.md',
  'bin',
  'src',
  'roles',
  'examples',
  'install',
  'docs',
];

function copyRecursive(src, dst) {
  const st = fs.statSync(src);
  if (st.isDirectory()) {
    fs.mkdirSync(dst, { recursive: true });
    for (const entry of fs.readdirSync(src)) {
      copyRecursive(path.join(src, entry), path.join(dst, entry));
    }
  } else {
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
  }
}

function sha256(filePath) {
  const hash = createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex');
}

const version = packageVersion();
const distDir = path.join(PACKAGE_ROOT, 'dist');
const stageName = `phaseherd-${version}`;
const stageDir = path.join(distDir, stageName);

fs.rmSync(distDir, { recursive: true, force: true });
fs.mkdirSync(stageDir, { recursive: true });

for (const item of INCLUDE) {
  const src = path.join(PACKAGE_ROOT, item);
  if (fs.existsSync(src)) {
    copyRecursive(src, path.join(stageDir, item));
  }
}

const artifacts = [];

// Create .zip archive (cross-platform via tar on POSIX / Compress-Archive on Windows)
const zipPath = path.join(distDir, `${stageName}.zip`);
if (win) {
  const res = spawnSync(
    'powershell.exe',
    ['-NoProfile', '-Command', `Compress-Archive -Path '${stageDir.replace(/'/g, "''")}' -DestinationPath '${zipPath.replace(/'/g, "''")}' -Force`],
    { encoding: 'utf8', windowsHide: true }
  );
  if (res.status !== 0) throw Error(`Failed to create zip: ${res.stderr || res.stdout}`);
} else {
  const res = spawnSync('zip', ['-r', '-q', zipPath, stageName], { cwd: distDir, encoding: 'utf8' });
  if (res.status !== 0) {
    // Fallback to python3 zipfile if zip binary missing
    const py = spawnSync(
      'python3',
      ['-c', `import shutil; shutil.make_archive(${JSON.stringify(path.join(distDir, stageName))}, 'zip', ${JSON.stringify(distDir)}, ${JSON.stringify(stageName)})`],
      { encoding: 'utf8' }
    );
    if (py.status !== 0) throw Error(`Failed to create zip: ${res.stderr || py.stderr}`);
  }
}
artifacts.push(zipPath);

// Create .tar.gz archive when tar is available
const tarPath = path.join(distDir, `${stageName}.tar.gz`);
const tarRes = spawnSync(win ? 'tar.exe' : 'tar', ['-czf', tarPath, '-C', distDir, stageName], { encoding: 'utf8', windowsHide: true });
if (tarRes.status === 0 && fs.existsSync(tarPath)) {
  artifacts.push(tarPath);
}

// Copy installers alongside release archives
for (const inst of ['install.ps1', 'install.sh']) {
  const src = path.join(PACKAGE_ROOT, 'install', inst);
  if (fs.existsSync(src)) {
    const dst = path.join(distDir, inst);
    fs.copyFileSync(src, dst);
    artifacts.push(dst);
  }
}

// Generate SHA256SUMS.txt
const sumLines = artifacts.map((f) => `${sha256(f)}  ${path.basename(f)}`);
const sumsPath = path.join(distDir, 'SHA256SUMS.txt');
fs.writeFileSync(sumsPath, sumLines.join('\n') + '\n', 'utf8');

// Write release manifest
const manifest = {
  name: 'phaseherd',
  version,
  tag: `v${version}`,
  createdAt: new Date().toISOString(),
  artifacts: artifacts.map((f) => ({
    file: path.basename(f),
    sha256: sha256(f),
    bytes: fs.statSync(f).size,
  })),
};
fs.writeFileSync(path.join(distDir, 'release-manifest.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8');

// Clean staging folder so dist/ holds only final artifacts
fs.rmSync(stageDir, { recursive: true, force: true });

console.log(`Packaged PhaseHerd v${version} in ${distDir}:`);
for (const a of manifest.artifacts) {
  console.log(`  - ${a.file} (${a.bytes} bytes) sha256:${a.sha256.slice(0, 16)}...`);
}
