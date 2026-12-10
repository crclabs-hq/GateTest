'use strict';
/**
 * Notify-me store — email capture for not-yet-launched features
 * (first consumer: the "Penetration Testing — coming soon" section,
 * Craig 2026-07-14).
 *
 *   notify_signups(
 *     id         BIGSERIAL PRIMARY KEY,
 *     email      TEXT NOT NULL,
 *     topic      TEXT NOT NULL,            -- e.g. 'pentest'
 *     created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
 *     UNIQUE (email, topic)
 *   )
 *
 * Same conventions as mcp-subscription-store.js: the caller injects the
 * Neon tagged-template `sql` so unit tests run against a recorder. Every
 * helper is serverless-safe (single queries, no state).
 */

const { assertSchema } = require('./migrate/require-schema');

/**
 * Topics we accept signups for. Add here when a new waitlist opens — and
 * only once removeSignup and the admin removal route can take its rows out
 * again (onboarding audit 05-synthesis.md §7 PR 9; tests/notify-store.test.js
 * "no topic collects an email it cannot remove").
 *   pentest  — the penetration-testing waitlist (no page posts it today)
 *   gluecron — /connect/gluecron, the Gluecron door (not open yet)
 *   exploit-proof, detonation, server-shield, threat-intel, assurance-modes —
 *     the five other items on /coming, one list each (ids equal the page anchors)
 */
const VALID_TOPICS = new Set([
  'pentest',
  'gluecron',
  'exploit-proof',
  'detonation',
  'server-shield',
  'threat-intel',
  'assurance-modes',
]);

const MAX_EMAIL_LENGTH = 254; // RFC 5321 upper bound

/**
 * Minimal, strict-enough email shape check: one @, no whitespace,
 * a dot in the domain. Deliverability is confirmed by the launch
 * email itself — this only keeps garbage out of the table.
 */
function isValidEmail(email) {
  if (typeof email !== 'string') return false;
  const trimmed = email.trim();
  if (!trimmed || trimmed.length > MAX_EMAIL_LENGTH) return false;
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(trimmed);
}

function normalizeEmail(email) {
  return String(email).trim().toLowerCase();
}

/** The table is owned by website/migrations/schema (ADR-003); a database behind it throws schema_not_checked. */
async function ensureSchema() {
  await assertSchema(1);
}

/**
 * Record a signup. Idempotent on (email, topic) — signing up twice is a
 * no-op, never an error. Returns { ok, alreadySignedUp } or throws on
 * invalid input (callers validate first; this is the backstop).
 */
async function addSignup(sql, opts) {
  const { email, topic } = opts || {};
  if (!sql || typeof sql !== 'function') throw new Error('sql is required');
  if (!isValidEmail(email)) throw new Error('invalid email');
  if (!VALID_TOPICS.has(topic)) throw new Error(`invalid topic: ${topic}`);
  await ensureSchema(sql);
  const rows = await sql`INSERT INTO notify_signups (email, topic)
    VALUES (${normalizeEmail(email)}, ${topic})
    ON CONFLICT (email, topic) DO NOTHING
    RETURNING id`;
  return { ok: true, alreadySignedUp: !(rows && rows[0]) };
}

/** All signups for a topic, oldest first — for the launch-day export. */
async function listSignups(sql, topic) {
  if (!sql || typeof sql !== 'function') throw new Error('sql is required');
  if (!VALID_TOPICS.has(topic)) throw new Error(`invalid topic: ${topic}`);
  await ensureSchema(sql);
  const rows = await sql`SELECT email, created_at FROM notify_signups
    WHERE topic = ${topic}
    ORDER BY created_at ASC`;
  return rows || [];
}

/**
 * Delete one signup — how a "reply to remove" is honoured (the line under
 * the /connect/gluecron form promises it). Returns { ok, removed }; removed
 * is false when no row matched, so a removal of an address that was never
 * stored is reported as exactly that, not as a success. Throws on invalid
 * input before any query, like addSignup.
 */
async function removeSignup(sql, opts) {
  const { email, topic } = opts || {};
  if (!sql || typeof sql !== 'function') throw new Error('sql is required');
  if (!isValidEmail(email)) throw new Error('invalid email');
  if (!VALID_TOPICS.has(topic)) throw new Error(`invalid topic: ${topic}`);
  await ensureSchema(sql);
  const rows = await sql`DELETE FROM notify_signups
    WHERE email = ${normalizeEmail(email)} AND topic = ${topic}
    RETURNING id`;
  return { ok: true, removed: Boolean(rows && rows[0]) };
}

/**
 * Digest delivery ledger (GT-C.27): one `digest_deliveries` row per (destination, window)
 * (website/migrations/schema, ADR-003). Claiming is the INSERT, so two workers or a retried
 * tick never send twice. Returns { claimed }; false means the window is already claimed.
 */
async function claimDigestWindow(sql, opts) {
  const { destinationId, windowStart, eventCount } = opts || {};
  if (!sql || typeof sql !== 'function') throw new Error('sql is required');
  if (!destinationId || typeof destinationId !== 'string') throw new Error('destinationId is required');
  const when = new Date(windowStart);
  if (Number.isNaN(when.getTime())) throw new Error('invalid windowStart');
  const rows = await sql`INSERT INTO digest_deliveries (destination_id, window_start, event_count)
    VALUES (${destinationId}, ${when.toISOString()}, ${Number(eventCount) || 0})
    ON CONFLICT (destination_id, window_start) DO NOTHING
    RETURNING destination_id`;
  return { claimed: Boolean(rows && rows[0]) };
}

/** Release a claim after a failed post so the next tick retries the window. */
async function releaseDigestWindow(sql, opts) {
  const { destinationId, windowStart } = opts || {};
  await sql`DELETE FROM digest_deliveries
    WHERE destination_id = ${destinationId} AND window_start = ${new Date(windowStart).toISOString()}`;
}

module.exports = {
  claimDigestWindow,
  releaseDigestWindow,
  VALID_TOPICS,
  isValidEmail,
  normalizeEmail,
  ensureSchema,
  addSignup,
  removeSignup,
  listSignups,
};
