import { getProvider } from './providers/index.mjs';
import { loadProfiles, resolveRoleProfile } from './config.mjs';

export function collectQuotaTargets(cfg, profilesObj = loadProfiles()) {
  const byAccount = new Map();
  for (const [roleId, roleCfg] of Object.entries(cfg.roles || {})) {
    if (!roleCfg?.provider) continue;
    const adapter = getProvider(roleCfg.provider);
    if (!adapter) continue;
    const profile = resolveRoleProfile(roleCfg, profilesObj);
    const key = adapter.accountKey(profile);
    if (!byAccount.has(key)) {
      byAccount.set(key, {
        accountKey: key,
        provider: adapter.id,
        displayName: adapter.displayName,
        profile,
        roles: [roleId],
        quotaTelemetry: Boolean(adapter.capabilities.quotaTelemetry),
        quotaType: adapter.capabilities.quotaType || 'unknown',
      });
    } else {
      const existing = byAccount.get(key);
      if (!existing.roles.includes(roleId)) existing.roles.push(roleId);
    }
  }
  return [...byAccount.values()];
}

export async function probeQuotas(cfg, profilesObj = loadProfiles(), env = process.env) {
  const targets = collectQuotaTargets(cfg, profilesObj);
  const results = await Promise.all(
    targets.map(async (target) => {
      const adapter = getProvider(target.provider);
      const reading = await adapter.readQuota(target.profile, env);
      return {
        name: target.roles.length > 1
          ? `${target.displayName} (${target.profile.id}; shared: ${target.roles.join(', ')})`
          : `${target.displayName} (${target.profile.id}; ${target.roles[0]})`,
        accountKey: target.accountKey,
        provider: target.provider,
        roles: target.roles,
        telemetryType: reading.telemetryType || target.quotaType,
        supported: Boolean(reading.supported),
        remaining: typeof reading.remaining === 'number' && Number.isFinite(reading.remaining) ? reading.remaining : null,
        rows: reading.rows || [],
        error: reading.error || null,
      };
    })
  );
  return results;
}

export function evaluateQuotaGate(rows, threshold, policy = 'strict') {
  if (!Array.isArray(rows) || rows.length === 0) {
    return { allowed: false, reason: 'No provider quota targets configured' };
  }
  const blockers = [];
  const advisories = [];

  for (const r of rows) {
    // OpenCode free-model policy is always non-percentage and never blocks the numeric gate.
    if (r.telemetryType === 'free_model' && r.provider === 'opencode') {
      advisories.push(`${r.name}: free-model policy (no account percentage telemetry)`);
      continue;
    }

    if (r.supported) {
      // Provider claims reliable percentage telemetry -> fail closed on missing/invalid/low values.
      if (r.remaining === null || !Number.isFinite(r.remaining)) {
        blockers.push(`${r.name}: expected quota telemetry unavailable (${r.error || 'unknown'})`);
      } else if (r.remaining <= threshold) {
        blockers.push(`${r.name}: remaining ${r.remaining.toFixed(2)}% <= threshold ${threshold}%`);
      }
      continue;
    }

    // Provider does NOT expose measurable percentage telemetry (e.g. Claude Code).
    if (policy === 'strict') {
      blockers.push(`${r.name}: strict quota policy requires measurable percentage telemetry (unsupported by CLI)`);
    } else {
      advisories.push(`${r.name}: conservative policy active (no percentage telemetry; bounded retries & error handling)`);
    }
  }

  return {
    allowed: blockers.length === 0,
    blockers,
    advisories,
    reason: blockers.length ? blockers.join('; ') : null,
  };
}

// Convenience helper matching V3 semantics (all rows with supported telemetry must exceed limit).
export function allowed(rows, limit, policy = 'strict') {
  return evaluateQuotaGate(rows, limit, policy).allowed;
}
