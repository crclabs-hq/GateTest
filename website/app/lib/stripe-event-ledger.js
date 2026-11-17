'use strict';
/**
 * Stripe webhook event ledger (migration 0004): process each event id at most once, and never
 * let an older lifecycle event overwrite a newer one. The caller injects the tagged-template
 * `sql`; the tables are owned by website/migrations/schema (a database behind it throws
 * schema_not_checked, which the route answers 503 so Stripe retries).
 *
 * The Neon HTTP driver cannot hold an interactive transaction across the effect, so atomicity
 * comes from a claim state machine (processing -> done | failed) plus effects that are
 * idempotent on their own keys (the MCP upsert keeps the stored key). A crashed handler leaves
 * `processing`; the lease below lets the next retry take it over.
 */
const { assertSchema } = require('./migrate/require-schema');

const SCHEMA_VERSION = 4;
const LEASE_SECONDS = 60;

/** @returns {Promise<'claimed'|'duplicate'|'in_progress'>} */
async function claimEvent(sql, { eventId, type }) {
  if (!eventId) throw new Error('eventId is required');
  await assertSchema(SCHEMA_VERSION);
  const rows = await sql`INSERT INTO stripe_events (event_id, event_type)
    VALUES (${eventId}, ${type || 'unknown'})
    ON CONFLICT (event_id) DO UPDATE SET
      attempts = stripe_events.attempts + 1, status = 'processing', claimed_at = NOW()
    WHERE stripe_events.status = 'failed'
       OR (stripe_events.status = 'processing' AND stripe_events.claimed_at < NOW() - make_interval(secs => ${LEASE_SECONDS}))
    RETURNING event_id`;
  if (rows && rows[0]) return 'claimed';
  const cur = await sql`SELECT status FROM stripe_events WHERE event_id = ${eventId}`;
  return cur && cur[0] && cur[0].status === 'done' ? 'duplicate' : 'in_progress';
}

async function finishEvent(sql, eventId, ok) {
  await sql`UPDATE stripe_events
    SET status = ${ok ? 'done' : 'failed'}, processed_at = ${ok ? new Date().toISOString() : null}
    WHERE event_id = ${eventId}`;
}

/**
 * Record a lifecycle event if it is not older than what is stored. Same second re-applies
 * (a retry after a failed store sync; Stripe timestamps are whole seconds) except that a stored
 * 'canceled' is terminal within that second: only another cancel replaces it.
 * @returns {Promise<boolean>} true when the caller should apply it to the stores
 */
async function recordLifecycle(sql, { subscriptionId, status, at }) {
  await assertSchema(SCHEMA_VERSION);
  const rows = await sql`INSERT INTO stripe_subscription_lifecycle (stripe_subscription_id, status, last_event_at)
    VALUES (${subscriptionId}, ${status}, ${at})
    ON CONFLICT (stripe_subscription_id) DO UPDATE SET
      status = EXCLUDED.status, last_event_at = EXCLUDED.last_event_at, updated_at = NOW()
    WHERE stripe_subscription_lifecycle.last_event_at < EXCLUDED.last_event_at
       OR (stripe_subscription_lifecycle.last_event_at = EXCLUDED.last_event_at
           AND (stripe_subscription_lifecycle.status <> 'canceled' OR EXCLUDED.status = 'canceled'))
    RETURNING stripe_subscription_id`;
  return Boolean(rows && rows[0]);
}

/** @returns {Promise<{status: string, lastEventAt: number} | null>} */
async function lifecycleOf(sql, subscriptionId) {
  await assertSchema(SCHEMA_VERSION);
  const rows = await sql`SELECT status, last_event_at FROM stripe_subscription_lifecycle
    WHERE stripe_subscription_id = ${subscriptionId}`;
  return rows && rows[0] ? { status: rows[0].status, lastEventAt: Number(rows[0].last_event_at) } : null;
}

module.exports = { claimEvent, finishEvent, recordLifecycle, lifecycleOf, SCHEMA_VERSION, LEASE_SECONDS };
