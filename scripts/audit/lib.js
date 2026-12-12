'use strict';

/**
 * The estate auditor's shared vocabulary (ADR-037). One definition of the three
 * probe states, the severity ladder, the finding fingerprint and the read-only
 * SQL guard; every probe and the emitter import it from here.
 *
 * Three states, never two (Doctrine #1): a probe is `ok` (measured, inside its
 * threshold), `breach` (measured, outside it) or `not_checked` (the source was
 * unreadable: we do not know). A probe that throws is `not_checked`, never `ok`.
 */

const crypto = require('crypto');

/** The one phrase a database probe's not_checked reason carries when no connection is configured (context.js throws it; blind.js reads it). */
const DB_UNCONFIGURED = 'DATABASE_URL is not set';

const STATES = Object.freeze(['ok', 'breach', 'not_checked']);
const SEVERITIES = Object.freeze(['P0', 'P1', 'P2']);
const SEVERITY_RANK = Object.freeze({ P0: 0, P1: 1, P2: 2 });

const worstSeverity = (list) => list.reduce(
  (a, b) => (SEVERITY_RANK[b] < SEVERITY_RANK[a] ? b : a), 'P2');

/** @param {string} id @param {object} [extra] */
function ok(id, extra = {}) {
  return { id, state: 'ok', severity: null, breaches: [], ...extra };
}

/**
 * @param {string} id
 * @param {Array<{key:string, severity:string, summary:string, evidence?:object}>} breaches non-empty
 * @param {object} [extra] threshold, value
 */
function breach(id, breaches, extra = {}) {
  if (!Array.isArray(breaches) || breaches.length === 0) throw new Error(`${id}: a breach needs at least one item`);
  for (const b of breaches) {
    if (!SEVERITIES.includes(b.severity)) throw new Error(`${id}: bad severity ${b.severity}`);
  }
  return { id, state: 'breach', severity: worstSeverity(breaches.map((b) => b.severity)), breaches, ...extra };
}

function notChecked(id, reason, extra = {}) {
  return { id, state: 'not_checked', severity: null, breaches: [], reason: String(reason), ...extra };
}

/** A finding's identity: stable across runs for the same probe and key, never the measured value. */
function fingerprint(probeId, key) {
  return crypto.createHash('sha256').update(`${probeId}\n${key}`).digest('hex').slice(0, 16);
}

/** Run one probe; a throw is `not_checked`, never a quiet pass. */
async function runProbe(probe, ctx) {
  try {
    const r = await probe.run(ctx);
    if (!r || !STATES.includes(r.state)) return { area: probe.area, ...notChecked(probe.id, 'probe returned no valid state') };
    return { area: probe.area, ...r, id: probe.id };
  } catch (err) {
    return { area: probe.area, ...notChecked(probe.id, `probe threw: ${err && err.message ? err.message : String(err)}`) };
  }
}

const READ_ONLY_SQL = /^\s*(select|with|show)\b/i;
const WRITE_WORDS = /\b(insert|update|delete|drop|alter|create|truncate|grant|revoke|copy|vacuum|call|do)\b/i;

/**
 * Wrap a `query(text, params)` function so only a single SELECT/WITH/SHOW
 * statement can pass. Belt to the braces of the session being read-only
 * (PGOPTIONS default_transaction_read_only, and a read-only role when one
 * exists): the auditor never writes, and a typo cannot make it.
 */
function readOnly(query) {
  return async (text, params) => {
    const t = String(text);
    // String literals are blanked first so a word inside one is not read as a keyword.
    const bare = t.replace(/'(?:[^']|'')*'/g, "''");
    if (!READ_ONLY_SQL.test(t) || bare.includes(';') || WRITE_WORDS.test(bare)) {
      throw new Error(`audit SQL refused: only a single read-only statement may run (${t.slice(0, 40)})`);
    }
    return query(t, params || []);
  };
}

/** Whole minutes from `earlier` to `later`; null when either is unreadable. */
function minutesBetween(later, earlier) {
  const a = later instanceof Date ? later.getTime() : Date.parse(later);
  const b = earlier instanceof Date ? earlier.getTime() : Date.parse(earlier);
  return Number.isFinite(a) && Number.isFinite(b) ? Math.floor((a - b) / 60000) : null;
}

module.exports = { DB_UNCONFIGURED, STATES, SEVERITIES, SEVERITY_RANK, worstSeverity, ok, breach, notChecked, fingerprint, runProbe, readOnly, minutesBetween };
