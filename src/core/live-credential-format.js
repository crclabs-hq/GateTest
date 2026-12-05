'use strict';
/**
 * Is this value a provider-shaped LIVE credential? The one format and
 * checksum check behind "a live credential always blocks" (Craig 2026-11-30,
 * PR 10843; `standingDecision` in rule-standing.js reads the verdict).
 *
 * This file decides only the VALUE's format. The detectors that FIND
 * candidate values stay where they were (the pattern table of
 * src/modules/secrets.js, `buildSecretPatterns`), and the "is it a published
 * example, visibly synthetic, or in a test tree" questions stay with
 * `SecretsModule.isLiveCredential`, which calls this. Nothing here lists
 * patterns to search for; it validates a value already matched.
 *
 * A provider that publishes a checksum is held to it (GitHub's classic token
 * ends in a CRC32 of its random part): a value with the right prefix and
 * length but the wrong checksum is a typed value, not a key. A provider
 * without one is held to its documented length and alphabet.
 */

const BASE62 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';

let CRC_TABLE = null;
function crc32(str) {
  if (!CRC_TABLE) {
    CRC_TABLE = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
      CRC_TABLE[n] = c >>> 0;
    }
  }
  let crc = 0xFFFFFFFF;
  for (let i = 0; i < str.length; i++) crc = CRC_TABLE[(crc ^ str.charCodeAt(i)) & 0xFF] ^ (crc >>> 8);
  return (crc ^ 0xFFFFFFFF) >>> 0;
}

/** A 32-bit value as six base62 characters, zero padded (GitHub's checksum encoding). */
function base62x6(n) {
  let out = '';
  let v = n >>> 0;
  while (v > 0) { out = BASE62[v % 62] + out; v = Math.floor(v / 62); }
  return out.padStart(6, '0');
}

/** GitHub classic token: `gh[pousr]_` + 30 random characters + 6 characters of base62(CRC32(random)). */
function githubChecksumOk(value) {
  const m = /^gh[pousr]_([A-Za-z0-9]{30})([A-Za-z0-9]{6})$/.exec(value);
  return Boolean(m) && base62x6(crc32(m[1])) === m[2];
}

/** A 40-character AWS secret access key candidate: mixed alphabet, not a hex digest. */
function looksLikeAwsSecret(s) {
  return /^[A-Za-z0-9/+=]{40}$/.test(s) && !/^[0-9a-fA-F]{40}$/.test(s)
    && /[a-z]/.test(s) && /[A-Z]/.test(s) && /[0-9]/.test(s);
}

/** Does a 40-character AWS secret sit on this line or beside it? (`lines` is the raw file; `i` the 0-based line.) */
function awsSecretPairNear(lines, i) {
  const window = [lines[i - 1], lines[i], lines[i + 1]].filter((l) => typeof l === 'string').join('\n');
  // Dotenv writes `AWS_SECRET_ACCESS_KEY=<40-char>` without quotes: allow `=` immediately before the value while requiring the secret itself to start with a non-`=` base64 char.
  const re = /(?<![A-Za-z0-9/+])[A-Za-z0-9/+][A-Za-z0-9/+=]{39}(?![A-Za-z0-9/+=])/g;
  let m;
  while ((m = re.exec(window)) !== null) if (looksLikeAwsSecret(m[0])) return true;
  return false;
}

/**
 * @param {string} value  the matched credential text
 * @param {{lines?: string[], i?: number}} [ctx]  the raw file and 0-based line, for a credential that needs its pair
 * @returns {string|null}  the provider kind when the value is a live-format credential, else null
 */
function liveCredentialKind(value, ctx = {}) {
  if (typeof value !== 'string') return null;
  if (/^(?:sk|rk)_live_[A-Za-z0-9]{24,99}$/.test(value)) return 'stripe';
  if (/^gh[pousr]_[A-Za-z0-9]{36}$/.test(value)) return githubChecksumOk(value) ? 'github' : null;
  if (/^github_pat_[A-Za-z0-9]{22}_[A-Za-z0-9]{59}$/.test(value)) return 'github';
  if (/^xox[bp]-\d{9,}-\d{9,}(?:-\d{9,})?-[A-Za-z0-9]{20,}$/.test(value)) return 'slack';
  if (/^sk-ant-api\d{2}-[A-Za-z0-9_-]{80,}$/.test(value)) return 'ai-provider';
  if (/^AKIA[A-Z0-9]{16}$/.test(value)) {
    return Array.isArray(ctx.lines) && Number.isInteger(ctx.i) && awsSecretPairNear(ctx.lines, ctx.i) ? 'aws' : null;
  }
  return null;
}

module.exports = { liveCredentialKind, githubChecksumOk, crc32, base62x6, looksLikeAwsSecret };
