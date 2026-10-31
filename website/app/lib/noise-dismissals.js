'use strict';
/**
 * GET /api/noise/dismissals — the key owner's OWN website dismissals, as rule
 * ids and counts, so the npm CLI's noise model (src/core/noise-remote.js) can
 * soften the same rule (GT-F.44 part 2).
 *
 * Contract (each line has a test in tests/noise-dismissal-sync.test.js):
 *   - 401/403 without a valid key (gt_live_ or gtmcp_, the one key check
 *     /api/telemetry/scan uses: authenticateTelemetryKey).
 *   - Scoped to the key's owner: rows are matched on owner_hash, a SHA-256 of
 *     the owner identity. Nobody else's dismissals are ever selected.
 *   - Rule ids and counts only. Paths, code, comments, scan ids and repo
 *     names are never selected into the response; a rule string that still
 *     looks like it embeds a path is dropped, not echoed.
 *   - Fixed response shape; an error's message is never returned. An unreadable
 *     store is { status: 'not_checked', reason: <fixed text> } (Doctrine #6).
 *   - No state between requests; every call is one parameterised query.
 *
 * Kept as plain JS with injected seams (authenticate, getSql, limiter) so the
 * node tests drive the real handler; route.ts is the thin NextResponse shell.
 */

const crypto = require('crypto');
const { ruleIdentity } = require('../../../src/core/rule-identity');
const { accountKeysForApiKey } = require('./usage-ledger');

const WINDOW_DAYS = 365;
const MAX_RULES = 500;
const RULE_SHAPE = /^[A-Za-z0-9_.-]+(:[A-Za-z0-9_.-]+){0,3}$/;

const REASON_STORE = 'the dismissal store could not be read';
const REASON_AUTH = 'the key could not be checked';

/**
 * The owner of a key, as the usage ledger's account key (usage-ledger.js
 * accountKeysForApiKey: `em:<hash of e-mail>` first, else `apikey:<id>`). The
 * ledger already keys every scan on this identity, so a scan's owner and a
 * key's owner are the same string and need no second derivation.
 */
function ownerHashFor(key) {
  const keys = accountKeysForApiKey(key || {});
  return keys.length ? keys[0] : null;
}

const SELECT_SCAN_OWNER = 'SELECT scan_id, account_key FROM usage_events WHERE scan_id = $1 ORDER BY id DESC LIMIT 1';

/**
 * The capability that proves access to a scan: the Stripe checkout session id
 * the result page itself is addressed by (/scan/status?id=cs_…, read by
 * /api/scan/status). It is unguessable (Stripe-minted, ~58 random characters),
 * so presenting it is exactly the proof the result page accepts. A numeric
 * queue id, a delivery id or any other scan id is NOT such a capability and
 * never attributes a dismissal: attribution softens the owner's rules, so a
 * guessable id would let a stranger hide a victim's findings.
 */
const SCAN_CAPABILITY = /^cs_(test|live)_[A-Za-z0-9]{20,100}$/;

