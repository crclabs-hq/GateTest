'use strict';

/**
 * Per-scan cost metering (GT-S.21, ADR-015 section 4): CPU-seconds, wall time,
 * bytes read, and integer micro-dollar AI spend + usage_events tier queries.
 */

const { assertSchema } = require('./migrate/require-schema');
const { TenantScopeError, normalizeTenantId, withTenantQuery } = require('./tenant-rls');

const SCAN_COST_SCHEMA_VERSION = 12;
const DEFAULT_WINDOW_DAYS = 30;
const MAX_WINDOW_DAYS = 366;
const DEFAULT_SURFACES = Object.freeze(['web', 'action', 'mcp', 'cli', 'vscode', 'hosted-fix', 'push', 'api']);
const META_KEYS = Object.freeze(['accountKey', 'surface', 'repo', 'suite', 'keyOwner', 'modelTier']);

const round3 = (n) => Number((Number(n) || 0).toFixed(3));
const round6 = (n) => Number((Number(n) || 0).toFixed(6));
const fromMicros = (m) => round6((Number(m) || 0) / 1e6);

function requireNonNegFinite(v, name) {
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) throw new RangeError(`${name} must be a finite non-negative number`);
  return v;
}

function requireNonNegInt(v, name) {
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0) throw new RangeError(`${name} must be a non-negative safe integer`);
  return v;
}

function toMicrosStrict(usd, name = 'aiCostUsd') {
  requireNonNegFinite(usd, name);
  const micros = Math.round(usd * 1e6);
  if (!Number.isSafeInteger(micros) || micros < 0) throw new RangeError(`${name} exceeds micro-dollar range`);
  return micros;
}

function textOrNull(v, max = 120) {
  if (typeof v !== 'string') return null;
  const s = v.trim();
  return s ? s.slice(0, max) : null;
}

function normalizeTier(tier, allowDefault = false) {
  if (tier === undefined && allowDefault) return 'unknown';
  if (typeof tier !== 'string' || !tier.trim()) throw new RangeError('tier must be a non-empty string');
  return tier.trim().toLowerCase().slice(0, 40);
}

function startScanCostMeter(options = {}) {
  if (!options || typeof options !== 'object') throw new TypeError('meter options must be an object');
  const tier = normalizeTier(options.tier, true);
  const scanId = textOrNull(options.scanId, 80);
  const cpuRate = options.cpuRateUsdPerSec === undefined ? 0 : requireNonNegFinite(options.cpuRateUsdPerSec, 'cpuRateUsdPerSec');
  const cpuFn = typeof options.cpuUsageFn === 'function' ? options.cpuUsageFn : process.cpuUsage;
  const hrFn = typeof options.hrtimeFn === 'function' ? options.hrtimeFn : process.hrtime.bigint;
  const meta = Object.fromEntries(META_KEYS.filter((k) => options[k] !== undefined).map((k) => [k, options[k]]));
  const [startCpu, startHr] = [cpuFn(), hrFn()];
  let bytesRead = 0; let aiMicros = 0; let finalized = null;

  const measure = () => {
    const d = cpuFn(startCpu);
    const cpuSeconds = round6(Math.max(0, (Number(d && d.user) || 0) + (Number(d && d.system) || 0)) / 1e6);
    const hrNow = hrFn();
    const wallMs = round3(Number(hrNow > startHr ? hrNow - startHr : 0n) / 1e6);
    const computeMicros = cpuRate > 0 ? Math.round(cpuSeconds * cpuRate * 1e6) : 0;
    const aiCostUsd = fromMicros(aiMicros);
    return { scanId, tier, cpuSeconds, wallMs, bytesRead, aiCostUsd, totalCostUsd: fromMicros(aiMicros + computeMicros), ...meta };
  };

  return {
    addBytesRead(n) {
      if (finalized) throw new Error('scan cost meter already finished');
      requireNonNegInt(n, 'bytesRead');
      if (!Number.isSafeInteger(bytesRead + n)) throw new RangeError('bytesRead overflow');
      bytesRead += n;
      return bytesRead;
    },
    addAiCostUsd(usd) {
      if (finalized) throw new Error('scan cost meter already finished');
      const delta = toMicrosStrict(usd, 'aiCostUsd');
      if (!Number.isSafeInteger(aiMicros + delta)) throw new RangeError('aiCostUsd overflow');
      aiMicros += delta;
      return fromMicros(aiMicros);
    },
    snapshot() { return finalized ? { ...finalized } : measure(); },
    finish() { if (!finalized) finalized = Object.freeze(measure()); return { ...finalized }; },
  };
}

