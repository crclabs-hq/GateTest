'use strict';
/**
 * Support store — conversations, messages, durable caps and the model
 * control, in the existing Neon Postgres (no new service).
 *
 *   support_conversations  one row per conversation (web or e-mail)
 *   support_messages       the turns, server-side — the ONLY history the
 *                          engine is ever given (a client's copy is never
 *                          trusted: it could forge assistant turns)
 *   support_ip_calls       model calls per client-IP key per UTC day
 *   support_rate_hits      messages per client-IP key per minute (the chat's
 *                          message rate limit, replacing the in-memory one)
 *   support_spend_day      per UTC day: worst cases HELD by in-flight calls
 *                          and actual cost BOOKED by finished ones
 *   support_controls       'model' = 'on' | anything else (default OFF)
 *
 * Every cap is enforced by ONE conditional statement that both tests and
 * takes the slot (`UPDATE … WHERE n < cap RETURNING`, `INSERT … ON CONFLICT
 * DO UPDATE … WHERE … RETURNING`). Postgres serialises writers to the same
 * row and re-checks the WHERE on the row they wait for, so two concurrent
 * requests can never both take the last slot — the race the in-memory
 * limiter and a read-then-write check both have. The daily USD cap works
 * the same way on the day's support_spend_day row: a call holds its priced
 * worst case before it is sent; when it finishes, settle() converts the
 * hold into the booked actual. The cap check is
 *     GREATEST(ledger spend, booked) + held + this worst case <= cap
 * in one statement, so the ledger (usage_events, where /admin/support reads
 * cost from) and in-flight calls are both counted and nothing is counted as
 * free. A hold that is never settled (a crashed process) keeps today's cap
 * tighter and lapses with the day — it can only ever err toward spending
 * less.
 *
 * Identity: a conversation started by a signed-in customer carries
 * `owner_key` (usage-ledger accountKeyForEmail of the SESSION's e-mail,
 * never an e-mail typed into the chat). It can only be continued, rated or
 * read by a request with the same owner key. An anonymous conversation is
 * reachable only through its id, a 128-bit random value the client holds.
 *
 * Retention is Craig's decision, not this module's: GATETEST_SUPPORT_
 * RETENTION_DAYS sets how long a conversation is kept after its last
 * activity. Unset, nothing is ever deleted. purgeExpiredConversations() is
 * the one deletion path, and NOTHING calls it yet — no deletion job is
 * armed until the window is chosen (tests/support-store.test.js pins both).
 *
 * Conventions: the caller injects the tagged-template `sql`; no state is
 * held between requests (Forbidden #2).
 */

const crypto = require('node:crypto');
const { accountKeyForEmail } = require('../usage-ledger');
const { redactCardData } = require('../feedback-redact');
const { REASON_CONVERSATION_CAP, REASON_IP_CAP, REASON_DAILY_CAP, REASON_ESCALATION_CAP, REASON_ESCALATION_IP_CAP } = require('./budget');

const CHANNELS = Object.freeze(['web', 'email']);
const TICKET_STATUSES = Object.freeze(['none', 'filing', 'filed', 'failed']);
const RATINGS = Object.freeze(['up', 'down']);
const CONTROL_MODEL = 'model';

/** Turns of history the engine is given; model.js clips further. */
const HISTORY_LIMIT = 16;
const MAX_STORED_MESSAGE_CHARS = 4000;
const CONVERSATION_ID_RE = /^sc_[A-Za-z0-9_-]{22}$/;
const RETENTION_ENV = 'GATETEST_SUPPORT_RETENTION_DAYS';

function dayOf(now) {
  return new Date(now).toISOString().slice(0, 10);
}

function minuteOf(now) {
  const d = new Date(now);
  d.setUTCSeconds(0, 0);
  return d.toISOString();
}

/** A new conversation id: `sc_` + 128 random bits, base64url. */
function newConversationId() {
  return `sc_${crypto.randomBytes(16).toString('base64url')}`;
}

function isConversationId(id) {
  return typeof id === 'string' && CONVERSATION_ID_RE.test(id);
}

