import { getProvider } from './providers/index.mjs';
import { loadProfiles, resolveRoleProfile } from './config.mjs';

export function collectQuotaTargets(cfg, profilesObj = loadProfiles()) {
  const byAccount = new Map();
  const addTarget = (providerId, profileId, roleTag) => {
    const adapter = getProvider(providerId);
    if (!adapter) return;
    const profile = resolveRoleProfile({ provider: providerId, profile: profileId || 'default' }, profilesObj);
    const key = adapter.accountKey(profile);
    if (!byAccount.has(key)) {
      byAccount.set(key, {
        accountKey: key,
        provider: adapter.id,
        profileId: profile.id || profileId || 'default',
        displayName: adapter.displayName,
        profile,
        roles: roleTag ? [roleTag] : [],
        inPool: false,
        quotaTelemetry: Boolean(adapter.capabilities.quotaTelemetry),
        quotaType: adapter.capabilities.quotaType || 'unknown',
      });
    } else {
      const existing = byAccount.get(key);
      if (roleTag && !existing.roles.includes(roleTag)) existing.roles.push(roleTag);
    }
    return byAccount.get(key);
  };

  for (const [roleId, roleCfg] of Object.entries(cfg.roles || {})) {
    if (!roleCfg?.provider) continue;
    addTarget(roleCfg.provider, roleCfg.profile, roleId);
  }
  for (const [providerId, pool] of Object.entries(cfg.quota?.accountPools || {})) {
    if (!Array.isArray(pool)) continue;
    for (const profileId of pool) {
      const entry = addTarget(providerId, profileId, null);
      if (entry) entry.inPool = true;
    }
  }
  return [...byAccount.values()];
}

export function selectPoolAccount(agentState, cfg, quotaRows = [], profilesObj = loadProfiles(), rrState = {}) {
  if (!agentState || !cfg?.quota?.accountPools) return null;
  const pool = cfg.quota.accountPools[agentState.provider];
  if (!Array.isArray(pool) || pool.length < 2) return null;
  const adapter = getProvider(agentState.provider);
  if (!adapter || !adapter.isPrimary) return null;

  const uniquePool = [...new Set(pool)];
  const dispatchPct = cfg.quota.dispatchRemainingPercent ?? 8;
  const thresholdDiff = cfg.quota.rebalanceThresholdPercent ?? 15;
  const strategy = cfg.quota.loadBalanceStrategy || 'highest_remaining';

  const candidates = uniquePool.map((profileId) => {
    const profile = resolveRoleProfile({ provider: agentState.provider, profile: profileId }, profilesObj);
    const accountKey = adapter.accountKey(profile);
    const row = (quotaRows || []).find((r) => r.accountKey === accountKey);
    const remaining = typeof row?.remaining === 'number' && Number.isFinite(row.remaining) ? row.remaining : null;
    const healthy = remaining !== null ? remaining > dispatchPct : (cfg.quota.policy === 'conservative' && row && !row.supported);
    return { profileId, profile, accountKey, remaining, healthy, resetAt: row?.resetAt || null };
  });

  const current = candidates.find((c) => c.accountKey === agentState.accountKey || c.profileId === agentState.profileId);
  const healthyOthers = candidates.filter((c) => c.healthy && (!current || c.accountKey !== current.accountKey));
  if (!healthyOthers.length) return null;

  if (strategy === 'round_robin') {
    const allHealthy = candidates.filter((c) => c.healthy);
    if (allHealthy.length < 2) return null;
    const cursor = Number(rrState[agentState.provider] || 0) % allHealthy.length;
    const chosen = allHealthy[cursor];
    if (current && chosen.accountKey === current.accountKey) return null;
    return {
      profileId: chosen.profileId,
      profile: chosen.profile,
      accountKey: chosen.accountKey,
      remaining: chosen.remaining,
      fromProfileId: agentState.profileId,
      fromRemaining: current?.remaining ?? null,
      reason: `round_robin rotation (${agentState.profileId} -> ${chosen.profileId})`,
      nextCursor: cursor + 1,
    };
  }

  // Default: highest_remaining
  const measurable = healthyOthers.filter((c) => c.remaining !== null).sort((a, b) => b.remaining - a.remaining);
  if (!measurable.length) return null;
  const best = measurable[0];
  const curRem = current?.remaining ?? null;
  const currentLow = curRem !== null && curRem <= dispatchPct;
  // Keep Tech Lead pinned to its active account unless quota actually enters reserve
  // so ongoing user conversations and session continuity are not disrupted unnecessarily.
  if (agentState.role === 'lead' && !currentLow) return null;
  const gapEnough = curRem === null || (best.remaining - curRem) >= thresholdDiff;
  if (!currentLow && !gapEnough) return null;

  return {
    profileId: best.profileId,
    profile: best.profile,
    accountKey: best.accountKey,
    remaining: best.remaining,
    fromProfileId: agentState.profileId,
    fromRemaining: curRem,
    reason: currentLow
      ? `current account ${agentState.profileId} low (${curRem.toFixed(1)}% <= ${dispatchPct}%) -> ${best.profileId} (${best.remaining.toFixed(1)}%)`
      : `balance quota (${agentState.profileId} ${curRem === null ? 'unknown' : `${curRem.toFixed(1)}%`} -> ${best.profileId} ${best.remaining.toFixed(1)}%)`,
  };
}

function normalizeResetIso(raw) {
  if (raw == null) return null;
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    const ms = raw > 1e12 ? raw : raw * 1000;
    const d = new Date(ms);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }
  if (typeof raw === 'string' && raw.trim()) {
    const d = new Date(raw.trim());
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }
  return null;
}

