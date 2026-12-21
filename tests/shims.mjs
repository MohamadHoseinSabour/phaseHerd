import fs from 'node:fs';
import path from 'node:path';
import { win } from '../src/core.mjs';

export function writeMockShim(binDir, name, jsBody) {
  fs.mkdirSync(binDir, { recursive: true });
  if (win) {
    const scriptPath = path.join(binDir, `${name}.mock.cjs`);
    fs.writeFileSync(scriptPath, jsBody, 'utf8');
    const cmdPath = path.join(binDir, `${name}.cmd`);
    fs.writeFileSync(
      cmdPath,
      `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\nexit /b %ERRORLEVEL%\r\n`,
      'ascii'
    );
    return cmdPath;
  } else {
    const scriptPath = path.join(binDir, name);
    fs.writeFileSync(scriptPath, `#!/usr/bin/env node\n${jsBody}`, 'utf8');
    fs.chmodSync(scriptPath, 0o755);
    return scriptPath;
  }
}

export function withPrependedPath(binDir) {
  return `${binDir}${path.delimiter}${process.env.PATH || ''}`;
}