/** The owner key for a SESSION e-mail; null for anonymous. */
function ownerKeyFor(sessionEmail) {
  return sessionEmail ? accountKeyForEmail(sessionEmail) : null;
}

async function ensureSupportSchema(sql) {
  await sql`CREATE TABLE IF NOT EXISTS support_conversations (
    id TEXT PRIMARY KEY,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    channel TEXT NOT NULL,
    owner_key TEXT,
    contact_email TEXT,
    ip_key TEXT,
    model_calls INTEGER NOT NULL DEFAULT 0,
    last_state TEXT,
    handoff_reason TEXT,
    ticket_status TEXT NOT NULL DEFAULT 'none',
    ticket_at TIMESTAMPTZ,
    ticket_ref TEXT,
    rating TEXT,
    rated_at TIMESTAMPTZ
  )`;
  await sql`CREATE INDEX IF NOT EXISTS idx_support_conversations_created ON support_conversations (created_at DESC)`;
  await sql`CREATE TABLE IF NOT EXISTS support_messages (
    id BIGSERIAL PRIMARY KEY,
    conversation_id TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    role TEXT NOT NULL,
    content TEXT NOT NULL,
    state TEXT,
    model_state TEXT,
    citations TEXT
  )`;
  await sql`CREATE INDEX IF NOT EXISTS idx_support_messages_conversation ON support_messages (conversation_id, id)`;
  await sql`CREATE TABLE IF NOT EXISTS support_ip_calls (
    ip_key TEXT NOT NULL,
    day DATE NOT NULL,
    calls INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (ip_key, day)
  )`;
  // Escalation-tier calls, counted beside all calls (budget.js sub-caps).
  await sql`ALTER TABLE support_conversations ADD COLUMN IF NOT EXISTS escalations INTEGER NOT NULL DEFAULT 0`;
  await sql`ALTER TABLE support_ip_calls ADD COLUMN IF NOT EXISTS escalations INTEGER NOT NULL DEFAULT 0`;
  // Tickets per UTC day: one row per client key plus the 'global' row.
  await sql`CREATE TABLE IF NOT EXISTS support_ticket_day (
    scope TEXT NOT NULL,
    day DATE NOT NULL,
    n INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (scope, day)
  )`;
  await sql`CREATE TABLE IF NOT EXISTS support_rate_hits (
    ip_key TEXT NOT NULL,
    window_start TIMESTAMPTZ NOT NULL,
    hits INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (ip_key, window_start)
  )`;
  await sql`CREATE TABLE IF NOT EXISTS support_spend_day (
    day DATE PRIMARY KEY,
    held_micros BIGINT NOT NULL DEFAULT 0,
    booked_micros BIGINT NOT NULL DEFAULT 0
  )`;
  await sql`CREATE TABLE IF NOT EXISTS support_controls (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_by TEXT
  )`;
}

// ── conversations ──────────────────────────────────────────────────────────

/**
 * @param {Function} sql
 * @param {{ channel: 'web'|'email', ownerKey?: string|null, contactEmail?: string|null, ipKey?: string|null, now?: Date }} c
 * @returns {Promise<string>} the new conversation id
 */
async function createConversation(sql, { channel, ownerKey = null, contactEmail = null, ipKey = null, now = new Date() }) {
  if (!CHANNELS.includes(channel)) throw new Error(`support store: unknown channel ${channel}`);
  const id = newConversationId();
  await sql`INSERT INTO support_conversations (id, created_at, updated_at, channel, owner_key, contact_email, ip_key)
    VALUES (${id}, ${now.toISOString()}, ${now.toISOString()}, ${channel}, ${ownerKey}, ${contactEmail}, ${ipKey})`;
  return id;
}

/**
 * The conversation `id` if the requester may continue it, else null.
 * The owner must match EXACTLY: a signed-in request continues only its own
 * conversations, an anonymous request only anonymous ones. A signed-in
 * request carrying an anonymous id (a shared browser, an id someone else
 * started) gets a new conversation instead — so an anonymous conversation
 * never receives own-account facts, and a signed-in one never inherits a
 * stranger's history or reply address (adversarial review of #6989).
 * The ownership test is in the WHERE clause, so a refused row is never read.
 */
