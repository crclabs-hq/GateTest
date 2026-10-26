'use strict';

/**
 * GateTest Ops app — pairing codes, devices, nonces, audit. All state is in
 * Postgres; every query is parameterised. Secrets are stored only as sha256
 * digests (pairing code, device token) — the plaintext exists once, in the
 * response that hands it to its owner.
 *
 * `sql` is the Neon tagged-template function (getDb()), injected so tests run
 * against an in-memory fake with the same statements.
 */

const crypto = require('node:crypto');
const {
  PAIRING_CODE_LENGTH, PAIRING_CODE_ALPHABET, PAIRING_CODE_TTL_MS, TOKEN_TTL_MS,
  PAIR_MAX_FAILURES, PAIR_FAILURE_WINDOW_MS, NONCE_TTL_MS,
} = require('./config');

const sha256Hex = (s) => crypto.createHash('sha256').update(s).digest('hex');
const iso = (d) => d.toISOString();

/** Upper-case, strip spaces and dashes — what a person types is what is hashed. */
function normaliseCode(code) {
  return typeof code === 'string' ? code.toUpperCase().replace(/[\s-]/g, '') : '';
}

function generateCode() {
  let out = '';
  for (let i = 0; i < PAIRING_CODE_LENGTH; i++) out += PAIRING_CODE_ALPHABET[crypto.randomInt(PAIRING_CODE_ALPHABET.length)];
  return out;
}

/** Mint a single-use pairing code. The plaintext is returned once and never stored. */
async function createPairingCode(sql, { createdBy, now = new Date() }) {
  const code = generateCode();
  const expiresAt = new Date(now.getTime() + PAIRING_CODE_TTL_MS);
  await sql`INSERT INTO ops_app_pairing_codes (code_hash, created_by, created_at, expires_at)
    VALUES (${sha256Hex(code)}, ${String(createdBy || 'admin').slice(0, 120)}, ${iso(now)}, ${iso(expiresAt)})`;
  return { code, expiresAt: iso(expiresAt) };
}

/** Atomically spend a code: true only for an unused, unexpired one. */
async function consumePairingCode(sql, code, now = new Date()) {
  const normal = normaliseCode(code);
  if (normal.length !== PAIRING_CODE_LENGTH) return false;
  const rows = await sql`UPDATE ops_app_pairing_codes SET used_at = ${iso(now)}
    WHERE code_hash = ${sha256Hex(normal)} AND used_at IS NULL AND expires_at > ${iso(now)}
    RETURNING code_hash`;
  return Array.isArray(rows) && rows.length === 1;
}

/** Number of refused pairing attempts in the throttle window. */
async function recentPairFailures(sql, now = new Date()) {
  const since = iso(new Date(now.getTime() - PAIR_FAILURE_WINDOW_MS));
  const rows = await sql`SELECT COUNT(*)::int AS n FROM ops_app_audit
    WHERE action = 'pair' AND outcome <> 'ok' AND at > ${since}`;
  return Number(rows && rows[0] && rows[0].n) || 0;
}
const pairingThrottled = async (sql, now) => (await recentPairFailures(sql, now)) >= PAIR_MAX_FAILURES;

/** Parse a base64 SPKI DER P-256 public key; returns it re-encoded, or null. */
function normalisePublicKey(b64) {
  if (typeof b64 !== 'string' || b64.length < 80 || b64.length > 400) return null;
  try {
    const key = crypto.createPublicKey({ key: Buffer.from(b64, 'base64'), format: 'der', type: 'spki' });
    if (key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails.namedCurve !== 'prime256v1') return null;
    return key.export({ format: 'der', type: 'spki' }).toString('base64');
  } catch {
    return null;
  }
}

/** Register a device and mint its bearer token (returned once, stored hashed). */
async function registerDevice(sql, { name, publicKey, now = new Date() }) {
  const deviceId = crypto.randomUUID();
  const deviceToken = crypto.randomBytes(32).toString('base64url');
  const expires = new Date(now.getTime() + TOKEN_TTL_MS);
  await sql`INSERT INTO ops_app_devices (id, name, public_key, token_hash, created_at, token_expires_at)
    VALUES (${deviceId}, ${String(name || 'iPhone').slice(0, 80)}, ${publicKey}, ${sha256Hex(deviceToken)}, ${iso(now)}, ${iso(expires)})`;
  return { deviceId, deviceToken };
}