function parseOccurredAt(raw) {
  if (raw instanceof Date && !Number.isNaN(raw.getTime())) return raw.toISOString();
  if (typeof raw === 'string' && !Number.isNaN(Date.parse(raw))) return new Date(raw).toISOString();
  return null;
}

function normalizeScanCostEntry(entry, deps = {}) {
  if (!entry || typeof entry !== 'object') throw new TypeError('scan cost entry is required');
  const tier = normalizeTier(entry.tier);
  const scanId = textOrNull(entry.scanId, 80);
  const surfaces = Array.isArray(deps.surfaces) ? deps.surfaces : DEFAULT_SURFACES;
  const surface = entry.surface === undefined ? 'api' : String(entry.surface).trim().toLowerCase();
  if (!surfaces.includes(surface)) throw new RangeError(`invalid surface: ${entry.surface}`);
  const optInt = (v, name) => (v === undefined ? 0 : requireNonNegInt(v, name));
  const aiCostUsd = fromMicros(entry.aiCostUsd === undefined ? 0 : toMicrosStrict(entry.aiCostUsd, 'aiCostUsd'));
  const usdEstimated = entry.usdEstimated === undefined ? aiCostUsd : fromMicros(toMicrosStrict(entry.usdEstimated, 'usdEstimated'));
  const redact = typeof deps.redactRepo === 'function' ? deps.redactRepo : () => null;
  return {
    occurred_at: parseOccurredAt(entry.occurredAt),
    account_key: textOrNull(entry.accountKey, 160) || (scanId ? `scan:${scanId}` : 'system:scan-cost'),
    surface, repo: redact(entry.repo), suite: textOrNull(entry.suite, 40),
    modules_run: optInt(entry.modulesRun, 'modulesRun'), findings_total: optInt(entry.findingsTotal, 'findingsTotal'),
    findings_blocking: optInt(entry.findingsBlocking, 'findingsBlocking'), ai_calls: optInt(entry.aiCalls, 'aiCalls'),
    tokens_in: optInt(entry.tokensIn, 'tokensIn'), tokens_out: optInt(entry.tokensOut, 'tokensOut'),
    usd_estimated: usdEstimated, key_owner: entry.keyOwner === 'byok' || entry.byok === true ? 'byok' : 'gatetest',
    model_tier: textOrNull(entry.modelTier, 40), scan_id: scanId, tier,
    source_event_id: textOrNull(entry.sourceEventId, 64),
    cpu_seconds: entry.cpuSeconds === undefined ? 0 : round6(requireNonNegFinite(entry.cpuSeconds, 'cpuSeconds')),
    wall_ms: entry.wallMs === undefined ? 0 : round3(requireNonNegFinite(entry.wallMs, 'wallMs')),
    bytes_read: optInt(entry.bytesRead, 'bytesRead'), ai_cost_usd: aiCostUsd,
  };
}

function percentile95(sorted) {
  if (sorted.length <= 1) return sorted[0] || 0;
  const pos = 0.95 * (sorted.length - 1);
  const lo = Math.floor(pos);
  return sorted[lo] + (sorted[Math.ceil(pos)] - sorted[lo]) * (pos - lo);
}