async function conversationFor(sql, { id, ownerKey = null }) {
  if (!isConversationId(id)) return null;
  const rows = await sql`SELECT id, channel, owner_key, contact_email, model_calls, ticket_status, rating
    FROM support_conversations
    WHERE id = ${id} AND owner_key IS NOT DISTINCT FROM ${ownerKey}`;
  return rows[0] || null;
}

/** The last HISTORY_LIMIT turns, oldest first — what the engine is given. */
async function historyOf(sql, conversationId, limit = HISTORY_LIMIT) {
  const rows = await sql`SELECT role, content FROM (
      SELECT id, role, content FROM support_messages
      WHERE conversation_id = ${conversationId}
      ORDER BY id DESC LIMIT ${limit}::int
    ) recent ORDER BY id ASC`;
  // Rows stored before cards were redacted are cleaned on the way out, so they reach neither the model nor a ticket.
  return rows.map((r) => ({ role: r.role, content: redactCardData(r.content) }));
}

async function appendMessage(sql, { conversationId, role, content, state = null, modelState = null, citations = null, now = new Date() }) {
  if (role !== 'user' && role !== 'assistant') throw new Error(`support store: unknown role ${role}`);
  // The last line before the table: whatever the caller redacted, a card number is never written (PCI).
  const text = redactCardData(String(content || '')).slice(0, MAX_STORED_MESSAGE_CHARS);
  await sql`INSERT INTO support_messages (conversation_id, created_at, role, content, state, model_state, citations)
    VALUES (${conversationId}, ${now.toISOString()}, ${role}, ${text}, ${state}, ${modelState}, ${citations ? JSON.stringify(citations) : null})`;
}

async function recordOutcome(sql, { conversationId, state, handoffReason = null, now = new Date() }) {
  await sql`UPDATE support_conversations
    SET last_state = ${state}, handoff_reason = COALESCE(${handoffReason}, handoff_reason), updated_at = ${now.toISOString()}
    WHERE id = ${conversationId}`;
}

/** A contact address for the person who replies — kept only if it looks like one. */
async function setContactEmail(sql, { conversationId, email }) {
  await sql`UPDATE support_conversations SET contact_email = ${email} WHERE id = ${conversationId}`;
}

/**
 * Take the right to file this conversation's ticket: none/failed → filing,
 * atomically, so two concurrent hand-offs file ONE ticket. Returns true when
 * this caller must file; false when a ticket is already filed or in flight.
 */
async function claimTicket(sql, { conversationId, now = new Date() }) {
  const rows = await sql`UPDATE support_conversations SET ticket_status = 'filing', ticket_at = ${now.toISOString()}
    WHERE id = ${conversationId} AND ticket_status IN ('none', 'failed')
    RETURNING id`;
  return rows.length === 1;
}

async function ticketStatus(sql, conversationId) {
  const rows = await sql`SELECT ticket_status FROM support_conversations WHERE id = ${conversationId}`;
  return rows.length ? rows[0].ticket_status : null;
}

async function finishTicket(sql, { conversationId, filed, ref = null }) {
  const status = filed ? 'filed' : 'failed';
  await sql`UPDATE support_conversations SET ticket_status = ${status}, ticket_ref = ${ref}
    WHERE id = ${conversationId} AND ticket_status = 'filing'`;
}

/** Satisfaction: one rating per conversation, by its owner (or id-holder when anonymous). */
async function rateConversation(sql, { id, ownerKey = null, rating, now = new Date() }) {
  if (!RATINGS.includes(rating) || !isConversationId(id)) return false;
  const rows = await sql`UPDATE support_conversations SET rating = ${rating}, rated_at = ${now.toISOString()}
    WHERE id = ${id} AND owner_key IS NOT DISTINCT FROM ${ownerKey}
    RETURNING id`;
  return rows.length === 1;
}

// ── the durable message rate limit ─────────────────────────────────────────

/**
 * Count one message against the client's per-minute window; false when the
 * window is full. One statement: insert-or-increment only while under max.
 */
