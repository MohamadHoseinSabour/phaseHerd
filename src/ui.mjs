import readline from 'node:readline';
import readlinePromises from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import { providerDisplayName } from './providers/index.mjs';

export function formatRoleTable(cfg) {
  const roles = cfg?.roles || {};
  const headers = ['Role', 'Provider', 'Profile', 'Model', 'Effort / Variant', 'Mode'];
  const rows = [];

  for (const roleId of ['lead', 'strategist', 'supervisor', 'reviewer']) {
    const r = roles[roleId];
    if (!r) continue;
    rows.push([
      roleId,
      providerDisplayName(r.provider),
      r.profile || 'default',
      r.model || 'provider-default',
      r.effort || 'provider-default',
      'tui',
    ]);
  }

  const wps = Array.isArray(cfg?.workerProfiles) ? cfg.workerProfiles : [];
  if (wps.length) {
    for (const wp of wps) {
      rows.push([
        `worker:${wp.id}`,
        providerDisplayName(wp.provider || 'opencode'),
        'free',
        wp.model || 'provider-default',
        wp.variant || wp.effort || 'provider-default',
        wp.mode || 'tui',
      ]);
    }
  } else if (roles.worker) {
    const w = roles.worker;
    rows.push([
      'worker',
      providerDisplayName(w.provider),
      w.profile || 'default',
      w.model || 'provider-default',
      w.effort || 'provider-default',
      'tui',
    ]);
  }

  const widths = headers.map((h, i) => Math.max(h.length, ...rows.map((r) => String(r[i] ?? '').length)));
  const pad = (s, w) => String(s ?? '').padEnd(w);
  const sep = widths.map((w) => '-'.repeat(w)).join('-+-');
  const lines = [
    headers.map((h, i) => pad(h, widths[i])).join(' | '),
    sep,
    ...rows.map((r) => r.map((v, i) => pad(v, widths[i])).join(' | ')),
  ];
  return lines.join('\n');
}

// Visual arrow-key selector (Up/Down + Enter) when running in an interactive TTY.
// Falls back cleanly to numeric prompt when raw mode is unavailable.
export async function selectMenu(title, options, defaultIdx = 0) {
  if (!options.length) throw Error('selectMenu called with empty options');
  let idx = Math.max(0, Math.min(options.length - 1, defaultIdx));

  if (!input.isTTY || !output.isTTY || typeof input.setRawMode !== 'function') {
    const rl = readlinePromises.createInterface({ input, output });
    try {
      console.log(`\n${title}`);
      options.forEach((o, i) => {
        console.log(`  ${i + 1}. ${o.label}${i === idx ? ' (default)' : ''}`);
      });
      const ans = (await rl.question(`Select [1-${options.length}] (Enter for ${idx + 1}): `)).trim();
      const num = Number(ans);
      if (Number.isInteger(num) && num >= 1 && num <= options.length) return options[num - 1].value;
      return options[idx].value;
    } finally {
      rl.close();
    }
  }

  return new Promise((resolve) => {
    const wasRaw = input.isRaw;
    readline.emitKeypressEvents(input);
    input.setRawMode(true);
    input.resume();

    let renderedLines = 0;

    const render = () => {
      if (renderedLines > 0) {
        readline.moveCursor(output, 0, -renderedLines);
        readline.clearScreenDown(output);
      }
      const lines = [
        `${title}  (use Up/Down arrows, Enter to select)`,
        ...options.map((o, i) => {
          const pointer = i === idx ? ' > ' : '   ';
          const mark = i === idx ? '\x1b[36m' : '';
          const reset = i === idx ? '\x1b[0m' : '';
          return `${mark}${pointer}${o.label}${reset}`;
        }),
      ];
      output.write(lines.join('\n') + '\n');
      renderedLines = lines.length;
    };

    const cleanup = () => {
      input.removeListener('keypress', onKey);
      try { input.setRawMode(Boolean(wasRaw)); } catch {}
      input.pause();
    };

    const onKey = (_str, key) => {
      if (!key) return;
      if (key.ctrl && key.name === 'c') {
        cleanup();
        output.write('\n');
        process.exit(130);
      }
      if (key.name === 'up' || key.name === 'k') {
        idx = (idx - 1 + options.length) % options.length;
        render();
      } else if (key.name === 'down' || key.name === 'j') {
        idx = (idx + 1) % options.length;
        render();
      } else if (key.name === 'return' || key.name === 'enter') {
        cleanup();
        resolve(options[idx].value);
      } else if (key.name === 'escape') {
        cleanup();
        resolve(options[Math.max(0, Math.min(options.length - 1, defaultIdx))].value);
      }
    };

    output.write('\n');
    render();
    input.on('keypress', onKey);
  });
}

export async function promptText(label, defaultVal = '') {
  const rl = readlinePromises.createInterface({ input, output });
  try {
    const suffix = defaultVal ? ` [${defaultVal}]` : '';
    const ans = (await rl.question(`${label}${suffix}: `)).trim();
    return ans || defaultVal;
  } finally {
    rl.close();
  }
}