/** The device a bearer token belongs to, or null (unknown, revoked or expired). */
async function authenticateToken(sql, token, now = new Date()) {
  if (typeof token !== 'string' || token.length < 20 || token.length > 200) return null;
  const rows = await sql`SELECT id, name, public_key FROM ops_app_devices
    WHERE token_hash = ${sha256Hex(token)} AND revoked_at IS NULL AND token_expires_at > ${iso(now)}`;
  const row = rows && rows[0];
  if (!row) return null;
  try { await sql`UPDATE ops_app_devices SET last_seen_at = ${iso(now)} WHERE id = ${row.id}`; } catch { /* error-ok — last-seen is cosmetic */ }
  return { id: row.id, name: row.name, publicKey: row.public_key };
}

/** True the first time a (device, nonce) pair is seen; false on a replay. */
async function claimNonce(sql, deviceId, nonce, now = new Date()) {
  const rows = await sql`INSERT INTO ops_app_nonces (device_id, nonce, expires_at)
    VALUES (${deviceId}, ${nonce}, ${iso(new Date(now.getTime() + NONCE_TTL_MS))})
    ON CONFLICT (device_id, nonce) DO NOTHING RETURNING nonce`;
  try { await sql`DELETE FROM ops_app_nonces WHERE expires_at < ${iso(now)}`; } catch { /* error-ok — pruning retries next call */ }
  return Array.isArray(rows) && rows.length === 1;
}

/** Devices for the admin page. Never includes a token, a hash or a key. */
async function listDevices(sql) {
  const rows = await sql`SELECT id, name, created_at, last_seen_at, revoked_at, token_expires_at,
    (apns_token IS NOT NULL) AS push_registered FROM ops_app_devices ORDER BY created_at DESC LIMIT 100`;
  return (rows || []).map((r) => ({
    id: r.id, name: r.name, createdAt: r.created_at, lastSeenAt: r.last_seen_at || null,
    revokedAt: r.revoked_at || null, expiresAt: r.token_expires_at, pushRegistered: Boolean(r.push_registered),
  }));
}

async function revokeDevice(sql, id, now = new Date()) {
  const rows = await sql`UPDATE ops_app_devices SET revoked_at = ${iso(now)}, apns_token = NULL
    WHERE id = ${String(id)} AND revoked_at IS NULL RETURNING id`;
  return Array.isArray(rows) && rows.length === 1;
}

const APNS_ENVIRONMENTS = ['production', 'sandbox'];
async function setApnsToken(sql, deviceId, token, environment) {
  if (typeof token !== 'string' || !/^[0-9a-fA-F]{32,200}$/.test(token)) return { ok: false, reason: 'token must be hex' };
  if (!APNS_ENVIRONMENTS.includes(environment)) return { ok: false, reason: 'environment must be production or sandbox' };
  await sql`UPDATE ops_app_devices SET apns_token = ${token.toLowerCase()}, apns_environment = ${environment}
    WHERE id = ${deviceId} AND revoked_at IS NULL`;
  return { ok: true };
}

/** Forget a push token APNs said is dead. */
async function clearApnsToken(sql, deviceId) {
  await sql`UPDATE ops_app_devices SET apns_token = NULL WHERE id = ${deviceId}`;
}

/** Push targets: every live device that registered a push token. */
async function listPushTargets(sql, now = new Date()) {
  const rows = await sql`SELECT id, apns_token, apns_environment FROM ops_app_devices
    WHERE revoked_at IS NULL AND token_expires_at > ${iso(now)} AND apns_token IS NOT NULL`;
  return (rows || []).map((r) => ({ id: r.id, token: r.apns_token, environment: r.apns_environment }));
}

/**
 * Append an audit row. Throws when the write fails so callers can fail closed.
 * @param {Function} sql
 * @param {{ deviceId?: string|null, action: string, target?: string|null, outcome: string, detail?: string|null, now?: Date }} row
 */
async function audit(sql, { deviceId = null, action, target = null, outcome, detail = null, now = new Date() }) {
  await sql`INSERT INTO ops_app_audit (at, device_id, action, target, outcome, detail)
    VALUES (${iso(now)}, ${deviceId}, ${action}, ${target}, ${outcome}, ${detail ? String(detail).slice(0, 500) : null})`;
}

module.exports = {
  sha256Hex, normaliseCode, createPairingCode, consumePairingCode, recentPairFailures, pairingThrottled,
  normalisePublicKey, registerDevice, authenticateToken, claimNonce, listDevices, revokeDevice,
  setApnsToken, clearApnsToken, listPushTargets, audit, APNS_ENVIRONMENTS,
};
