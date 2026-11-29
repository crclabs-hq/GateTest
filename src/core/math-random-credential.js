'use strict';
/**
 * `Math.random()` as a SECURITY finding only when the value is a credential. Moved out of
 * src/modules/security.js unchanged (G11: a file over 500 lines must not grow).
 */

// ---------------------------------------------------------------------------
// Math.random() is a SECURITY finding only when the value is a credential.
//
// The previous rule keyed on `id`, `code`, `key`, `reset`, `invite` as bare
// SUBSTRINGS of the assignment target. nestjs/nest @ HEAD (2026-09-05): five
// blocking findings, all `id = Math.random()` — a request-context id
// (`packages/core/helpers/context-id-factory.ts:14`), two Kafka fixture
// entity ids, a request-logger id. trpc: ten, all `id:` / `nonce` in tests
// and examples. None was a secret. `id` also matched INSIDE `valid`, `grid`,
// `paid`; `key` matched React's `key: Math.random()` list anti-pattern;
// `code` matched `statusCode`, `zipCode`.
//
// Identifiers are split into WORDS (camelCase, snake_case, kebab, dotted
// member chains) and judged as words, Doctrine §5: tokens, not substrings.
//   sensitive on their own:  token secret nonce otp password passcode pin
//                            session salt csrf xsrf apikey totp
//   sensitive when qualified: `key` after api/secret/private/signing/…
//                             `code` after verification/confirm/activation/…
//   never, whatever else is on the identifier: timeout delay interval ttl
//                             jitter backoff expiry — those are the words
//                             that make `sessionTimeout = base * Math.random()`
//                             a retry, not a credential.
// One extra shape: the SMS-OTP snippet `Math.floor(100000 + Math.random() *
// 900000)` assigned to a bare `code`/`digits` — the digit range is the tell.
// ---------------------------------------------------------------------------
const RANDOM_SENSITIVE_WORDS = new Set([
  'token', 'secret', 'nonce', 'otp', 'password', 'passwd', 'passcode', 'pin',
  'session', 'sessionid', 'salt', 'csrf', 'xsrf', 'apikey', 'totp', 'mfa', '2fa',
]);
const RANDOM_KEY_QUALIFIERS = new Set([
  'api', 'secret', 'private', 'signing', 'sign', 'encryption', 'encrypt',
  'session', 'access', 'auth', 'license', 'licence', 'recovery', 'master',
  'hmac', 'jwt', 'shared', 'client', 'consumer', 'app',
]);
const RANDOM_CODE_QUALIFIERS = new Set([
  'verification', 'verify', 'confirmation', 'confirm', 'activation', 'activate',
  'reset', 'auth', 'authorization', 'authorisation', 'otp', 'security', 'access',
  'recovery', 'invite', 'invitation', 'sms', 'login', 'signin', 'backup',
  'onetime', 'one', 'totp', 'mfa', '2fa', 'pin', 'referral', 'promo', 'coupon',
]);
const RANDOM_VOID_WORDS = new Set([
  'timeout', 'delay', 'interval', 'ttl', 'duration', 'expiry', 'expires',
  'expiration', 'jitter', 'backoff', 'index', 'offset', 'count', 'length',
  'size', 'width', 'height', 'color', 'colour', 'seed', 'sample', 'ratio',
  'chance', 'probability', 'weight', 'ms', 'seconds', 'millis',
]);
const OTP_RANGE_RE = /Math\.floor\s*\([^)]*Math\.random\s*\(\s*\)\s*\*\s*\d{4,}|\d{4,}\s*\+\s*Math\.random\s*\(/;

function identifierWords(ident) {
  return String(ident)
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

function wordsNameACredential(words, line) {
  if (words.some((w) => RANDOM_VOID_WORDS.has(w))) return false;
  if (words.some((w) => RANDOM_SENSITIVE_WORDS.has(w))) return true;
  for (let i = 1; i < words.length; i++) {
    if (words[i] === 'key' && RANDOM_KEY_QUALIFIERS.has(words[i - 1])) return true;
    if (words[i] === 'code' && RANDOM_CODE_QUALIFIERS.has(words[i - 1])) return true;
  }
  const last = words[words.length - 1];
  return (last === 'code' || last === 'digits') && OTP_RANGE_RE.test(line);
}

/**
 * True when the `Math.random()` on `line` feeds a credential-shaped value:
 * the assignment / property target's words name a credential, or — for the
 * `toString(36|16)` "make me a string" idiom — any identifier on the line
 * does (`res.cookie('sessionId', Math.random().toString(36))`).
 */
function mathRandomIsSecuritySensitive(line) {
  const at = line.search(/Math\.random\s*\(/);
  if (at === -1) return false;
  // Quoted prose cannot supply the target (`"token = Math.random()"`); the
  // quoted NAMES are still consulted by the toString fallback below.
  const lhs = line.slice(0, at).replace(/'(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"/g, (q) => ' '.repeat(q.length));
  const targetRe = /([\w$.]+)\s*[:=](?!=)/g;
  let target = null;
  let m;
  while ((m = targetRe.exec(lhs)) !== null) target = m[1];
  if (target && wordsNameACredential(identifierWords(target), line)) return true;
  if (!/\.toString\s*\(\s*(?:36|16|32)\s*\)/.test(line)) return false;
  const idents = line.match(/[A-Za-z_$][\w$]*/g) || [];
  return idents.some((id) => id !== 'Math' && wordsNameACredential(identifierWords(id), line));
}

module.exports = { mathRandomIsSecuritySensitive };