function buildTierSummary(tier, count, cpuSum, avgCpu, avgWall, p95Wall, maxWall, bytesSum, aiMicros) {
  return {
    tier, scanCount: count, totalCpuSeconds: round6(cpuSum), avgCpuSeconds: round6(avgCpu),
    avgWallMs: round3(avgWall), p95WallMs: round3(p95Wall), maxWallMs: round3(maxWall),
    totalBytesRead: bytesSum, avgBytesRead: count > 0 ? Math.round(bytesSum / count) : 0,
    totalAiCostUsd: fromMicros(aiMicros), avgAiCostUsd: count > 0 ? fromMicros(Math.round(aiMicros / count)) : 0,
  };
}

function aggregateScanCostRows(rows) {
  const list = Array.isArray(rows) ? rows.filter(Boolean) : [];
  const normTier = (t) => (textOrNull(String(t || 'unknown'), 40) || 'unknown').toLowerCase();
  let tiers;
  if (list.length > 0 && list.every((r) => r.scan_count != null)) {
    tiers = list.map((r) => buildTierSummary(
      normTier(r.tier), Math.max(0, Math.round(Number(r.scan_count) || 0)),
      Math.max(0, Number(r.total_cpu_seconds) || 0), Math.max(0, Number(r.avg_cpu_seconds) || 0),
      Math.max(0, Number(r.avg_wall_ms) || 0), Math.max(0, Number(r.p95_wall_ms) || 0),
      Math.max(0, Number(r.max_wall_ms) || 0), Math.max(0, Math.round(Number(r.total_bytes_read) || 0)),
      Math.max(0, Math.round((Number(r.total_ai_cost_usd) || 0) * 1e6))
    )).sort((a, b) => (a.tier < b.tier ? -1 : a.tier > b.tier ? 1 : 0));
  } else {
    const groups = new Map();
    for (const r of list) {
      const tier = normTier(r.tier);
      const g = groups.get(tier) || { count: 0, cpu: 0, walls: [], bytes: 0, aiMicros: 0 };
      g.count += 1;
      g.cpu += Math.max(0, Number(r.cpu_seconds) || 0);
      g.walls.push(Math.max(0, Number(r.wall_ms) || 0));
      g.bytes += Math.max(0, Math.round(Number(r.bytes_read) || 0));
      g.aiMicros += Math.max(0, Math.round((Number(r.ai_cost_usd) || 0) * 1e6));
      groups.set(tier, g);
    }
    tiers = [...groups.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([tier, g]) => {
      const s = g.walls.slice().sort((a, b) => a - b);
      const wSum = s.reduce((acc, v) => acc + v, 0);
      return buildTierSummary(tier, g.count, g.cpu, g.cpu / g.count, wSum / g.count, percentile95(s), s[s.length - 1] || 0, g.bytes, g.aiMicros);
    });
  }
  const byTier = {};
  for (const item of tiers) byTier[item.tier] = item;
  return { tiers, byTier };
}

function insertScanCost(q, row) {
  return q`INSERT INTO usage_events
      (occurred_at, account_key, surface, repo, suite, modules_run, findings_total, findings_blocking,
       ai_calls, tokens_in, tokens_out, usd_estimated, key_owner, model_tier, scan_id, tier, source_event_id,
       cpu_seconds, wall_ms, bytes_read, ai_cost_usd)
    VALUES
      (COALESCE(${row.occurred_at}::timestamptz, NOW()), ${row.account_key}, ${row.surface}, ${row.repo}, ${row.suite},
       ${row.modules_run}, ${row.findings_total}, ${row.findings_blocking}, ${row.ai_calls}, ${row.tokens_in},
       ${row.tokens_out}, ${row.usd_estimated}, ${row.key_owner}, ${row.model_tier}, ${row.scan_id}, ${row.tier},
       ${row.source_event_id}, ${row.cpu_seconds}, ${row.wall_ms}, ${row.bytes_read}, ${row.ai_cost_usd})
    ON CONFLICT DO NOTHING RETURNING id`;
}