async function takeMessageSlot(sql, { ipKey, max, now = new Date() }) {
  const rows = await sql`INSERT INTO support_rate_hits (ip_key, window_start, hits)
    VALUES (${ipKey}, ${minuteOf(now)}, 1)
    ON CONFLICT (ip_key, window_start) DO UPDATE SET hits = support_rate_hits.hits + 1
    WHERE support_rate_hits.hits < ${max}::int
    RETURNING hits`;
  return rows.length === 1;
}

/**
 * Take one support@ ticket against the client's and the global daily cap.
 * ONE statement, and each cap is tested on ITS OWN row inside that row's
 * conditional upsert — Postgres serialises writers on the row and re-checks
 * the condition on the version it waited for, so neither cap can be passed
 * by concurrent requests (tests/heavy/support-store-pg.test.js). The global
 * row is taken only when the client row was; when the global cap refuses,
 * the client's slot stays spent — that errs toward fewer tickets, never more.
 *
 * `sub` (budget.supportTicketCaps: a reason's own sub-cap, or null) adds two
 * rows taken FIRST in the same statement — `<reason>:<client>` and
 * `<reason>:global` — and the shared rows are taken only when both were.
 * Without `sub` those two inserts select nothing.
 * @param {{ ipKey: string, now?: Date, perIp: number, global: number,
 *   sub?: { scope: string, perIp: number, global: number } | null }} k
 * @returns {Promise<boolean>}
 */
async function takeTicketSlot(sql, { ipKey, now = new Date(), perIp, global, sub = null }) {
  const day = dayOf(now);
  const subIp = sub ? `${sub.scope}:${ipKey}` : null;
  const subGlobal = sub ? `${sub.scope}:global` : null;
  const subPerIp = sub ? sub.perIp : 0;
  const subGlobalCap = sub ? sub.global : 0;
  const rows = await sql`WITH sub_ip AS (
      INSERT INTO support_ticket_day (scope, day, n)
      SELECT ${subIp}::text, ${day}::date, 1 WHERE ${subIp}::text IS NOT NULL AND ${subPerIp}::int > 0
      ON CONFLICT (scope, day) DO UPDATE SET n = support_ticket_day.n + 1
      WHERE support_ticket_day.n < ${subPerIp}::int
      RETURNING n
    ), sub_g AS (
      INSERT INTO support_ticket_day (scope, day, n)
      SELECT ${subGlobal}::text, ${day}::date, 1 FROM sub_ip WHERE ${subGlobalCap}::int > 0
      ON CONFLICT (scope, day) DO UPDATE SET n = support_ticket_day.n + 1
      WHERE support_ticket_day.n < ${subGlobalCap}::int
      RETURNING n
    ), ip AS (
      INSERT INTO support_ticket_day (scope, day, n)
      SELECT ${ipKey}, ${day}::date, 1 WHERE ${perIp}::int > 0 AND (${subIp}::text IS NULL OR EXISTS (SELECT 1 FROM sub_g))
      ON CONFLICT (scope, day) DO UPDATE SET n = support_ticket_day.n + 1
      WHERE support_ticket_day.n < ${perIp}::int
      RETURNING n
    ), g AS (
      INSERT INTO support_ticket_day (scope, day, n)
      SELECT 'global', ${day}::date, 1 FROM ip WHERE ${global}::int > 0
      ON CONFLICT (scope, day) DO UPDATE SET n = support_ticket_day.n + 1
      WHERE support_ticket_day.n < ${global}::int
      RETURNING n
    )
    SELECT (SELECT n FROM ip) AS ip_n, (SELECT n FROM g) AS global_n`;
  return rows.length === 1 && rows[0].global_n !== null && rows[0].ip_n !== null;
}

/** Drop rate windows and per-IP day counts older than `keepDays`. */
async function pruneCounters(sql, { now = new Date(), keepDays = 2 } = {}) {
  const cutoff = new Date(now.getTime() - keepDays * 86400_000);
  await sql`DELETE FROM support_rate_hits WHERE window_start < ${cutoff.toISOString()}`;
  await sql`DELETE FROM support_ip_calls WHERE day < ${dayOf(cutoff)}`;
}

// ── the counters the engine uses (lib/support/engine.js deps.counters) ──────

