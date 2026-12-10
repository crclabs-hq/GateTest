'use strict';

/**
 * Self-serve cancel (GT-C.12): set cancel_at_period_end on every active paid
 * subscription the verified account owns. Access continues to the period end;
 * nothing local is changed here: Stripe's customer.subscription.updated/deleted
 * webhooks sync the store status when the period actually ends. No price changes.
 *
 * Tenant-scoped: subscriptions are found by the verified e-mail only (RLS tenant
 * plus an explicit LOWER(email) filter); the Stripe id is never taken from the request.
 */

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { withTenantTransaction } = require('../../../lib/tenant-rls.js');

const SUB_ID_RE = /^sub_[A-Za-z0-9]{6,120}$/;

/** Active, Stripe-backed subscriptions this e-mail owns: [{ product, id }]. */
async function findCancellable(sql, email) {
  const e = String(email || '').trim().toLowerCase();
  if (!e) throw new Error('a verified account e-mail is required');
  const [continuous, mcp] = await withTenantTransaction(sql, e, (tx) => [
    tx`SELECT stripe_subscription_id FROM continuous_subscriptions
       WHERE LOWER(customer_email) = ${e} AND status = 'active'`,
    tx`SELECT stripe_subscription_id FROM mcp_subscriptions
       WHERE LOWER(customer_email) = ${e} AND status = 'active'`,
  ]);
  const found = [
    ...(continuous || []).map((r) => ({ product: 'continuous', id: r.stripe_subscription_id })),
    ...(mcp || []).map((r) => ({ product: 'mcp', id: r.stripe_subscription_id })),
  ];
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const noSlop = require('../../../lib/no-slop-gate-store.js');
    for (const r of await noSlop.describeByEmail(sql, e)) {
      if (r.status === 'active') found.push({ product: 'no-slop-gate', id: r.stripeSubscriptionId });
    }
  } catch { /* error-ok — the store's table is absent or behind its migration: nothing to cancel there */ }
  const seen = new Set();
  return found.filter((s) => {
    if (!SUB_ID_RE.test(String(s.id || '')) || seen.has(s.id)) return false; // complimentary:<uuid> rows have no Stripe subscription
    seen.add(s.id);
    return true;
  });
}

/**
 * @param {Function} stripeRequestFn (method, path, formBody) => Promise<object>
 * @returns {Promise<{state:'none'|'cancelling'|'partial'|'failed', subscriptions:object[]}>}
 */
async function cancelAtPeriodEnd(sql, email, stripeRequestFn) {
  const subs = await findCancellable(sql, email);
  if (subs.length === 0) return { state: 'none', subscriptions: [] };
  const out = [];
  for (const s of subs) {
    try {
      const body = new URLSearchParams({ cancel_at_period_end: 'true' }).toString();
      const res = await stripeRequestFn('POST', `/v1/subscriptions/${encodeURIComponent(s.id)}`, body);
      const ok = Boolean(res && res.cancel_at_period_end === true);
      out.push({
        product: s.product, id: s.id, ok,
        accessUntil: res && Number.isFinite(res.current_period_end) ? new Date(res.current_period_end * 1000).toISOString() : null,
        error: ok ? undefined : 'Stripe did not confirm cancel_at_period_end',
      });
    } catch (err) {
      out.push({ product: s.product, id: s.id, ok: false, accessUntil: null, error: 'Stripe request failed' });
      void err;
    }
  }
  const okCount = out.filter((o) => o.ok).length;
  return { state: okCount === out.length ? 'cancelling' : okCount === 0 ? 'failed' : 'partial', subscriptions: out };
}

module.exports = { SUB_ID_RE, findCancellable, cancelAtPeriodEnd };