async function recordScanCost(sql, entry, opts = {}) {
  const requireRls = Boolean(opts && opts.requireRls === true);
  if (!sql || typeof sql !== 'function') {
    if (requireRls) throw new TenantScopeError('recordScanCost with requireRls requires a SQL client exposing .transaction().');
    throw new Error('sql is required');
  }
  const row = normalizeScanCostEntry(entry, opts);
  if (Object.prototype.hasOwnProperty.call(entry, 'accountKey')) normalizeTenantId(entry.accountKey);
  const tenant = normalizeTenantId(row.account_key);
  const useRls = requireRls || typeof sql.transaction === 'function';
  if (useRls && typeof sql.transaction !== 'function') {
    throw new TenantScopeError('recordScanCost with requireRls requires a SQL client exposing .transaction().');
  }
  await assertSchema(SCAN_COST_SCHEMA_VERSION);
  const rows = useRls
    ? await withTenantQuery(sql, tenant, (tx) => insertScanCost(tx, row))
    : await insertScanCost(sql, row);
  const id = Array.isArray(rows) && rows[0] ? rows[0].id : null;
  return { id, duplicate: id === null && row.source_event_id !== null, cost: { scanId: row.scan_id, tier: row.tier, cpuSeconds: row.cpu_seconds, wallMs: row.wall_ms, bytesRead: row.bytes_read, aiCostUsd: row.ai_cost_usd } };
}

function resolveQueryTenant(options) {
  const hasTenantId = Object.prototype.hasOwnProperty.call(options, 'tenantId');
  const hasAccountKey = Object.prototype.hasOwnProperty.call(options, 'accountKey');
  const requireRls = Boolean(options.requireRls === true);
  if (hasTenantId && hasAccountKey) {
    const t = normalizeTenantId(options.tenantId);
    const a = normalizeTenantId(options.accountKey);
    if (t !== a) throw new TenantScopeError('Conflicting tenantId and accountKey options.');
    return { tenant: t, requireRls };
  }
  if (hasTenantId) return { tenant: normalizeTenantId(options.tenantId), requireRls };
  if (hasAccountKey) return { tenant: normalizeTenantId(options.accountKey), requireRls };
  if (requireRls) throw new TenantScopeError('queryScanCostByTier with requireRls requires tenantId or accountKey.');
  return { tenant: null, requireRls };
}

function parseQueryOptions(options = {}) {
  if (!options || typeof options !== 'object') throw new TypeError('options must be an object');
  const sinceDays = options.sinceDays === undefined ? DEFAULT_WINDOW_DAYS : Number(options.sinceDays);
  if (!Number.isFinite(sinceDays) || sinceDays <= 0 || sinceDays > MAX_WINDOW_DAYS) {
    throw new RangeError(`sinceDays must be a finite number between 1 and ${MAX_WINDOW_DAYS}`);
  }
  const tierFilter = options.tier === undefined || options.tier === null ? null : normalizeTier(options.tier);
  const now = options.now instanceof Date && !Number.isNaN(options.now.getTime()) ? options.now : new Date();
  const fromIso = new Date(now.getTime() - sinceDays * 86400_000).toISOString();
  const { tenant, requireRls } = resolveQueryTenant(options);
  return { sinceDays, tierFilter, fromIso, toIso: now.toISOString(), tenant, requireRls };
}