/**
 * @param {Function} sql
 * @returns {{ read: Function, reserve: Function, settle: Function }}
 */
function supportCounters(sql) {
  return {
    async read({ conversationId, ipKey, now }) {
      const conv = await sql`SELECT model_calls, escalations FROM support_conversations WHERE id = ${conversationId}`;
      const ip = await sql`SELECT calls, escalations FROM support_ip_calls WHERE ip_key = ${ipKey} AND day = ${dayOf(now)}`;
      if (conv.length !== 1) throw new Error('support counters: no such conversation');
      return {
        conversationCalls: Number(conv[0].model_calls) || 0,
        ipCallsToday: ip.length ? Number(ip[0].calls) || 0 : 0,
        conversationEscalations: Number(conv[0].escalations) || 0,
        ipEscalationsToday: ip.length ? Number(ip[0].escalations) || 0 : 0,
      };
    },

    /**
     * Take one model call against all three caps, or none of them.
     * @returns {Promise<{ ok: true, day: string, worstCaseMicros: number } | { ok: false, reason: string }>}
     */
    async reserve({ conversationId, ipKey, now, tier = 'answer', caps, worstCaseMicros, spentMicros, capMicros }) {
      const day = dayOf(now);
      const worst = Math.max(0, Math.ceil(Number(worstCaseMicros) || 0));
      const esc = tier === 'escalate' ? 1 : 0;
      // An escalation also needs room under its sub-cap; a first-tier call
      // passes the sub-cap test trivially (escalations < cap + 1).
      const escConv = esc ? caps.escalationsPerConversation : caps.escalationsPerConversation + 1;
      const escIp = esc ? caps.escalationsPerIpPerDay : caps.escalationsPerIpPerDay + 1;
      const conv = await sql`UPDATE support_conversations SET model_calls = model_calls + 1, escalations = escalations + ${esc}::int
        WHERE id = ${conversationId} AND model_calls < ${caps.perConversation}::int AND escalations < ${escConv}::int
        RETURNING model_calls`;
      if (conv.length !== 1) {
        const row = await sql`SELECT model_calls FROM support_conversations WHERE id = ${conversationId}`;
        const callsFull = !row.length || Number(row[0].model_calls) >= caps.perConversation;
        return { ok: false, reason: callsFull ? REASON_CONVERSATION_CAP : REASON_ESCALATION_CAP };
      }
      const undoConversation = () => sql`UPDATE support_conversations SET model_calls = model_calls - 1, escalations = escalations - ${esc}::int WHERE id = ${conversationId} AND model_calls > 0`;

      const ip = await sql`INSERT INTO support_ip_calls (ip_key, day, calls, escalations) VALUES (${ipKey}, ${day}, 1, ${esc}::int)
        ON CONFLICT (ip_key, day) DO UPDATE SET calls = support_ip_calls.calls + 1, escalations = support_ip_calls.escalations + ${esc}::int
        WHERE support_ip_calls.calls < ${caps.perIpPerDay}::int AND support_ip_calls.escalations < ${escIp}::int
        RETURNING calls`;
      if (ip.length !== 1) {
        await undoConversation();
        const row = await sql`SELECT calls FROM support_ip_calls WHERE ip_key = ${ipKey} AND day = ${day}`;
        const callsFull = !row.length || Number(row[0].calls) >= caps.perIpPerDay;
        return { ok: false, reason: callsFull ? REASON_IP_CAP : REASON_ESCALATION_IP_CAP };
      }
      const undoIp = () => sql`UPDATE support_ip_calls SET calls = calls - 1, escalations = escalations - ${esc}::int WHERE ip_key = ${ipKey} AND day = ${day} AND calls > 0`;

      const spent = Math.max(0, Math.round(Number(spentMicros) || 0));
      const hold = await sql`INSERT INTO support_spend_day (day, held_micros, booked_micros)
        SELECT ${day}::date, ${worst}::bigint, 0 WHERE ${spent}::bigint + ${worst}::bigint <= ${capMicros}::bigint
        ON CONFLICT (day) DO UPDATE SET held_micros = support_spend_day.held_micros + EXCLUDED.held_micros
        WHERE GREATEST(${spent}::bigint, support_spend_day.booked_micros) + support_spend_day.held_micros + EXCLUDED.held_micros <= ${capMicros}::bigint
        RETURNING held_micros`;
      if (hold.length !== 1) { await undoIp(); await undoConversation(); return { ok: false, reason: REASON_DAILY_CAP }; }
      return { ok: true, day, worstCaseMicros: worst };
    },

    /** The call finished: release its hold and book what it actually cost. */
    async settle({ hold, actualMicros = 0 }) {
      if (!hold || !hold.day) return;
      const actual = Math.max(0, Math.round(Number(actualMicros) || 0));
      await sql`UPDATE support_spend_day
        SET held_micros = GREATEST(0, held_micros - ${hold.worstCaseMicros}::bigint), booked_micros = booked_micros + ${actual}::bigint
        WHERE day = ${hold.day}`;
    },
  };
}

