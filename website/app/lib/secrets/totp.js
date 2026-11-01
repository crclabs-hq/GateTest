'use strict';
/**
 * Second factor for the secrets step-up: an authenticator-app code (RFC 6238,
 * HMAC-SHA1, 6 digits, 30 s step) or an unused recovery code. Node crypto only.
 * No new dependency.
 *
 * Configuration lives in the admin's env file, next to the admin password it
 * stands in for:
 *   GATETEST_ADMIN_TOTP_SECRET      base32 seed an authenticator app scanned
 *   GATETEST_ADMIN_RECOVERY_CODES   comma-separated hashes of the recovery
 *                                   codes (recoveryHash below); the codes
 *                                   themselves are shown once, never stored
 *
 * Replay protection is not here (this file is pure): the step-up claims
 * `used:totp:<counter>` / `used:recovery:<hash>` in Postgres, so a code works
 * once. Nothing in this file logs, and nothing returns the seed or a code.
 */

const crypto = require('node:crypto');

const STEP_SECONDS = 30;
const DIGITS = 6;
const SKEW_STEPS = 1;
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

/** RFC 4648 base32 -> bytes; null when the text is not base32. */
function base32Decode(text) {
  const s = String(text || '').replace(/[\s=-]/g, '').toUpperCase();
  if (!s || /[^A-Z2-7]/.test(s)) return null;
  let bits = 0;
  let value = 0;
  const out = [];
  for (const ch of s) {
    value = (value << 5) | B32.indexOf(ch);
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
      value &= (1 << bits) - 1;
    }
  }
  return Buffer.from(out);
}

/** The 6-digit code for one 30 s counter. */
function hotp(seed, counter) {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const h = crypto.createHmac('sha1', seed).update(msg).digest();
  const off = h[h.length - 1] & 0xf;
  const bin = ((h[off] & 0x7f) << 24) | (h[off + 1] << 16) | (h[off + 2] << 8) | h[off + 3];
  return String(bin % 10 ** DIGITS).padStart(DIGITS, '0');
}

/**
 * Check a typed code against the seed. @returns {number|null} the matching
 * counter (the replay key) or null. Every candidate is compared in constant time.
 */
function verifyTotp(seedBase32, code, nowMs = Date.now()) {
  const seed = base32Decode(seedBase32);
  const typed = String(code || '').replace(/\s/g, '');
  if (!seed || seed.length < 10 || !/^\d{6}$/.test(typed)) return null;
  const center = Math.floor(nowMs / 1000 / STEP_SECONDS);
  let hit = null;
  for (let d = -SKEW_STEPS; d <= SKEW_STEPS; d += 1) {
    const want = Buffer.from(hotp(seed, center + d));
    if (crypto.timingSafeEqual(want, Buffer.from(typed)) && hit === null) hit = center + d;
  }
  return hit;
}

/** Normalise a typed recovery code and hash it the way the env list stores it. */
function recoveryHash(code) {
  const norm = String(code || '').replace(/[\s-]/g, '').toLowerCase();
  if (norm.length < 8) return null;
  return crypto.createHash('sha256').update(`gatetest-admin-recovery-v1:${norm}`, 'utf8').digest('hex');
}

/** @returns {string|null} the hash when `code` matches a configured recovery hash. */
function matchRecovery(listCsv, code) {
  const h = recoveryHash(code);
  if (!h) return null;
  let hit = null;
  for (const entry of String(listCsv || '').split(',')) {
    const e = entry.trim().toLowerCase();
    if (/^[0-9a-f]{64}$/.test(e) && crypto.timingSafeEqual(Buffer.from(e), Buffer.from(h)) && hit === null) hit = h;
  }
  return hit;
}

/** Is any second factor configured? (Never reveals which, or what.) */
function secondFactorConfigured(env = process.env) {
  return Boolean(base32Decode(env.GATETEST_ADMIN_TOTP_SECRET)) || /[0-9a-fA-F]{64}/.test(String(env.GATETEST_ADMIN_RECOVERY_CODES || ''));
}

module.exports = { base32Decode, hotp, verifyTotp, recoveryHash, matchRecovery, secondFactorConfigured, STEP_SECONDS };