function selectTierCosts(q, { fromIso, toIso, tierFilter, tenant }) {
  if (tenant !== null) {
    return q`SELECT COALESCE(tier, 'unknown') AS tier, COUNT(*)::int AS scan_count,
        COALESCE(SUM(cpu_seconds), 0)::double precision AS total_cpu_seconds,
        COALESCE(AVG(cpu_seconds), 0)::double precision AS avg_cpu_seconds,
        COALESCE(AVG(wall_ms), 0)::double precision AS avg_wall_ms,
        COALESCE(PERCENTILE_CONT(0.95) WITHIN GROUP (ORDER BY wall_ms), 0)::double precision AS p95_wall_ms,
        COALESCE(MAX(wall_ms), 0)::double precision AS max_wall_ms,
        COALESCE(SUM(bytes_read), 0)::bigint AS total_bytes_read,
        COALESCE(SUM(ai_cost_usd), 0)::double precision AS total_ai_cost_usd
      FROM usage_events
      WHERE LOWER(account_key) = ${tenant}
        AND (cpu_seconds IS NOT NULL OR wall_ms IS NOT NULL OR bytes_read IS NOT NULL OR ai_cost_usd IS NOT NULL)
        AND occurred_at >= ${fromIso}::timestamptz AND occurred_at <= ${toIso}::timestamptz
        AND (${tierFilter}::text IS NULL OR lower(tier) = ${tierFilter})
      GROUP BY COALESCE(tier, 'unknown') ORDER BY COALESCE(tier, 'unknown') ASC`;
  }
  return q`SELECT COALESCE(tier, 'unknown') AS tier, COUNT(*)::int AS scan_count,
      COALESCE(SUM(cpu_seconds), 0)::double precision AS total_cpu_seconds,
      COALESCE(AVG(cpu_seconds), 0)::double precision AS avg_cpu_seconds,
      COALESCE(AVG(wall_ms), 0)::double precision AS avg_wall_ms,
      COALESCE(PERCENTILE_CONT(0.95) WITHIN GROUP (ORDER BY wall_ms), 0)::double precision AS p95_wall_ms,
      COALESCE(MAX(wall_ms), 0)::double precision AS max_wall_ms,
      COALESCE(SUM(bytes_read), 0)::bigint AS total_bytes_read,
      COALESCE(SUM(ai_cost_usd), 0)::double precision AS total_ai_cost_usd
    FROM usage_events
    WHERE (cpu_seconds IS NOT NULL OR wall_ms IS NOT NULL OR bytes_read IS NOT NULL OR ai_cost_usd IS NOT NULL)
      AND occurred_at >= ${fromIso}::timestamptz AND occurred_at <= ${toIso}::timestamptz
      AND (${tierFilter}::text IS NULL OR lower(tier) = ${tierFilter})
    GROUP BY COALESCE(tier, 'unknown') ORDER BY COALESCE(tier, 'unknown') ASC`;
}

async function queryScanCostByTier(sql, options = {}) {
  const { sinceDays, tierFilter, fromIso, toIso, tenant, requireRls } = parseQueryOptions(options);
  if (requireRls && (!sql || typeof sql.transaction !== 'function')) {
    throw new TenantScopeError('queryScanCostByTier with requireRls requires a SQL client exposing .transaction().');
  }
  if (!sql || typeof sql !== 'function') {
    return { ok: false, checked: false, status: 'not_checked', reason: 'database_unavailable', tiers: [], byTier: {} };
  }
  try {
    await assertSchema(SCAN_COST_SCHEMA_VERSION);
    const params = { fromIso, toIso, tierFilter, tenant };
    const useRls = tenant !== null && (requireRls || typeof sql.transaction === 'function');
    const rows = useRls
      ? await withTenantQuery(sql, tenant, (tx) => selectTierCosts(tx, params), { readOnly: true })
      : await selectTierCosts(sql, params);
    const { tiers, byTier } = aggregateScanCostRows(rows || []);
    return { ok: true, checked: true, status: 'checked', window: { sinceDays, from: fromIso, to: toIso }, tiers, byTier };
  } catch (err) {
    if (err instanceof TenantScopeError) throw err;
    const reason = err && err.code === 'schema_not_checked'
      ? (err.reason || 'schema_not_checked')
      : `query_failed: ${err && err.message ? err.message : String(err)}`;
    return { ok: false, checked: false, status: 'not_checked', reason, tiers: [], byTier: {} };
  }
}

function bindLedger(deps) {
  return {
    SCAN_COST_SCHEMA_VERSION, startScanCostMeter, aggregateScanCostRows, queryScanCostByTier,
    normalizeScanCostEntry: (entry) => normalizeScanCostEntry(entry, deps),
    recordScanCost: (sql, entry, opts) => recordScanCost(sql, entry, opts ? { ...deps, ...opts } : deps),
  };
}

module.exports = {
  SCAN_COST_SCHEMA_VERSION, startScanCostMeter, normalizeScanCostEntry,
  aggregateScanCostRows, percentile95, recordScanCost, queryScanCostByTier, bindLedger,
};