function sameToken(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

/**
 * The stored owner of a scan, given the scan's access capability, or null. The
 * stored scan id must equal the presented capability (constant-time), so a
 * capability for scan X can never attribute a dismissal to scan Y. Only an
 * identity a key can also present (`em:` or `apikey:`) counts. The capability
 * is a bound parameter; no client-sent owner or e-mail is ever read.
 */
async function ownerOfScan(sql, capability) {
  if (typeof capability !== 'string' || !SCAN_CAPABILITY.test(capability)) return null;
  try {
    const rows = await sql.query(SELECT_SCAN_OWNER, [capability]);
    const row = rows && rows[0];
    if (!row || !sameToken(row.scan_id, capability)) return null;
    const k = row.account_key;
    return typeof k === 'string' && /^(em|apikey):/.test(k) ? k : null;
  } catch { return null; } // error-ok: no readable ledger means an ownerless dismissal, as before
}

/** A rule id the response may carry: module:rule[:detail], no path-shaped part. */
function cleanRule(rule, file) {
  const id = ruleIdentity({ name: String(rule || ''), file: file || '' });
  return RULE_SHAPE.test(id) && id.length <= 120 ? id : null;
}

const ENSURE_COLUMN = 'ALTER TABLE finding_dismissals ADD COLUMN IF NOT EXISTS owner_hash TEXT';
const ENSURE_INDEX = 'CREATE INDEX IF NOT EXISTS finding_dismissals_owner_ts_idx ON finding_dismissals(owner_hash, ts DESC)';
const INSERT_DISMISSAL = `INSERT INTO finding_dismissals (scan_id, rule, file, line, reason, comment, ip, owner_hash)
  VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`;

/** Additive, idempotent DDL: the owner column and the index the read uses. */
async function ensureOwnerColumn(sql) {
  await sql.query(ENSURE_COLUMN, []);
  await sql.query(ENSURE_INDEX, []);
}

/**
 * The ONE insert into finding_dismissals (the store calls this). ownerHash is
 * null for an unauthenticated dismissal: such a row is never in anyone's list.
 */
async function insertDismissal(sql, f) {
  const rows = await sql.query(INSERT_DISMISSAL, [
    f.scanId ?? null, f.rule, f.file ?? null, f.line ?? null, f.reason ?? null, f.comment ?? null, f.ip ?? null, f.ownerHash ?? null,
  ]);
  return rows && rows[0] ? rows[0].id : undefined;
}

/**
 * The dismissing request's owner hash, or null. Only a request that presents a
 * key is checked; an absent, invalid or unverifiable key means an anonymous
 * dismissal exactly as before (never an error, never an owner).
 */
async function ownerHashFromRequest(req, authenticate) {
  const h = req && req.headers;
  const get = (n) => (h && typeof h.get === 'function' ? h.get(n) : (h && h[n]) || null);
  if (!get('authorization') && !get('x-api-key')) return null;
  try {
    const auth = await authenticate(req);
    return auth && auth.ok ? ownerHashFor(auth.key) : null;
  } catch { return null; } // error-ok: a key check that cannot run is an anonymous dismissal
}

/**
 * Who a dismissal belongs to. A valid key wins; else the owner stored for the
 * scan the dismissal names; else null (anonymous, as before).
 */
async function ownerForDismissal({ req, authenticate, getSql, scanId }) {
  const fromKey = await ownerHashFromRequest(req, authenticate);
  if (fromKey) return fromKey;
  try { return await ownerOfScan(getSql(), scanId); } catch { return null; } // error-ok: anonymous
}

const SELECT_OWNER_RULES = `SELECT rule, file, COUNT(*)::int AS n FROM finding_dismissals
  WHERE owner_hash = $1 AND ts >= $2 GROUP BY rule, file LIMIT $3`;

/** @returns {Promise<Array<{rule: string, count: number}>>} */
async function readOwnerRules(sql, ownerHash) {
  await ensureOwnerColumn(sql);
  const since = new Date(Date.now() - WINDOW_DAYS * 86_400_000).toISOString();
  const rows = await sql.query(SELECT_OWNER_RULES, [ownerHash, since, 5000]);
  const counts = new Map();
  for (const r of rows) {
    const id = cleanRule(r.rule, r.file);
    if (id) counts.set(id, (counts.get(id) || 0) + (Number(r.n) || 0));
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
    .slice(0, MAX_RULES)
    .map(([rule, count]) => ({ rule, count }));
}

const notChecked = (status, reason) => ({ status, body: { status: 'not_checked', reason }, headers: {} });

/**
 * @param {object} o
 * @param {object} o.req
 * @param {(req: object) => Promise<{ok: boolean, status?: number, error?: string, key?: object}>} o.authenticate
 * @param {() => {query: Function}} o.getSql   Neon client (has .query(text, params))
 * @param {{guard: Function}} [o.limiter]
 */
async function handleDismissals({ req, authenticate, getSql, limiter }) {
  if (limiter) {
    const rl = await limiter.guard(req);
    if (!rl.allowed) return { status: rl.status || 429, body: rl.body || { status: 'rate_limited' }, headers: rl.headers || {} };
  }
  let auth;
  try { auth = await authenticate(req); } catch { return notChecked(503, REASON_AUTH); } // error-ok: fixed reason returned
  if (!auth || !auth.ok) {
    const status = auth && auth.status === 403 ? 403 : 401;
    return { status, body: { status: 'unauthorized' }, headers: {} };
  }
  const ownerHash = ownerHashFor(auth.key);
  if (!ownerHash) return { status: 401, body: { status: 'unauthorized' }, headers: {} };
  try {
    const rules = await readOwnerRules(getSql(), ownerHash);
    return { status: 200, body: { status: 'ok', scope: 'key-owner', rules }, headers: {} };
  } catch { // error-ok: the message is deliberately not returned
    return notChecked(503, REASON_STORE);
  }
}

module.exports = { SCAN_CAPABILITY, handleDismissals, ownerHashFor, ownerHashFromRequest, ownerForDismissal, ownerOfScan, ensureOwnerColumn, insertDismissal, cleanRule, REASON_STORE };
