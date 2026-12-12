'use strict';
/**
 * Pack access follows a subscription's lifecycle (GT-C.8). The one entry the Stripe webhook calls is syncPackAccess.
 *
 *   deleted, canceled, incomplete_expired  final revoke; any 'lapsed' reason is cleared so nothing restores later
 *   unpaid, paused, incomplete (or unknown) lapse: active rows are revoked with reason 'lapsed' (reversible)
 *   active, trialing                       restore only rows lapsed by THIS subscription (reason 'lapsed'), reason cleared
 *   past_due                               no change
 *
 * Rows are scoped by stripe_subscription_id, so one-time packs (bound to no subscription) and other subscriptions are
 * never touched; a row with a NULL reason (hand revoked, refund, dispute, every row older than migration 0027) never restores.
 * An unknown or missing status lapses (access is withdrawn, fail closed) but stays restorable: a value we do not understand
 * never destroys a row for good. Ordering: the webhook records the lifecycle row first (stripe-event-ledger.js recordLifecycle),
 * and a lapse or restore is guarded by that row's CURRENT status inside the same statement; every statement targets the
 * subscription's active and lapsed rows alike, so concurrent handlers queue on the row locks and the newest ledger status wins.
 * A restore of an add-on row (session id addon_<item id>) needs proof the item is still on the subscription: `itemIds`, the
 * ids in the event's items list; without them it stays lapsed. A checkout-origin row records no item id, so a removal of
 * one of those while lapsed cannot be seen from a webhook payload and the row is restored with the subscription.
 * Never calls Stripe. Returns true (applied or nothing to do) or false after a logged failure, which the webhook answers 500.
 */
const FINAL = new Set(['canceled', 'incomplete_expired']);
const RESTORE = new Set(['active', 'trialing']);
const prefix = (id) => (id ? `${id.slice(0, 12)}...` : null);

/** @param {{ subscriptionId: unknown, rawStatus: unknown, deleted?: boolean, itemIds?: unknown, sql: Function, log?: Pick<Console,'error'> }} a @returns {Promise<boolean>} */
async function syncPackAccess({ subscriptionId, rawStatus, deleted = false, itemIds, sql, log = console }) {
  if (typeof subscriptionId !== 'string' || !subscriptionId) return true;
  const raw = typeof rawStatus === 'string' ? rawStatus : '';
  try {
    if (deleted || FINAL.has(raw)) {
      await sql`UPDATE account_entitlements SET status = 'revoked', revoked_reason = NULL, revoked_at = COALESCE(revoked_at, NOW())
        WHERE stripe_subscription_id = ${subscriptionId} AND (status = 'active' OR (status = 'revoked' AND revoked_reason = 'lapsed'))`;
    } else if (RESTORE.has(raw)) {
      const items = JSON.stringify(Array.isArray(itemIds) ? itemIds.filter((i) => typeof i === 'string') : []);
      await sql`UPDATE account_entitlements SET status = 'active', revoked_reason = NULL, revoked_at = NULL
        WHERE stripe_subscription_id = ${subscriptionId}
          AND (status = 'active' OR (status = 'revoked' AND revoked_reason = 'lapsed'
               AND (left(stripe_session_id, 6) <> 'addon_' OR substr(stripe_session_id, 7) IN (SELECT jsonb_array_elements_text(${items}::jsonb)))))
          AND (SELECT status FROM stripe_subscription_lifecycle WHERE stripe_subscription_id = ${subscriptionId}) = 'active'`;
    } else if (raw !== 'past_due') {
      await sql`UPDATE account_entitlements SET status = 'revoked', revoked_reason = 'lapsed', revoked_at = COALESCE(revoked_at, NOW())
        WHERE stripe_subscription_id = ${subscriptionId} AND (status = 'active' OR (status = 'revoked' AND revoked_reason = 'lapsed'))
          AND (SELECT status FROM stripe_subscription_lifecycle WHERE stripe_subscription_id = ${subscriptionId}) IS DISTINCT FROM 'active'`;
    }
    return true;
  } catch (err) {
    log.error('[pack-lapse] sync failed', { subPrefix: prefix(subscriptionId), status: raw || null, error: err instanceof Error ? err.message : 'unknown' });
    return false;
  }
}

module.exports = { syncPackAccess };
