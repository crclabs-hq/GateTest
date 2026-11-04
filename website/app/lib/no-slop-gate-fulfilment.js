'use strict';
/**
 * Fulfilment of a paid No-Slop Gate checkout (called by the Stripe webhook on
 * checkout.session.completed when metadata.product is 'no-slop-gate'):
 * create the subscription row, issue the key, e-mail it.
 *
 * Idempotent on the Stripe subscription id, as the MCP and Continuous
 * branches are: Stripe retries the same event, and a retry after delivery
 * changes nothing. Until the key has been e-mailed the answer is a 500 so
 * Stripe retries; the key is the entitlement and only the e-mail carries it.
 *
 * Returns { status, body } for the route to send; never throws.
 */

const store = require('./no-slop-gate-store');
const { sendNoSlopKeyEmail } = require('./no-slop-gate-mailer');
const { NO_SLOP_GATE_PRODUCT } = require('./no-slop-gate-product');

function sessionEmail(session) {
  if (typeof session.customer_email === 'string' && session.customer_email) return session.customer_email;
  const details = session.customer_details;
  if (details && typeof details === 'object' && typeof details.email === 'string' && details.email) return details.email;
  return null;
}

function prefixOf(id) {
  return typeof id === 'string' && id ? `${id.slice(0, 12)}...` : null;
}

/** True when this completed session is a No-Slop Gate purchase. */
function isNoSlopSession(session) {
  const meta = session && session.metadata;
  return Boolean(meta && typeof meta === 'object' && meta.product === NO_SLOP_GATE_PRODUCT);
}

/**
 * @param {{ session: Record<string, any>, sql: Function, log?: Pick<Console,'error'>, sendEmail?: Function }} args
 * @returns {Promise<{ status: number, body: Record<string, unknown> }>}
 */
async function fulfilNoSlopCheckout({ session, sql, log = console, sendEmail = sendNoSlopKeyEmail }) {
  const subscriptionId = typeof session.subscription === 'string' ? session.subscription : '';
  if (!subscriptionId) {
    log.error('[no-slop-gate] session has no subscription id', { sessionPrefix: prefixOf(session.id) });
    return { status: 200, body: { received: true, note: 'missing_subscription_id' } };
  }
  const ownerScope = store.normalizeOwnerScope(String((session.metadata || {}).owner || ''));
  if (!ownerScope) {
    log.error('[no-slop-gate] session metadata has no valid owner', { subPrefix: prefixOf(subscriptionId) });
    return { status: 200, body: { received: true, note: 'missing_owner' } };
  }
  const email = sessionEmail(session);
  const apiKey = store.generateApiKey();

  let row;
  try {
    row = await store.upsertSubscription(sql, {
      stripeSubscriptionId: subscriptionId,
      stripeCustomerId: typeof session.customer === 'string' ? session.customer : null,
      ownerScope,
      email,
      apiKey,
      status: 'active',
    });
  } catch (err) {
    log.error('[no-slop-gate] subscription record write failed', { subPrefix: prefixOf(subscriptionId), error: err instanceof Error ? err.message : 'unknown' });
    return { status: 500, body: { error: 'persist_failed' } };
  }
  if (!row) return { status: 500, body: { error: 'persist_failed' } };
  if (row.keyEmailedAt) return { status: 200, body: { received: true, subscription: true, product: NO_SLOP_GATE_PRODUCT, note: 'already_delivered' } };
  if (!row.keyIsCurrent) return { status: 200, body: { received: true, subscription: true, product: NO_SLOP_GATE_PRODUCT, note: 'superseded' } };

  if (!email) {
    log.error('[no-slop-gate] session has no customer email: the key cannot be delivered', { subPrefix: prefixOf(subscriptionId) });
    return { status: 200, body: { received: true, note: 'key_not_delivered_no_email' } };
  }
  const sent = await sendEmail({ to: email, apiKey, owner: ownerScope });
  if (!sent || !sent.ok) {
    log.error('[no-slop-gate] key e-mail failed: not acking so Stripe retries', { subPrefix: prefixOf(subscriptionId), error: sent && sent.error });
    return { status: 500, body: { error: 'key_email_failed' } };
  }
  try {
    await store.markKeyEmailed(sql, subscriptionId);
  } catch (err) {
    log.error('[no-slop-gate] could not record key delivery', { subPrefix: prefixOf(subscriptionId), error: err instanceof Error ? err.message : 'unknown' });
  }
  return { status: 200, body: { received: true, subscription: true, product: NO_SLOP_GATE_PRODUCT } };
}

module.exports = { fulfilNoSlopCheckout, isNoSlopSession };