export function extractEarliestReset(rows = [], threshold = null) {
  if (!Array.isArray(rows) || rows.length === 0) return null;
  const relevant = threshold != null
    ? rows.filter((r) => typeof r.remaining === 'number' && r.remaining <= threshold && r.reset != null)
    : rows.filter((r) => r.reset != null);
  const pool = relevant.length ? relevant : rows.filter((r) => r.reset != null);
  const isos = pool.map((r) => normalizeResetIso(r.reset)).filter(Boolean).sort();
  return isos[0] || null;
}

export function formatQuotaBlockers(blockedAccounts = []) {
  return blockedAccounts.map((b) => {
    const rem = b.remaining === null ? (b.telemetryType || 'unknown').toUpperCase() : `${b.remaining.toFixed(2)}%`;
    const resetPart = b.resetAt ? ` (reset: ${b.resetAt})` : '';
    const rolesPart = b.roles?.length ? ` [roles: ${b.roles.join(', ')}]` : '';
    return `${b.name}: ${rem}${rolesPart}${resetPart}`;
  }).join('; ');
}

export async function probeQuotas(cfg, profilesObj = loadProfiles(), env = process.env) {
  const targets = collectQuotaTargets(cfg, profilesObj);
  const stopThreshold = cfg.quota?.stopRemainingPercent ?? 5;
  const results = await Promise.all(
    targets.map(async (target) => {
      const adapter = getProvider(target.provider);
      const reading = await adapter.readQuota(target.profile, env);
      const rows = reading.rows || [];
      const telemetryType = reading.telemetryType || target.quotaType;
      const isFreeModel = telemetryType === 'free_model' && target.provider === 'opencode';
      const remaining = typeof reading.remaining === 'number' && Number.isFinite(reading.remaining) ? reading.remaining : null;
      const roleLabel = target.roles.length > 1
        ? `shared: ${target.roles.join(', ')}`
        : (target.roles[0] || 'pool standby');
      return {
        name: `${target.displayName} (${target.profile.id}; ${roleLabel})`,
        accountKey: target.accountKey,
        profileId: target.profileId || target.profile.id || 'default',
        provider: target.provider,
        roles: target.roles,
        inPool: Boolean(target.inPool),
        telemetryType,
        supported: Boolean(reading.supported),
        unlimited: isFreeModel,
        remaining,
        resetAt: extractEarliestReset(rows, remaining !== null && remaining <= stopThreshold ? stopThreshold : null),
        rows,
        error: reading.error || null,
      };
    })
  );
  return results;
}

export function evaluateQuotaGate(rows, threshold, policy = 'strict', { accountKeys = null } = {}) {
  if (!Array.isArray(rows) || rows.length === 0) {
    return { allowed: false, blockers: ['No provider quota targets configured'], blockedAccounts: [], advisories: [], reason: 'No provider quota targets configured' };
  }
  const filterSet = Array.isArray(accountKeys) && accountKeys.length ? new Set(accountKeys) : null;
  const blockers = [];
  const blockedAccounts = [];
  const advisories = [];

  for (const r of rows) {
    if (filterSet && !filterSet.has(r.accountKey)) continue;

    // OpenCode free-model policy is always non-percentage and never blocks the numeric gate.
    if (r.telemetryType === 'free_model' && r.provider === 'opencode') {
      advisories.push(`${r.name}: free-model policy (no account percentage telemetry)`);
      continue;
    }

    if (r.supported) {
      // Provider claims reliable percentage telemetry -> fail closed on missing/invalid/low values.
      if (r.remaining === null || !Number.isFinite(r.remaining)) {
        const msg = `${r.name}: expected quota telemetry unavailable (${r.error || 'unknown'})`;
        blockers.push(msg);
        blockedAccounts.push({
          accountKey: r.accountKey,
          name: r.name,
          provider: r.provider,
          roles: r.roles || [],
          telemetryType: r.telemetryType || 'unknown',
          remaining: null,
          resetAt: r.resetAt || null,
          reason: msg,
        });
      } else if (r.remaining <= threshold) {
        const resetInfo = r.resetAt ? `, resets at ${r.resetAt}` : '';
        const msg = `${r.name}: remaining ${r.remaining.toFixed(2)}% <= threshold ${threshold}%${resetInfo}`;
        blockers.push(msg);
        blockedAccounts.push({
          accountKey: r.accountKey,
          name: r.name,
          provider: r.provider,
          roles: r.roles || [],
          telemetryType: r.telemetryType || 'account_quota',
          remaining: r.remaining,
          resetAt: r.resetAt || null,
          reason: msg,
        });
      }
      continue;
    }

    // Provider does NOT expose measurable percentage telemetry (e.g. Claude Code).
    // Unknown telemetry is NEVER treated as unlimited usage.
    if (policy === 'strict') {
      const msg = `${r.name}: strict quota policy requires measurable percentage telemetry (unknown, not unlimited)`;
      blockers.push(msg);
      blockedAccounts.push({
        accountKey: r.accountKey,
        name: r.name,
        provider: r.provider,
        roles: r.roles || [],
        telemetryType: 'unknown',
        remaining: null,
        resetAt: null,
        reason: msg,
      });
    } else {
      advisories.push(`${r.name}: conservative policy active (unknown quota telemetry — not unlimited; bounded retries & error handling)`);
    }
  }

  return {
    allowed: blockers.length === 0,
    blockers,
    blockedAccounts,
    advisories,
    reason: blockers.length ? blockers.join('; ') : null,
  };
}

// Convenience helper matching V3 semantics (all rows with supported telemetry must exceed limit).
export function allowed(rows, limit, policy = 'strict') {
  return evaluateQuotaGate(rows, limit, policy).allowed;
}
