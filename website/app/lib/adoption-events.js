'use strict';
/**
 * Adoption events (GT-D.1): the funnel and the install count, per channel.
 *
 * ONE append-only table, `adoption_events`, and no per-person record in it:
 *
 *   adoption_events(
 *     id          BIGSERIAL PRIMARY KEY,
 *     occurred_at TIMESTAMPTZ NOT NULL,   -- the START OF THE ISO WEEK (Monday 00:00 UTC), never a time of day
 *     event       TEXT NOT NULL,      -- one of EVENTS
 *     channel     TEXT NOT NULL,      -- a ?ref= channel or 'unattributed' (src/core/attribution.js)
 *     subject     TEXT                -- sha256 of the thing counted once (an install id, a scan id,
 *                                     -- an installation id, a checkout session), or NULL
 *   )
 *
 * Why a new table. The two ledgers that exist do not fit: `usage_events`
 * (usage-ledger.js) is one row per scan keyed on a customer's hashed e-mail,
 * and an anonymous install or a playground visit has no customer; and
 * `scan_findings` (scan-telemetry-store.ts) is the per-scan finding signal
 * and must stay free of identity. This table holds only an event name, a
 * channel from a closed list and, where an event must count once, a SHA-256
 * of the id. The create follows the repo's CREATE TABLE IF NOT EXISTS pattern.
 *
 * The week, not the moment. The only time a row keeps is the Monday that
 * starts its week (weekStartOf), truncated before the INSERT, so the table
 * cannot answer "at what time of day" and the privacy page says "the week"
 * truthfully. The reader only ever groups by week, so nothing is lost.
 *
 * "Counted once" is the database's job, not the caller's: a unique index on
 * (event, subject) makes a re-sent upload or a replayed webhook book
 * nothing the second time. Events with no natural id (playground, checkout
 * attempts) carry a NULL subject and count every occurrence.
 *
 * EVENTS
 *   install        a CLI / MCP install id seen for the first time (channel: its surface)
 *   first_scan     the first scan an install id reported (same moment as install: an
 *                  install that never uploads a scan is not visible, by design)
 *   playground     a free scan run on the website
 *   claim          a free scan saved to an account
 *   checkout       a checkout session created
 *   app_install    a GitHub App installation
 *   app_first_scan the first scan run for an installation
 *
 * THREE STATES (Doctrine #1). Every writer says recorded / duplicate / not
 * recorded; the reader says `checked` with numbers or `not_checked` with a
 * reason, and never a zero for a ledger it could not read.
 *
 * RETENTION. Rows are deleted after ADOPTION_RETENTION_MONTHS (13, Craig
 * 2026-10-27) by adoption-retention-job.js, once a day from the watches tick.
 *
 * Writers never throw and never block the request they ride on. Like
 * usage-ledger.js, the caller may inject the tagged-template `sql` (tests);
 * otherwise the Neon client is built from DATABASE_URL.
 */

const crypto = require('crypto');
const { UNATTRIBUTED, refOf } = require('./attribution');
// The one UUID shape an install id may have (engine: src/core/install-id.js).
const { INSTALL_ID_RE } = require('../../../src/core/install-id.js');

const EVENTS = Object.freeze([
  'install', 'first_scan', 'playground', 'claim', 'checkout', 'app_install', 'app_first_scan',
]);

// How long the rows are kept: one definition (adoption-retention.js), purged by
// adoption-retention-job.js, and the number the privacy page prints.
const { ADOPTION_RETENTION_MONTHS } = require('./adoption-retention');

const SUBJECT_SALT ='gatetest:adoption_events:v1';
const DEFAULT_WEEKS = 8;
const DAY_MS = 86400000;
const MAX_WEEKS = 52;

/** The channel to book: a known ?ref= channel, else 'unattributed'. Never free text. */
function channelOf(v) {
  return refOf(v) || UNATTRIBUTED;
}

/** The stored form of an id that must count once: sha256(salt|kind|id), or null. */
function subjectOf(kind, id) {
  if (typeof id !== 'string' && typeof id !== 'number') return null;
  const v = String(id).trim();
  if (!v) return null;
  return crypto.createHash('sha256').update(`${SUBJECT_SALT}|${kind}|${v}`).digest('hex');
}

