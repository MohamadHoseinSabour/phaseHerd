import fs from 'node:fs';
import path from 'node:path';
import { win } from './core.mjs';

function npmCommand(args) {
  return win
    ? { exe: process.env.ComSpec || 'cmd.exe', args: ['/d', '/c', 'npm.cmd', ...args] }
    : { exe: 'npm', args };
}

// Read-only heuristic detector that suggests safe verification commands for user approval.
// Never modifies files, never executes commands, and never silently enables checks.
export function detectSuggestedChecks(projectDir) {
  const suggestions = [];
  if (!projectDir || !fs.existsSync(projectDir)) return suggestions;

  // Node.js / package.json
  const pkgPath = path.join(projectDir, 'package.json');
  if (fs.existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      const scripts = pkg?.scripts || {};
      if (typeof scripts.build === 'string' && scripts.build.trim()) {
        suggestions.push({
          ecosystem: 'node',
          label: 'npm run build',
          command: npmCommand(['run', 'build']),
        });
      }
      if (typeof scripts.test === 'string' && scripts.test.trim() && !/no test specified/i.test(scripts.test)) {
        suggestions.push({
          ecosystem: 'node',
          label: 'npm test',
          command: npmCommand(['test']),
        });
      }
    } catch {}
  }

  // Python
  if (
    fs.existsSync(path.join(projectDir, 'pytest.ini')) ||
    fs.existsSync(path.join(projectDir, 'pyproject.toml')) ||
    fs.existsSync(path.join(projectDir, 'setup.cfg'))
  ) {
    suggestions.push({
      ecosystem: 'python',
      label: 'pytest',
      command: { exe: win ? 'pytest.exe' : 'pytest', args: [] },
    });
  }

  // Go
  if (fs.existsSync(path.join(projectDir, 'go.mod'))) {
    suggestions.push({
      ecosystem: 'go',
      label: 'go test ./...',
      command: { exe: win ? 'go.exe' : 'go', args: ['test', './...'] },
    });
  }

  // Rust
  if (fs.existsSync(path.join(projectDir, 'Cargo.toml'))) {
    suggestions.push({
      ecosystem: 'rust',
      label: 'cargo test',
      command: { exe: win ? 'cargo.exe' : 'cargo', args: ['test'] },
    });
  }

  // .NET
  try {
    const entries = fs.readdirSync(projectDir);
    if (entries.some((e) => /\.(sln|csproj)$/i.test(e))) {
      suggestions.push({
        ecosystem: 'dotnet',
        label: 'dotnet test',
        command: { exe: win ? 'dotnet.exe' : 'dotnet', args: ['test'] },
      });
    }
  } catch {}

  return suggestions;
}
