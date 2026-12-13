'use strict';
/**
 * Period-end cancellation policy & account status helpers (GT-C.12).
 * Pure portal-config validator (PASSED/BLOCKED/NOT_CHECKED), period-end state evaluator
 * (handles DB rows, classic subscriptions, and 2025-03-31.basil item-level current_period_end),
 * and tenant-scoped active-subscription status loader for /account.
 */
const { withTenantTransaction } = require('./tenant-rls.js');

const PRODUCT_LABELS = { continuous: 'Continuous', mcp: 'MCP', 'no-slop-gate': 'No-Slop Gate', packs: 'Packs' };

function toIsoTimestamp(v) {
  if (v == null || v === '') return null;
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v.toISOString();
  if (typeof v === 'number' && Number.isFinite(v) && v > 0) {
    const d = new Date(v > 1e11 ? v : v * 1000);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }
  if (typeof v === 'string') { const d = new Date(v); return Number.isNaN(d.getTime()) ? null : d.toISOString(); }
  return null;
}

function extractPeriodEndIso(sub) {
  if (!sub || typeof sub !== 'object') return null;
  const direct = toIsoTimestamp(sub.cancel_at) || toIsoTimestamp(sub.cancelAt)
    || toIsoTimestamp(sub.current_period_end) || toIsoTimestamp(sub.currentPeriodEnd);
  if (direct) return direct;
  const items = sub.items && Array.isArray(sub.items.data) ? sub.items.data : [];
  let maxUnix = 0;
  for (const item of items) {
    const end = item && typeof item.current_period_end === 'number' ? item.current_period_end : 0;
    if (Number.isFinite(end) && end > maxUnix) maxUnix = end;
  }
  return maxUnix > 0 ? toIsoTimestamp(maxUnix) : null;
}

function verifyPortalCancelConfig(input) {
  const list = Array.isArray(input) ? input : (input && Array.isArray(input.data) ? input.data : null);
  if (!list) return { state: 'NOT_CHECKED', ok: false, reason: 'missing_configurations', configId: null, mode: null, prorationBehavior: null };
  const def = list.find((c) => c && typeof c === 'object' && c.is_default === true && c.active !== false);
  if (!def) return { state: 'BLOCKED', ok: false, reason: 'no_active_default_configuration', configId: null, mode: null, prorationBehavior: null };
  const configId = typeof def.id === 'string' ? def.id : null;
  const sc = def.features && typeof def.features === 'object' ? def.features.subscription_cancel : null;
  const mode = sc && typeof sc.mode === 'string' ? sc.mode : null;
  const prorationBehavior = sc && typeof sc.proration_behavior === 'string' ? sc.proration_behavior : null;
  if (!sc || sc.enabled !== true) return { state: 'BLOCKED', ok: false, reason: 'subscription_cancel_disabled', configId, mode, prorationBehavior };
  if (mode !== 'at_period_end') return { state: 'BLOCKED', ok: false, reason: 'cancel_mode_not_at_period_end', configId, mode, prorationBehavior };
  return { state: 'PASSED', ok: true, reason: 'at_period_end_enforced', configId, mode, prorationBehavior };
}

function evaluatePeriodEndState(sub) {
  const raw = sub && typeof sub.status === 'string' ? sub.status.trim().toLowerCase() : 'unknown';
  const periodEndIso = extractPeriodEndIso(sub);
  const periodEndDate = periodEndIso ? periodEndIso.slice(0, 10) : null;
  const scheduled = Boolean(sub && (sub.cancel_at_period_end === true || sub.cancelAtPeriodEnd === true));
  if (raw === 'canceled' || raw === 'incomplete_expired') {
    return { status: 'canceled', entitled: false, cancelAtPeriodEnd: false, periodEndIso, periodEndDate, statusLabel: 'Canceled' };
  }
  if (raw === 'active' || raw === 'trialing') {
    const statusLabel = scheduled
      ? (periodEndDate ? `Cancels on ${periodEndDate} (active until period end)` : 'Cancels at period end (active until period end)')
      : (periodEndDate ? `Active (current period ends ${periodEndDate})` : 'Active');
    return { status: 'active', entitled: true, cancelAtPeriodEnd: scheduled, periodEndIso, periodEndDate, statusLabel };
  }
  if (raw === 'past_due') return { status: 'past_due', entitled: false, cancelAtPeriodEnd: scheduled, periodEndIso, periodEndDate, statusLabel: 'Payment past due' };
  return { status: raw || 'unknown', entitled: false, cancelAtPeriodEnd: false, periodEndIso, periodEndDate, statusLabel: 'Inactive' };
}

async function loadAccountCancelStatus(sql, email) {
  const e = String(email || '').trim().toLowerCase();
  if (!sql || typeof sql !== 'function' || !e) return { state: 'error', items: [] };
  try {
    const [continuous, mcp] = await withTenantTransaction(sql, e, (tx) => [
      tx`SELECT status, current_period_end FROM continuous_subscriptions WHERE LOWER(customer_email) = ${e} AND status = 'active' ORDER BY updated_at DESC`,
      tx`SELECT status FROM mcp_subscriptions WHERE LOWER(customer_email) = ${e} AND status = 'active' ORDER BY updated_at DESC`,
    ]);
    const rows = [
      ...(continuous || []).map((r) => ({ product: 'continuous', status: r.status, currentPeriodEnd: r.current_period_end || null })),
      ...(mcp || []).map((r) => ({ product: 'mcp', status: r.status, currentPeriodEnd: null })),
    ];
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      for (const r of await require('./no-slop-gate-store.js').describeByEmail(sql, e)) {
        if (r.status === 'active') rows.push({ product: 'no-slop-gate', status: r.status, currentPeriodEnd: null });
      }
    } catch { /* error-ok — optional store behind migration */ }
    try {
      const [packs] = await withTenantTransaction(sql, e, (tx) => [
        tx`SELECT DISTINCT stripe_subscription_id FROM account_entitlements WHERE LOWER(customer_email) = ${e} AND status = 'active' AND stripe_subscription_id IS NOT NULL`,
      ]);
      for (const _r of packs || []) rows.push({ product: 'packs', status: 'active', currentPeriodEnd: null });
    } catch (err) {
      if (!err || (err.code !== '42P01' && err.code !== '42703')) throw err;
    }
    return { state: 'ok', items: rows.map((r) => ({ product: r.product, productLabel: PRODUCT_LABELS[r.product] || r.product, ...evaluatePeriodEndState(r) })) };
  } catch { /* error-ok — reported honestly as state:'error' */
    return { state: 'error', items: [] };
  }
}

module.exports = { PRODUCT_LABELS, extractPeriodEndIso, verifyPortalCancelConfig, evaluatePeriodEndState, loadAccountCancelStatus };