/** @returns {{ event: string, channel: string, subject: string|null } | null} */
function normalizeAdoptionEvent(e) {
  if (!e || typeof e !== 'object' || !EVENTS.includes(e.event)) return null;
  return {
    event: e.event,
    channel: channelOf(e.channel),
    subject: typeof e.subject === 'string' && /^[0-9a-f]{64}$/.test(e.subject) ? e.subject : null,
  };
}

/**
 * The start of the ISO week (Monday 00:00:00.000 UTC) containing `now`, as an
 * ISO string. The ONLY time value a row is given.
 * @param {Date|number} [now]
 */
function weekStartOf(now = new Date()) {
  const t = new Date(now);
  const day = Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), t.getUTCDate());
  const sinceMonday = (new Date(day).getUTCDay() + 6) % 7;
  return new Date(day - sinceMonday * DAY_MS).toISOString();
}

async function ensureSchema(sql) {
  await sql`CREATE TABLE IF NOT EXISTS adoption_events (
    id BIGSERIAL PRIMARY KEY,
    occurred_at TIMESTAMPTZ NOT NULL DEFAULT (date_trunc('week', NOW() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'),
    event TEXT NOT NULL,
    channel TEXT NOT NULL DEFAULT 'unattributed',
    subject TEXT
  )`;
  await sql`CREATE INDEX IF NOT EXISTS idx_adoption_events_time
    ON adoption_events (occurred_at DESC)`;
  await sql`CREATE UNIQUE INDEX IF NOT EXISTS idx_adoption_events_subject
    ON adoption_events (event, subject)
    WHERE subject IS NOT NULL`;
}

/**
 * The DDL once per process (and per database), not once per request: it is
 * three IF NOT EXISTS statements, and the public stats route used to issue
 * all three on every GET. Idempotent, so a process that restarts or a second
 * instance simply runs it once itself; nothing here is state a request needs.
 * A failed run is not remembered, so the next call tries again.
 */
const _schemaDone = new Set();
async function ensureSchemaOnce(sql, opts) {
  const key = opts && typeof opts.sql === 'function' ? opts.sql : process.env.DATABASE_URL;
  if (_schemaDone.has(key)) return;
  await ensureSchema(sql);
  _schemaDone.add(key);
}

function _sql(opts) {
  if (opts && typeof opts.sql === 'function') return opts.sql;
  if (!process.env.DATABASE_URL) return null;
  const { neon } = require('@neondatabase/serverless');
  return neon(process.env.DATABASE_URL);
}

/**
 * Book one event. Never throws.
 *   { recorded: true }                          a new row
 *   { recorded: false, duplicate: true }        this (event, subject) was already booked
 *   { recorded: false, reason }                 not booked: 'no-database' | 'invalid-event' | 'write-failed'
 *
 * @param {{ event: string, channel?: string, subject?: string|null }} event
 * @param {{ sql?: Function, now?: Date|number }} [opts]  `now` is for tests; the row keeps only its week
 */
async function recordAdoptionEvent(event, opts = {}) {
  try {
    const row = normalizeAdoptionEvent(event);
    if (!row) return { recorded: false, reason: 'invalid-event' };
    const sql = _sql(opts);
    if (!sql) return { recorded: false, reason: 'no-database' };
    await ensureSchemaOnce(sql, opts);
    const rows = await sql`INSERT INTO adoption_events (event, channel, subject, occurred_at)
      VALUES (${row.event}, ${row.channel}, ${row.subject}, ${weekStartOf(opts.now)}::timestamptz)
      ON CONFLICT DO NOTHING
      RETURNING id`;
    if (rows && rows[0]) return { recorded: true };
    return row.subject ? { recorded: false, duplicate: true } : { recorded: false, reason: 'write-failed' };
  } catch (err) { // error-ok: adoption counting is observability, never the customer's request
    console.warn('[adoption-events] write skipped:', err && err.message ? err.message : err);
    return { recorded: false, reason: 'write-failed' };
  }
}