// ── retention (configurable; no job calls the purge yet) ──────────────────

/** The retention window. Unset is "keep everything", never zero. */
function supportRetentionDays(env) {
  const raw = env && typeof env[RETENTION_ENV] === 'string' ? env[RETENTION_ENV].trim() : '';
  if (!raw) return { configured: false, valid: false, days: null };
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) return { configured: true, valid: false, days: null };
  return { configured: true, valid: true, days: n };
}

/**
 * Delete conversations (and their messages) idle longer than the window.
 * With the window unset or invalid it deletes nothing and says why.
 * @returns {Promise<{ state: 'not_configured'|'misconfigured'|'purged', purged: number }>}
 */
async function purgeExpiredConversations(sql, { env, now = new Date() }) {
  const r = supportRetentionDays(env);
  if (!r.configured) return { state: 'not_configured', purged: 0 };
  if (!r.valid) return { state: 'misconfigured', purged: 0 };
  const cutoff = new Date(now.getTime() - r.days * 86400_000).toISOString();
  await sql`DELETE FROM support_messages WHERE conversation_id IN (SELECT id FROM support_conversations WHERE updated_at < ${cutoff})`;
  const gone = await sql`DELETE FROM support_conversations WHERE updated_at < ${cutoff} RETURNING id`;
  return { state: 'purged', purged: gone.length };
}

// ── the model control (default OFF) ────────────────────────────────────────

/** True only when the row exists and is exactly 'on'. A read error is OFF. */
async function isModelEnabled(sql) {
  try {
    const rows = await sql`SELECT value FROM support_controls WHERE key = ${CONTROL_MODEL}`;
    return rows.length === 1 && rows[0].value === 'on';
  } catch {
    return false; // error-ok — an unreadable control is an OFF control (budget.js gate 3)
  }
}

async function setModelControl(sql, { on, by, now = new Date() }) {
  const value = on === true ? 'on' : 'off';
  await sql`INSERT INTO support_controls (key, value, updated_at, updated_by)
    VALUES (${CONTROL_MODEL}, ${value}, ${now.toISOString()}, ${by || null})
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at, updated_by = EXCLUDED.updated_by`;
  return value;
}

async function modelControlRow(sql) {
  const rows = await sql`SELECT value, updated_at, updated_by FROM support_controls WHERE key = ${CONTROL_MODEL}`;
  return rows[0] || null;
}

module.exports = {
  CHANNELS,
  TICKET_STATUSES,
  RATINGS,
  CONTROL_MODEL,
  RETENTION_ENV,
  HISTORY_LIMIT,
  MAX_STORED_MESSAGE_CHARS,
  dayOf,
  newConversationId,
  isConversationId,
  ownerKeyFor,
  ensureSupportSchema,
  createConversation,
  conversationFor,
  historyOf,
  appendMessage,
  recordOutcome,
  setContactEmail,
  claimTicket,
  ticketStatus,
  finishTicket,
  rateConversation,
  takeMessageSlot,
  takeTicketSlot,
  pruneCounters,
  supportRetentionDays,
  purgeExpiredConversations,
  supportCounters,
  isModelEnabled,
  setModelControl,
  modelControlRow,
};
