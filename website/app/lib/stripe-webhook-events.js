'use strict';
/**
 * Stripe webhook billing-failure events (GT-C.5): invoice.payment_failed and
 * charge.dispute.created. The route's event ledger (stripe-event-ledger.js, claimEvent) already
 * guarantees each event id is processed once; the effects here are also idempotent on their own
 * keys (lifecycle ordering, absolute status writes), so a lease takeover re-run is harmless.
 * The seven handled types: checkout.session.completed, checkout.session.async_payment_succeeded,
 * checkout.session.async_payment_failed, customer.subscription.updated,
 * customer.subscription.deleted (all in route.ts), and the two below.
 */
const BILLING_EVENT_TYPES = Object.freeze(['invoice.payment_failed', 'charge.dispute.created']);

function str(v) { return typeof v === 'string' ? v : ''; }
function prefix(id) { return id ? id.slice(0, 12) + '...' : null; }

/** The subscription an invoice belongs to: classic `subscription`, or the newer parent block. */
function invoiceSubscriptionId(invoice) {
  const direct = invoice.subscription;
  if (typeof direct === 'string') return direct;
  if (direct && typeof direct === 'object' && typeof direct.id === 'string') return direct.id;
  const parent = invoice.parent && invoice.parent.subscription_details;
  return parent ? str(parent.subscription) : '';
}

const LIFECYCLE_TYPES = Object.freeze(['customer.subscription.updated', 'customer.subscription.deleted']);
const ok = (body) => ({ handled: true, status: 200, body: { received: true, ...body } });

/** The subscription stores a status change must reach (each no-ops on a foreign subscription id). */
function defaultSetters() {
  return {
    continuous: require('./continuous-subscription-store').setSubscriptionStatus,
    mcp: require('./mcp-subscription-store').setMcpSubscriptionStatus,
    noSlop: require('./no-slop-gate-store').setSubscriptionStatus,
    syncPacks: require('./pack-lapse').syncPackAccess,
  };
}

/**
 * Lifecycle ordering first (an event older than the newest recorded is ignored), then the three
 * stores. Continuous and MCP failures are logged (the next event re-syncs); a No-Slop failure is a
 * 500 so Stripe retries: an unrecorded cancellation must not leave a key active.
 */
async function applyStatus({ ledger, sql, setters, log }, event, subId, status, pack) {
  const at = typeof event.created === 'number' ? event.created : Math.floor(Date.now() / 1000);
  const fresh = await ledger.recordLifecycle(sql, { subscriptionId: subId, status, at });
  if (!fresh) {
    log.warn('[GateTest] stale subscription lifecycle event ignored', { type: event.type, subPrefix: prefix(subId) });
    return ok({ note: 'stale_lifecycle_event' });
  }
  const meta = { subPrefix: prefix(subId), status };
  try { await setters.continuous(sql, subId, status); } catch (err) {
    log.error('[GateTest] continuous subscription status sync failed', { ...meta, error: err instanceof Error ? err.message : 'unknown' });
  }
  try { await setters.mcp(sql, subId, status); } catch { /* error-ok: no matching MCP row is expected */ }
  try { await setters.noSlop(sql, subId, status); } catch (err) {
    log.error('[GateTest] no-slop-gate subscription status sync failed', { ...meta, error: err instanceof Error ? err.message : 'unknown' });
    return { handled: true, status: 500, body: { error: 'status_sync_failed' } };
  }
  // Packs need Stripe's own status, not the three-value one above: unpaid lapses (restorable), canceled is final (pack-lapse.js).
  if (pack && setters.syncPacks && !(await setters.syncPacks({ subscriptionId: subId, rawStatus: pack.raw, deleted: pack.deleted, itemIds: pack.items, sql, log }))) {
    return { handled: true, status: 500, body: { error: 'entitlement_sync_failed' } };
  }
  return null;
}

/**
 * deps: { ledger: {recordLifecycle}, sql, setters?: {continuous, mcp, noSlop, syncPacks}, log }
 * @returns {Promise<{handled: boolean, status?: number, body?: object}>} handled=false for a type that is not ours.
 */
async function handleBillingEvent(event, deps) {
  const type = event && event.type;
  if (!LIFECYCLE_TYPES.includes(type) && !BILLING_EVENT_TYPES.includes(type)) return { handled: false };
  const d = { ...deps, setters: deps.setters || defaultSetters() };
  const obj = (event.data && event.data.object) || {};
  if (type === 'charge.dispute.created') return disputeCreated(event, obj, d);
  let subId; let status; let pack; // a failed invoice alone never changes pack access
  if (type === 'invoice.payment_failed') {
    subId = invoiceSubscriptionId(obj); status = 'past_due';
    if (!subId) return ok({ note: 'invoice_without_subscription' }); // one-time invoice: nothing to suspend
  } else {
    subId = str(obj.id);
    const raw = str(obj.status);
    status = type === 'customer.subscription.deleted' ? 'canceled'
      : raw === 'active' || raw === 'trialing' ? 'active' : raw === 'past_due' ? 'past_due' : 'canceled';
    if (!subId) return ok({});
    pack = { raw, deleted: type === 'customer.subscription.deleted',
      items: Array.isArray(obj.items && obj.items.data) ? obj.items.data.map((i) => str(i && i.id)) : undefined };
  }
  return (await applyStatus(d, event, subId, status, pack)) || ok({});
}

function disputeCreated(event, dispute, { log }) {
  // A dispute is evidence-driven and answered by a person in the Stripe Dashboard; the code's
  // job is to make it impossible to miss. It is ledgered once (the route claim) and logged at error level.
  log.error('[GateTest] charge.dispute.created: respond in the Stripe Dashboard before the evidence deadline', {
    eventPrefix: prefix(str(event.id)),
    disputePrefix: prefix(str(dispute.id)),
    chargePrefix: prefix(str(dispute.charge)),
    reason: str(dispute.reason),
    amount: typeof dispute.amount === 'number' ? dispute.amount : null,
    currency: str(dispute.currency),
    dueBy: dispute.evidence_details && typeof dispute.evidence_details.due_by === 'number' ? dispute.evidence_details.due_by : null,
  });
  return ok({});
}

module.exports = { LIFECYCLE_TYPES, BILLING_EVENT_TYPES, handleBillingEvent, invoiceSubscriptionId };
