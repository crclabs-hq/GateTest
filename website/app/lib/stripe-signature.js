'use strict';
/**
 * Stripe webhook signature verification: the one home (Doctrine 4).
 *
 * Header: `t=<unix seconds>,v1=<hex>[,v1=<hex>...]` (several v1 while Stripe rolls a secret).
 * Signed payload: `<t>.<raw body>`, HMAC-SHA256 with the endpoint secret.
 *
 * Fails closed on every problem and says which: no secret, no header, malformed header,
 * a repeated or non-numeric timestamp, no well-formed v1, a timestamp more than
 * `toleranceSec` (default 300, Stripe's own) from now in EITHER direction, no match.
 * `secrets` may hold several secrets (rotation); any one matching a v1 is enough.
 * The clock is injectable (`now`, ms) so tests never sleep.
 *
 * @returns {{ ok: true } | { ok: false, reason: string }}
 */
const crypto = require('crypto');

const DEFAULT_TOLERANCE_SEC = 300;
const HEX64 = /^[0-9a-f]{64}$/i;

function parseHeader(header) {
  const timestamps = [];
  const signatures = [];
  for (const raw of String(header).split(',')) {
    const part = raw.trim();
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const key = part.slice(0, eq);
    const val = part.slice(eq + 1);
    if (key === 't') timestamps.push(val);
    else if (key === 'v1' && HEX64.test(val)) signatures.push(Buffer.from(val, 'hex'));
  }
  return { timestamps, signatures };
}

/** Split a configured secret string ("whsec_new,whsec_old") into the non-empty secrets. */
function secretsFrom(value) {
  if (Array.isArray(value)) return value.filter(Boolean);
  return String(value || '').split(',').map((s) => s.trim()).filter(Boolean);
}

function verifyStripeSignature(payload, header, secretsInput, opts = {}) {
  const secrets = secretsFrom(secretsInput);
  if (secrets.length === 0) return { ok: false, reason: 'no_secret' };
  if (!header || typeof header !== 'string') return { ok: false, reason: 'no_header' };
  const now = typeof opts.now === 'function' ? opts.now : Date.now;
  const toleranceSec = Number.isFinite(opts.toleranceSec) ? opts.toleranceSec : DEFAULT_TOLERANCE_SEC;

  const { timestamps, signatures } = parseHeader(header);
  if (timestamps.length !== 1 || !/^\d{1,12}$/.test(timestamps[0])) return { ok: false, reason: 'bad_timestamp' };
  if (signatures.length === 0) return { ok: false, reason: 'no_signature' };

  const t = Number(timestamps[0]);
  if (Math.abs(now() / 1000 - t) > toleranceSec) return { ok: false, reason: 'timestamp_outside_tolerance' };

  const signed = `${timestamps[0]}.${payload}`;
  let matched = false;
  for (const secret of secrets) {
    const expected = crypto.createHmac('sha256', secret).update(signed).digest();
    for (const sig of signatures) {
      if (sig.length === expected.length && crypto.timingSafeEqual(expected, sig)) matched = true;
    }
  }
  return matched ? { ok: true } : { ok: false, reason: 'no_match' };
}

module.exports = { verifyStripeSignature, secretsFrom, DEFAULT_TOLERANCE_SEC };