/**
 * Book the install and its first scan for one telemetry upload. The id is
 * hashed before it is stored; the channel is the surface of the first record
 * (cli | mcp | action | vscode), the one thing an upload says about where it ran.
 *
 * @param {{ installId: unknown, records: Array<{ surface?: string }> }} input  sanitized records
 * @param {{ sql?: Function }} [opts]
 * @returns {Promise<{ state: 'recorded'|'already_known'|'not_recorded'|'no_install_id', reason?: string }>}
 */
async function recordLocalInstall(input, opts = {}) {
  const { installId, records } = input || {};
  if (typeof installId !== 'string' || !INSTALL_ID_RE.test(installId.trim())) return { state: 'no_install_id' };
  const subject = subjectOf('install', installId.trim().toLowerCase());
  const first = Array.isArray(records) && records[0] && typeof records[0] === 'object' ? records[0] : {};
  const channel = channelOf(first.surface);
  const install = await recordAdoptionEvent({ event: 'install', channel, subject }, opts);
  const scan = await recordAdoptionEvent({ event: 'first_scan', channel, subject }, opts);
  if (install.recorded || scan.recorded) return { state: 'recorded' };
  if (install.duplicate && scan.duplicate) return { state: 'already_known' };
  return { state: 'not_recorded', reason: install.reason || scan.reason };
}

/**
 * Rows of { week, channel, event, n } into the response shape: newest week
 * first, each with `channels[channel][event] = n`. Pure, so it is tested
 * against hand-built rows.
 */
function shapeWeekly(rows) {
  const byWeek = new Map();
  for (const r of rows || []) {
    if (!r || !EVENTS.includes(r.event)) continue;
    const week = String(r.week).slice(0, 10);
    const weekEntry = byWeek.get(week) || {};
    const channel = channelOf(r.channel);
    const ch = weekEntry[channel] || {};
    ch[r.event] = (ch[r.event] || 0) + Math.max(0, Math.round(Number(r.n) || 0));
    weekEntry[channel] = ch;
    byWeek.set(week, weekEntry);
  }
  return [...byWeek.entries()]
    .sort((a, b) => (a[0] < b[0] ? 1 : -1))
    .map(([week_start, channels]) => ({ week_start, channels }));
}

/**
 * Weekly counts per channel for the last `weeks` weeks (weeks start Monday, UTC).
 *   { state: 'checked', window_weeks, weeks: [...] }   the ledger was read
 *   { state: 'not_checked', reason }                    it could not be: NEVER zeros
 * A readable ledger with no events yields `weeks: []`: that is "checked, none".
 *
 * @param {{ weeks?: number }} [input]
 * @param {{ sql?: Function }} [opts]
 */
async function weeklyAdoption(input = {}, opts = {}) {
  const weeks = Math.max(1, Math.min(MAX_WEEKS, Math.round(Number(input.weeks) || DEFAULT_WEEKS)));
  try {
    const sql = _sql(opts);
    if (!sql) return { state: 'not_checked', reason: 'no-database' };
    await ensureSchemaOnce(sql, opts);
    const days = weeks * 7;
    const rows = await sql`SELECT to_char(date_trunc('week', occurred_at AT TIME ZONE 'UTC'), 'YYYY-MM-DD') AS week,
        channel, event, COUNT(*)::int AS n
      FROM adoption_events
      WHERE occurred_at > NOW() - make_interval(days => ${days}::int)
      GROUP BY 1, 2, 3
      ORDER BY 1 DESC`;
    return { state: 'checked', window_weeks: weeks, weeks: shapeWeekly(rows) };
  } catch { // error-ok: reported as not_checked, the caller prints it
    return { state: 'not_checked', reason: 'read-failed' };
  }
}

module.exports = {
  EVENTS,
  DEFAULT_WEEKS,
  channelOf,
  subjectOf,
  normalizeAdoptionEvent,
  weekStartOf,
  recordAdoptionEvent,
  recordLocalInstall,
  shapeWeekly,
  weeklyAdoption,
  ensureSchema,
  ensureSchemaOnce,
  ADOPTION_RETENTION_MONTHS,
};
