// Best-effort parser for the OpenCode context-window status line observed in Herdr.
// Context occupancy is NOT provider account quota.
export function parseContext(text) {
  const stripped = String(text || '').replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '');
  const matches = [...stripped.matchAll(/\b([0-9]+(?:\.[0-9]+)?[KkMm]?)\s*\((\d{1,3})%\)\s+ctrl\+p\s+commands/gi)];
  const last = matches.at(-1);
  if (!last) return null;
  const percent = Number(last[2]);
  if (!Number.isFinite(percent) || percent < 0 || percent > 100) return null;
  return {
    type: 'context_window',
    tokensLabel: last[1],
    percent,
  };
}
