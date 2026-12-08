'use strict';

/**
 * GateTest Ops app — server-key spend today, from the usage ledger and the
 * daily spend guard (lib/server-spend-guard.js, the one definition of the
 * ceiling). Rows for the platform's own key sit under SERVER_ACCOUNT_KEY with
 * the calling route in `suite` and the vendor-neutral tier in `model_tier`.
 * The deep-tier cap is the support agent's sub-cap
 * (GATETEST_SUPPORT_DEEP_DAILY_USD, planned on feat/support-agent-core);
 * absent, capUsd is null — not zero.
 */

const guard = require('../server-spend-guard');
const ledger = require('../usage-ledger');
const { TenantScopeError, normalizeTenantId, withTenantQuery } = require('../tenant-rls');
const { reasonOf } = require('./util');

const DEEP_CAP_VAR = 'GATETEST_SUPPORT_DEEP_DAILY_USD';
const round6 = (n) => Math.round(Number(n) * 1e6) / 1e6;

function deepCap(env) {
  const n = Number(String((env && env[DEEP_CAP_VAR]) || '').trim());
  return Number.isFinite(n) && n > 0 ? n : null;
}

function queryBreakdown(q, tenant, day) {
  return q`SELECT COALESCE(suite, 'unlabelled') AS meter, model_tier, COALESCE(SUM(usd_estimated), 0)::double precision AS usd
    FROM usage_events WHERE LOWER(account_key) = ${tenant} AND occurred_at >= ${day}
    GROUP BY 1, 2`;
}

function scopedReadSql(sql, tenant) {
  const wrapped = (strings, ...values) => withTenantQuery(sql, tenant, (tx) => tx(strings, ...values), { readOnly: true });
  if (typeof sql.transaction === 'function') wrapped.transaction = sql.transaction.bind(sql);
  return wrapped;
}

async function buildSpend({ sql, env = process.env, now = new Date(), requireRls = false } = {}, opts = {}) {
  const mustUseRls = requireRls === true || Boolean(opts && opts.requireRls === true);
  const tenant = normalizeTenantId(guard.SERVER_ACCOUNT_KEY);
  const useRls = mustUseRls || Boolean(sql && typeof sql.transaction === 'function');
  if (mustUseRls && (!sql || typeof sql.transaction !== 'function')) {
    throw new TenantScopeError('buildSpend with requireRls requires a SQL client exposing .transaction().');
  }
  const notChecked = [];
  const day = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())).toISOString();
  const verdict = await guard.checkServerSpend({ sql: useRls ? scopedReadSql(sql, tenant) : sql, now });
  const known = ['ok', 'daily-budget-reached', 'not-configured'];
  const today = known.includes(verdict.reason)
    ? { usd: round6(verdict.spentMicros / 1e6), capUsd: verdict.ceilingMicros == null ? null : verdict.ceilingMicros / 1e6 }
    : { usd: null, capUsd: verdict.ceilingMicros == null ? null : verdict.ceilingMicros / 1e6 };
  if (!known.includes(verdict.reason)) notChecked.push(`today's spend: ${verdict.reason}`);
  if (verdict.reason === 'not-configured') notChecked.push('daily ceiling not configured: capUsd is null');

  let byMeter = [];
  let deep = { usd: null, capUsd: deepCap(env) };
  try {
    await ledger.ensureSchema(sql);
    const rows = useRls
      ? await withTenantQuery(sql, tenant, (tx) => queryBreakdown(tx, tenant, day), { readOnly: true })
      : await queryBreakdown(sql, tenant, day);
    const perMeter = new Map();
    let deepUsd = 0;
    for (const r of rows || []) {
      perMeter.set(r.meter, (perMeter.get(r.meter) || 0) + Number(r.usd));
      if (r.model_tier === 'deep') deepUsd += Number(r.usd);
    }
    byMeter = [...perMeter].map(([meter, usd]) => ({ meter, usd: round6(usd) })).sort((a, b) => b.usd - a.usd);
    deep = { usd: round6(deepUsd), capUsd: deepCap(env) };
  } catch (err) {
    if (err instanceof TenantScopeError) throw err;
    notChecked.push(`spend breakdown: ${reasonOf(err)}`);
  }
  const body = { today, deep, byMeter };
  if (notChecked.length) body.notChecked = notChecked;
  return body;
}

module.exports = { buildSpend, deepCap, DEEP_CAP_VAR };
