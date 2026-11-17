/**
 * Feedback ingest — validation and redaction for POST /api/feedback.
 *
 * Two customer loops post here (Craig 2026-09-16, "bad feedback must reach
 * us before it reaches a review site"):
 *   - the one-question prompt under every hosted scan result
 *     ("Was this scan useful?" → up / down + one optional line), and
 *   - the "Wrong?" link on a finding row (rating down, surface "finding",
 *     rule = the finding's module:rule — never code content).
 *
 * Everything the customer types is treated as hostile: the body is shape-
 * checked field by field, and free text is REDACTED before it is stored —
 * a pasted API key or e-mail address must never reach the database or the
 * public GitHub issue the escalation opens. The redaction set is a compact
 * copy of the vendor-shaped patterns in src/modules/secrets.js; that module
 * is a scanner class over a file tree and is not importable from a Next
 * route, so the shapes are restated here and tests/feedback-loop.test.js
 * holds them to the same control pair (a token and an e-mail go, prose
 * stays).
 *
 * Pure CommonJS, no I/O — the route and the tests both load it directly.
 */

'use strict';

const MAX_TEXT_LEN = 1000;
const MAX_RAW_TEXT_LEN = 4000;
const MAX_SURFACE_LEN = 40;
const MAX_TIER_LEN = 40;
const MAX_SCAN_ID_LEN = 100;
const MAX_PAGE_LEN = 300;
const MAX_RULE_LEN = 120;

const RATINGS = new Set(['up', 'down']);
const SURFACE_RE = /^[a-z][a-z0-9-]*$/;
// `module` | `module:rule` — the .gatetestignore grammar src/core/ignore-file.js parses.
const RULE_RE = /^[A-Za-z][\w-]*(:[A-Za-z][\w./-]*)?$/;

// Vendor-shaped credentials — recognisable from the value alone.
const VENDOR_TOKEN_RES = [
  /(?<![A-Za-z0-9])[A-Za-z]{0,3}[sprk]k_(?:live|test)_[A-Za-z0-9]{8,}\b/g, // Stripe-style keys, a leading character allowed
  /\bAIza[A-Za-z0-9_-]{20,}/g,                          // Google API key
  /\bya29\.[A-Za-z0-9_-]{20,}/g,                       // Google OAuth access token
  /\bSG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}/g,      // SendGrid
  /(?<!\d)\d{8,10}:AA[A-Za-z0-9_-]{30,}/g,                  // Telegram bot token
  /\bSK[0-9a-f]{32}\b/g,                               // Twilio API key
  // Discord-shaped three-part token: 24+ . 6 . 27+ (base64url, with a capital somewhere).
  /(?<![A-Za-z0-9_-])(?=[A-Za-z0-9_.-]{0,100}[A-Z])[A-Za-z0-9_-]{24,}\.[A-Za-z0-9_-]{6}\.[A-Za-z0-9_-]{27,}/g,
  /\bsk-[A-Za-z0-9_-]{16,}/g,                           // sk-… API keys
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g,                    // GitHub tokens
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,                  // GitHub fine-grained
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,                     // AWS access key id (long-lived, STS)
  /\bwhsec_[A-Za-z0-9+/=_-]{6,}/g,                      // webhook signing secret (Stripe; Svix-style base64)
  /\bglpat-[A-Za-z0-9_-]{10,}/g,                        // GitLab personal access token
  /\bnpm_[A-Za-z0-9]{16,}/g,                            // npm token
  /\bxox[baprs]-[A-Za-z0-9-]{10,}/g,                    // Slack tokens
  /\bgtmcp_[A-Za-z0-9]{20,}\b/g,                        // our own hosted-MCP key
  // JWT: header, payload, and a signature of ANY length (or none: an unsigned token).
  /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]*)?/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/gi,              // Authorization headers
];
// A vendor match ends at its own character class; the token it starts runs on to the next
// whitespace, quote or bracket (`sk_live_abc!Rest`, `ghp_x.more`), so that tail goes with it.
// Sentence punctuation at the very end of the token stays.
const TOKEN_TAIL_RE = /[^\s"'`<>()[\]{},;]*/y;
function redactVendorTokens(input) {
  let s = input;
  for (const re of VENDOR_TOKEN_RES) {
    let out = '';
    let cursor = 0;
    for (const m of s.matchAll(re)) {
      if (m.index < cursor) continue;
      TOKEN_TAIL_RE.lastIndex = m.index + m[0].length;
      const tail = TOKEN_TAIL_RE.exec(s)[0].replace(/[.!?:]+$/, '');
      out += s.slice(cursor, m.index) + '[redacted]';
      cursor = m.index + m[0].length + tail.length;
    }
    s = out + s.slice(cursor);
  }
  return s;
}
// A value that is only a redaction marker (quoted, or with trailing punctuation) was handled
// by an earlier pass. One that starts with a marker and goes on still holds secret text.
const WHOLE_MARKER_RE = /^["'`]?\[redacted[^\]]*\]["'`]?[.,;:!?)]*$/;
function isWholeMarker(v) {
  return WHOLE_MARKER_RE.test(v);
}
// `Bearer <value>` of any length, except where the next word is ordinary prose
// ("the Bearer token header").
const BEARER_ANY_RE = /\bBearer\s+([A-Za-z0-9._~+/=-]+)/g;
const BEARER_PROSE = new Set(['token', 'tokens', 'auth', 'authentication', 'authorization', 'scheme', 'header', 'headers', 'is', 'in', 'the', 'a', 'an', 'and', 'or', 'of', 'for', 'with', 'not', 'to', 'on', 'as', 'are', 'was', 'missing', 'invalid', 'required']);
function redactBearer(s) {
  return s.replace(BEARER_ANY_RE, (m, v) => (BEARER_PROSE.has(v.toLowerCase()) ? m : '[redacted]'));
}
// user:pass@host inside a URL (user may be empty: redis://:pw@host; a
// password may itself contain '@', so it runs to the last '@' before a '/').
const URL_USERINFO_RE = /(?<![\w+.-])([a-z][a-z0-9+.-]*:\/\/)[^\s/@:]{0,128}:[^\s/]{1,200}@/gi;
// A database or broker URL: the password may hold '/' too, so it runs to the
// last '@' within 200 characters of the same word.
const DB_URL_USERINFO_RE = /(?<![\w+.-])((?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|rediss?|amqps?):\/\/)[^\s/@:]{0,128}:[^\s]{1,200}@/gi;
// A 40+ character run mixing letters and digits is key material, not prose.
const LONG_OPAQUE_RUN_RE = /[A-Za-z0-9+/_-]{40,}/g;
// A bare git id stays unless a credential word sits within 4 words before it or 3 after, on its line.
const HEX_CONTEXT = new Set(['token', 'key', 'secret', 'password', 'passwd', 'auth', 'authorization', 'credential', 'credentials', 'apikey']);
function namesSecret(words) {
  return words.some((w) => w && identifierSegments(w.replace(/[^A-Za-z0-9_-]/g, '')).some((g) => HEX_CONTEXT.has(g)));
}
function redactOpaqueRuns(s) {
  return s.replace(LONG_OPAQUE_RUN_RE, (m, at) => {
    if (!/\d/.test(m) || !/[A-Za-z]/.test(m)) return m;
    if (!GIT_HASH_RE.test(m)) return '[redacted]';
    // Markers and other ids are not words here, so redacting a neighbour never changes this answer.
    const words = (t) => t.split(/\s+/).filter((w) => w && !w.startsWith('[redacted') && !GIT_HASH_RE.test(w));
    const before = words(s.slice(Math.max(0, at - 200), at).split('\n').pop()).slice(-4);
    const after = words(s.slice(at + m.length, at + m.length + 200).split('\n')[0]).slice(0, 3);
    return namesSecret(before) || namesSecret(after) ? '[redacted]' : m;
  });
}
// A git object id (40 hex, or 64 for SHA-256) is an identifier people paste on purpose.
const GIT_HASH_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
// A lone base64 line of 40+ characters (the body of a key block pasted
// without its header). Over-redacts a 40+ letter identifier alone on a line.
const BASE64_LINE_RE = /^[ \t]*[A-Za-z0-9+/]{40,}={0,2}[ \t]*$/gm;
const PEM_END_RE = /-----END[^-\n]*-----/y;
const PEM_BEGIN_RE = /-----BEGIN[^-\n]*-----/y;
const PEM_STRAY_RE = /-----(?:BEGIN|END)[^-\n]*-----/g;
// The lookbehind starts a match only at the head of a run, so a long run with no '@' is scanned once, not once per character.
const EMAIL_RE = /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;

// Payment cards (PCI: a card number is never stored, mailed or logged). A
// candidate is a run of digit groups joined by 1-4 separator characters
// (whitespace of any kind incl. newlines and no-break space, . , _ / \ | and
// any Unicode dash or minus); it is a card only when 13-19 of its digits,
// starting and ending on a group boundary, pass the Luhn check. A long number
// that fails Luhn (order id, timestamp, phone) is prose and stays. Colons and
// brackets are NOT separators: "2026-10-28 09:00:00" is 14 digits and a
// clock time must not be eaten at Luhn's one-in-ten rate.
const CARD_SEP = String.raw`[\s.,_/\\|·•−\p{Pd}]`;
const CARD_RUN_RE = new RegExp(String.raw`\d+(?:${CARD_SEP}{1,4}\d+)*`, 'gu');
// Invisible characters people (and attackers, and copy-paste from banking apps
// and PDFs) put inside a group: every format character (zero-width space and
// joiners, word joiner, BOM, soft hyphen, LRM/RLM, invisible operators) and
// every control character except tab, newline and carriage return, which are
// separators. A combining mark touching a digit is dropped too.
const HIDDEN_RE = /[\p{Cf}\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/gu;
const MARK_BY_DIGIT_RE = /(?<=\p{Nd})\p{M}+|\p{M}+(?=\p{Nd})/gu;
// Card data written next to a number: a labelled CVV/CVC or expiry.
const CVV_VALUE = String.raw`(?:cvv2?|cvc2?|cid|csc|card\s+verification\s+(?:value|code|number)|security\s+code)(?:\s+(?:number|no\.?|code|value))?[\s:=#-]*(?:is[\s:=#-]+)?\d{3,4}(?!\d)`;
const EXPIRY_DATE = String.raw`(?<!\d)(?:0?[1-9]|1[0-2])\s*[/-]\s*(?:\d{4}|\d{2})(?!\d)`;
const EXPIRY_ALONE = String.raw`exp(?:iry|iration)?(?![a-z])(?:\s+date)?[\s:=#-]*(?:is[\s:=#-]+)?${EXPIRY_DATE}`;
// Beside a card, "expires 12/28" also counts; on its own it is a plan renewal.
const EXPIRY_BESIDE = String.raw`exp(?:iry|iration|ires)?(?![a-z])(?:\s+date)?[\s:=#-]*(?:is[\s:=#-]+)?${EXPIRY_DATE}`;
const CARD_CUE_VALUE = String.raw`(?:${CVV_VALUE}|${EXPIRY_BESIDE})`;
const CARD_SIDE = String.raw`[\s,;:/(-]*(?:and\s+)?${CARD_CUE_VALUE}`;
const CARD_BARE_EXPIRY = String.raw`[\s,;(]*(?:0[1-9]|1[0-2])\s*/\s*(?:\d{4}|\d{2})(?!\d)`;
const CARD_AFTER_RE = new RegExp(String.raw`^(?:${CARD_SIDE}|${CARD_BARE_EXPIRY})+`, 'i');
const CARD_BEFORE_RE = new RegExp(String.raw`(?:\b${CARD_CUE_VALUE}[\s,;:/-]*(?:and\s+)?)+$`, 'i');
// A labelled CVV or expiry is card data wherever it appears, card number or not.
const CARD_DATA_ALONE_RE = new RegExp(String.raw`\b(?:${CVV_VALUE}|${EXPIRY_ALONE})`, 'gi');

/**
 * Digit value of a decimal-digit code point (any script), or -1. Decimal digits
 * come in aligned runs of ten, so the value is the distance from the start of
 * the contiguous run, modulo ten.
 */
function digitValue(ch) {
  if (!/^\p{Nd}$/u.test(ch)) return -1;
  const cp = ch.codePointAt(0);
  let start = cp;
  while (/^\p{Nd}$/u.test(String.fromCodePoint(start - 1))) start--;
  return (cp - start) % 10;
}

/**
 * The string the card scan runs on: invisible characters removed, NFKC
 * (fullwidth and mathematical digits, no-break hyphen, compatibility forms),
 * then every remaining decimal digit of any script mapped to ASCII.
 */
function normaliseForCardScan(s) {
  if (!/[^\t\n\r\x20-\x7E]/.test(s)) return s;
  return s.replace(HIDDEN_RE, '').replace(MARK_BY_DIGIT_RE, '').normalize('NFKC').replace(/\p{Nd}/gu, (ch) => String(digitValue(ch)));
}

/** Luhn check over a string of ASCII digits. */
function luhnValid(digits) {
  let sum = 0;
  let dbl = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = digits.charCodeAt(i) - 48;
    if (dbl) { d *= 2; if (d > 9) d -= 9; }
    sum += d;
    dbl = !dbl;
  }
  return sum % 10 === 0;
}

/**
 * Absolute [start, end) spans of the digit-group runs inside one candidate
 * that pass Luhn at 13-19 digits. Every valid window counts and overlapping
 * windows merge: a stray leading group ("order 12345 4242 ...") that happens
 * to make a shorter window valid can never leave part of the real card
 * showing.
 */
function cardSpansIn(run, offset) {
  const groups = [...run.matchAll(/\d+/g)].map((m) => ({ start: offset + m.index, end: offset + m.index + m[0].length, digits: m[0] }));
  const spans = [];
  for (let a = 0; a < groups.length; a++) {
    let digits = '';
    for (let b = a; b < groups.length && digits.length + groups[b].digits.length <= 19; b++) {
      digits += groups[b].digits;
      if (digits.length < 13 || !luhnValid(digits)) continue;
      const last = spans[spans.length - 1];
      if (last && groups[a].start <= last[1]) last[1] = Math.max(last[1], groups[b].end);
      else spans.push([groups[a].start, groups[b].end]);
    }
  }
  return spans;
}

/**
 * Replace every payment-card number (and the CVV / expiry written next to
 * it) with [redacted-card]. The ONE card redactor: redactFeedbackText runs it
 * for the feedback and support-turn path, and the support store, the ticket
 * mail and the Ops reads call it on whatever they persist, send or show. It
 * collapses no whitespace and caps no length — callers keep their layout.
 * When a card is found the result is the NFKC-normalised text (zero-width
 * characters dropped, non-ASCII digits as ASCII) so the scan offsets line up
 * with what is returned; with no card the input comes back unchanged.
 *
 * @param {unknown} raw
 * @returns {string}
 */
function redactCardData(raw) {
  const original = typeof raw === 'string' ? raw : String(raw == null ? '' : raw);
  const s = normaliseForCardScan(original);
  const spans = [];
  for (const m of s.matchAll(CARD_RUN_RE)) spans.push(...cardSpansIn(m[0], m.index));
  let out = '';
  let last = 0;
  spans.forEach(([start, end], i) => {
    const before = CARD_BEFORE_RE.exec(s.slice(last, start));
    const after = CARD_AFTER_RE.exec(s.slice(end));
    const limit = i + 1 < spans.length ? spans[i + 1][0] : s.length;
    out += s.slice(last, before ? start - before[0].length : start) + '[redacted-card]';
    last = Math.min(after ? end + after[0].length : end, limit);
  });
  const redacted = (out + s.slice(last)).replace(CARD_DATA_ALONE_RE, '[redacted-card]');
  // Nothing found: hand back the caller's text byte for byte. Something found:
  // the normalised text (offsets line up; stored support text may be NFKC).
  return redacted === s ? original : redacted;
}


// ---- Identifier-keyed values (segments, not substrings: Doctrine 5) ------
// An identifier is split into lower-case segments on any non-alphanumeric
// character and on camelCase boundaries; it is secret-bearing when ONE segment
// is a credential word. `DB_PASSWORD`, `clientSecret`, `x-api-key`,
// `STRIPE_WEBHOOK` match; `monkey`, `passenger`, `author`, `passed` do not.
// `key` on its own counts, so `sort_key = 3` is over-redacted on purpose: text
// bound for a public issue may lose a character it did not need to lose, never
// leak one.
const SECRET_SEGMENTS = new Set([
  'pass', 'passwd', 'password', 'passphrase', 'pwd', 'pw', 'secret', 'secrets', 'token', 'tokens',
  'apikey', 'key', 'keys', 'credential', 'credentials', 'auth', 'authorization', 'authorisation',
  'bearer', 'webhook', 'private', 'sig', 'signature',
  'session', 'sessionid', 'sid', 'csrf', 'xsrf', 'otp', 'pin', 'jwt', 'pat', 'cookie',
]);
// Words that are ordinary English as often as they are credentials. Alone, followed by ": ",
// they need a secret-looking value ("key: sort order wrong" is prose).
const WEAK_SEGMENTS = new Set(['key', 'keys', 'auth', 'session', 'sid', 'pin', 'pat', 'cookie', 'private', 'bearer', 'webhook', 'sig', 'signature', 'secrets', 'tokens', 'credentials']);

function identifierSegments(name) {
  return name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/);
}

function isSecretIdentifier(name) {
  return identifierSegments(name).some((seg) => SECRET_SEGMENTS.has(seg));
}

// `identifier`, then either an assignment separator (optional closing quote
// of the key, `=`, `==`, `:`, `=>`, a percent-encoded `=` or `:`) or whitespace
// followed by a quote (the descriptive form `password "value"`). Only the key
// and separator are matched; the value is read by a sticky regex so a
// non-secret key never swallows a secret one inside its value
// (`next=password=x`). The lookbehind confines attempts to identifier starts,
// so the scan stays linear.
const KEYED_HEAD_RE = /(?<![\w.-])([A-Za-z_][\w.-]*)(?:(?:["'`]|&quot;|&#39;)?\s*(?:=>|={1,3}|:|%3[Dd]|%3[Aa])\s*|(\s+)(?=["'`]))/g;
// A quoted value, or a bare run; a quote inside a bare run belongs to the value only when a
// non-space follows it (`ab'cd`), so a closing backtick or quote after the value is left alone.
// A leading `Bearer `/`Basic `/`Token ` scheme word (the value may start on the next line) is part of the value.
const KEYED_VALUE_RE = /(?:(?:Bearer|Basic|Token)\s+)?(?:"[^"\n]*"?|'[^'\n]*'?|`[^`\n]*`?|[^\s"'`])(?:[^\s"'`]|["'`](?=\S)|"[^"\n]*"|'[^'\n]*'|`[^`\n]*`)*/iy;
const QUOTED_VALUE_RE = /(?:"[^"\n]+"?|'[^'\n]+'?|`[^`\n]+`?)/y;
const REST_OF_LINE_RE = /[^\n]*/y;
const BLOCK_SCALAR_RE = /(?:[ \t]*\n[ \t]+[^\n]*)+/y;
// Code, not data, and only these: the JSX attribute `key={expr}`, and a call or index on an
// identifier that repeats the key's own stem whose brackets hold nothing, a short lower-case
// identifier or the stem (`token = tokens[i]`, `session = getSession()`). Everything else
// under a secret key is redacted, a declaration (`const password = ...`) included.
const JSX_VALUE_RE = /^\{[^{}\s]*\}[>/]*$/;
// A right side rooted in a known code root and identifiers all the way: `process.env.X`, `req.body.x`, `this.x`.
const ROOTED_PATH_RE = /^(?:process\.env|req\.body|req\.query|req\.params|request|os\.environ|env|config|settings|this|self|options|opts|args|params|props)(?:\.[A-Za-z_$][\w$]*)+[;,)]*$/;
const CALL_HEAD_RE = /^([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)(?=[[(])/;
const CALL_GROUP_RE = /\[([^[\]\s]*)\]|\(([^()\s]*)\)|\.[A-Za-z_$][\w$]*/y;
const LITERAL_VALUES = new Set(['true', 'false', 'none', 'null', 'nil', 'undefined', 'nan', 'include', 'omit', 'same-origin', 'string', 'number', 'boolean', 'any', 'unknown', 'object', 'void', 'never', 'str', 'int', 'bool', 'float', 'bytes']);
// A value that stands for a value: dots, an ellipsis, <token>, a run of three or more x, ***, REDACTED.
const PLACEHOLDER_RE = /^(?:\$\{[A-Za-z_]\w*\}|\$[A-Z_][A-Z0-9_]*|[{[(]|\.{2,}|…+|<(?:redacted|token|secret|password|key|value|string|api[_-]?key|your[-_][a-z_-]+)>|[xX]{3,}|\*+|REDACTED|redacted|\[redacted[^\]]*\])$/;
function isPlaceholder(v) {
  return PLACEHOLDER_RE.test(v.replace(/^(?:Bearer|Basic|Token)\s+/i, '').replace(/^["'`]+|["'`,;)]+$/g, ''));
}
const SOURCE_EXT = new Set(['js', 'jsx', 'ts', 'tsx', 'mjs', 'cjs', 'json', 'py', 'rb', 'go', 'java', 'kt', 'rs', 'c', 'h', 'cc', 'cpp', 'cs', 'php', 'md', 'yml', 'yaml', 'toml', 'env', 'txt', 'sh', 'html', 'css', 'vue', 'svelte', 'tf', 'sql', 'xml', 'ini', 'cfg', 'conf', 'lock', 'swift', 'scala', 'ex', 'exs', 'dart', 'pem', 'key']);
// Ordinary words that follow "is" or a colon in a sentence about a credential.
const PROSE_WORDS = new Set([
  'required', 'missing', 'invalid', 'wrong', 'incorrect', 'empty', 'set', 'not', 'too', 'weak', 'expired', 'valid', 'hashed', 'stored',
  'the', 'a', 'an', 'unset', 'optional', 'used', 'sent', 'correct', 'in', 'on', 'also', 'still', 'being', 'always', 'never', 'only',
  'shown', 'visible', 'hidden', 'logged', 'blank', 'null', 'undefined', 'none', 'this', 'that', 'my', 'your', 'our', 'it', 'stale', 'ok',
]);

// Rule ids are `module:rule`; the `module` part is a name the engine's generated manifest lists
// (camelCase there, kebab in ids), or a hyphenated prefix of one (`cookie-sec` for cookieSecurity).
// Identity, not shape: `db-password:letmein` is a credential, `auth-bypass:idor-shadow` is a rule.
const kebab = (n) => n.replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase();
const MODULE_NAMES = (() => {
  try { return Object.keys(require('../../../src/core/module-manifest.js')).map(kebab); } catch { return []; }
})();
function isModuleName(left) {
  return MODULE_NAMES.includes(left) || (left.length >= 6 && left.includes('-') && MODULE_NAMES.some((n) => n.startsWith(left)));
}
function isRuleIdKey(s, at, name, head) {
  if (head.endsWith(':') && isModuleName(name)) return true;
  if (s[at - 1] !== ':') return false;
  const left = /([a-z][a-z0-9-]*)$/.exec(s.slice(Math.max(0, at - 60), at - 1));
  return Boolean(left) && isModuleName(left[1]);
}

/** A stop word suppresses only when it is the whole value; trailing !?. still counts as whole. */
function isProseWord(v) {
  return PROSE_WORDS.has(v.toLowerCase().replace(/[!?.]+$/, ''));
}

// Does one token look like key material rather than a word? Strong: a digit, an inner capital, or a
// symbol. Weak: 12+ plain characters, and then only when no lowercase prose word follows it.
// Three characters or fewer, or no letter or digit at all, is never a secret here.
const SYMBOL_RE = /[^A-Za-z0-9\s.,;:!?()'"[\]{}]/;
function looksSecret(value, strongOnly, followedByProse) {
  const v = value.replace(/[.!?,;:]+$/, '');
  if (v.length < 3 || !/[A-Za-z0-9]/.test(v) || v.startsWith('-') || isPlaceholder(v)) return false;
  if (/\d/.test(v) || /[a-z][A-Z]/.test(v) || SYMBOL_RE.test(v)) return true;
  return !strongOnly && v.length >= 12 && !followedByProse;
}
const LOWER_WORD_NEXT_RE = /^[ \t]+[a-z]+(?![\w-])/;

function isFileLine(name, head, s, end) {
  const dot = name.lastIndexOf('.');
  if (dot < 0 || !head.endsWith(':')) return false;
  if (!SOURCE_EXT.has(name.slice(dot + 1).toLowerCase())) return false;
  return /^\d+(?![\w-])/.test(s.slice(end, end + 12));
}

function isCookieHeader(name, s, at, head) {
  if (!/^(?:Set-)?cookie$/i.test(name) || !head.endsWith(':') && !/:\s+$/.test(head)) return false;
  return /^[CS]/.test(name) || at === 0 || s[at - 1] === '\n';
}

const COOKIE_ATTR_RE = /^(?:httponly|secure|samesite|path|domain|max-age|expires|priority|partitioned)\b/i;
/** A Cookie / Set-Cookie header value, pair by pair: values go, attribute names and placeholders stay. */
function redactCookiePairs(rest) {
  return rest.split(';').map((part) => {
    const lead = /^\s*/.exec(part)[0];
    const body = part.slice(lead.length);
    if (!body || COOKIE_ATTR_RE.test(body)) return part;
    const eq = body.indexOf('=');
    const value = eq < 0 ? body : body.slice(eq + 1);
    if (!value.trim() || isPlaceholder(value.trim())) return part;
    return lead + (eq < 0 ? '' : body.slice(0, eq + 1)) + '[redacted]';
  }).join(';');
}

function isQuietCode(name, head, value) {
  if (JSX_VALUE_RE.test(value)) return name === 'key' && head === 'key=';
  if (ROOTED_PATH_RE.test(value)) return true;
  const call = CALL_HEAD_RE.exec(value);
  if (!call) return false;
  const stem = call[1].toLowerCase();
  const stems = identifierSegments(name).filter((seg) => SECRET_SEGMENTS.has(seg));
  if (!stems.some((seg) => stem.includes(seg))) return false;
  let at = call[1].length;
  for (;;) {
    CALL_GROUP_RE.lastIndex = at;
    const g = CALL_GROUP_RE.exec(value);
    if (!g) break;
    const inner = g[1] !== undefined ? g[1] : g[2];
    if (inner && !/^(?:[A-Za-z]|idx|key|id|name)$/.test(inner)) return false;
    at += g[0].length;
  }
  return /^[;,)]*$/.test(value.slice(at));
}

/** `-e "DB_SECRET=Zq9 xTr4m"`: the key sits just inside an opening quote, so the value runs to the closing one. */
function openQuoteValue(s, at, name, end, value) {
  const q = s[at - 1];
  if (q !== '"' && q !== "'" || s[at + name.length] === q) return value;
  const close = s.indexOf(q, end);
  const nl = s.indexOf('\n', end);
  return close >= end && (nl < 0 || close < nl) ? s.slice(end, close) : value;
}

/** True when the keyed match is a sentence or other prose, so the value is left alone. */
function isQuietProse(name, head, value, after) {
  if (/^["'`]/.test(value)) return false;
  const bare = value.replace(/[`'".,;:)]+$/, '');
  if (LITERAL_VALUES.has(bare.toLowerCase())) return true;
  if (!/:\s/.test(head.slice(-4)) && !/:\s+$/.test(head)) return false;
  if (isProseWord(value)) return true;
  const segs = identifierSegments(name);
  return segs.length === 1 && WEAK_SEGMENTS.has(segs[0]) && !looksSecret(value, false, LOWER_WORD_NEXT_RE.test(after));
}

/** A key that is a standard HTTP header or fetch option name, not a credential: Access-Control-Allow-Credentials. */
const ACCESS_CONTROL_RE = /^access-control-(?:allow-(?:origin|credentials|headers|methods)|expose-headers|max-age|request-(?:headers|method))$/i;
// Two names from GitHub's OIDC that read as credentials and are not, each with the exact values
// it takes. The value is the word alone, or the word and the closing backtick of a Markdown code span
// followed by punctuation, whitespace or the end (the value reader runs on from that backtick into the
// next span, which is separate prose and is still scanned). Text joined on right after the backtick
// is part of the value and is redacted, as is any other value under these keys.
//   `id-token: write`  an Actions `permissions:` scope (read | write | none), not a token value
//   `token.actions.githubusercontent.com:sub`  a claim on that issuer, named in trust policies
const ACTIONS_PERMISSION_RE = /^(?:read|write|none)(?:$|`[.,;:!?)]*$|`\s)/;
const ACTIONS_OIDC_CLAIM_RE = /^(?:sub|aud|iss|repository|repository_owner|repository_id|ref|ref_type|environment|job_workflow_ref|workflow_ref|actor)(?:$|`[.,;:!?)]*$|`\s)/;
function isStandardName(name, value) {
  if (/^id-token$/i.test(name)) return ACTIONS_PERMISSION_RE.test(value);
  if (name === 'token.actions.githubusercontent.com') return ACTIONS_OIDC_CLAIM_RE.test(value);
  if (!ACCESS_CONTROL_RE.test(name)) return false;
  return !/credentials$/i.test(name) || /^(?:true|false)$/.test(value);
}

const TYPED_SEP_RE = /[ \t]*={1,3}[ \t]*/y;
const TYPE_WORDS = new Set(['string', 'number', 'boolean', 'any', 'unknown', 'object', 'str', 'int', 'bool', 'float', 'bytes']);
/** `password: string = hunter2x`: a type word then `=` and a value; the value goes, the type stays. */
function typedAssignment(s, end, value) {
  if (!TYPE_WORDS.has(value.toLowerCase())) return null;
  TYPED_SEP_RE.lastIndex = end + value.length;
  const sep = TYPED_SEP_RE.exec(s);
  if (!sep) return null;
  KEYED_VALUE_RE.lastIndex = end + value.length + sep[0].length;
  const v = KEYED_VALUE_RE.exec(s);
  if (!v || !v[0] || isPlaceholder(v[0]) || isWholeMarker(v[0])) return null;
  return [value.length + sep[0].length + v[0].length, value + sep[0] + '[redacted]'];
}

// The same key-head shape, searched (not iterated) inside one value.
const KEYED_HEAD_IN_VALUE_RE = new RegExp(KEYED_HEAD_RE.source, 'g');
/** A value read across a quote or a Markdown code span can run over the next key (`password: x` and
 *  `token: y`). The cursor then jumps past that key's head and its secret comes back unkeyed. Once
 *  the value holds whitespace, it ends where the next secret key's head begins; that key is then
 *  redacted on its own. Each value is searched once and values never overlap, so the scan stays linear. */
function cutBeforeNextSecretKey(s, end, len) {
  const stop = end + len;
  const space = s.slice(end, stop).search(/\s/);
  if (space < 0) return len;
  KEYED_HEAD_IN_VALUE_RE.lastIndex = end + space;
  for (let m = KEYED_HEAD_IN_VALUE_RE.exec(s); m && m.index < stop; m = KEYED_HEAD_IN_VALUE_RE.exec(s)) {
    if (isSecretIdentifier(m[1])) return m.index - end;
  }
  return len;
}

/** [length of the value after the key, replacement text] for what must go, or null to leave this match alone. */
function keyedValueSpan(s, m, end) {
  const name = m[1];
  const descriptive = m[2] !== undefined;
  if (isFileLine(name, m[0], s, end) || isRuleIdKey(s, m.index, name, m[0])) return null;
  const segs = identifierSegments(name);
  let re = KEYED_VALUE_RE;
  if (descriptive) re = QUOTED_VALUE_RE;
  else if (isCookieHeader(name, s, m.index, m[0])) re = REST_OF_LINE_RE;
  re.lastIndex = end;
  const v = re.exec(s);
  if (!v || !v[0] || isWholeMarker(v[0])) return null;
  if (re === REST_OF_LINE_RE) {
    const text = redactCookiePairs(v[0]);
    return text === v[0] ? null : [v[0].length, text];
  }
  if (descriptive) {
    // `cookie "sid"` names a cookie; `token '%'` is not a secret.
    const inner = v[0].replace(/^["'`]|["'`]$/g, '');
    const code = v[0].startsWith('`') && /[\s:]/.test(inner);
    return code || segs.includes('cookie') || inner.length < 3 || !/[A-Za-z0-9]/.test(inner) || isPlaceholder(v[0]) ? null : [v[0].length, '[redacted]'];
  }
  const value = openQuoteValue(s, m.index, name, end, v[0]);
  if (isStandardName(name, value) || isPlaceholder(value) || isQuietCode(name, m[0], value)) return null;
  const typed = typedAssignment(s, end, value);
  if (typed) return typed;
  if (isQuietProse(name, m[0], value, s.slice(end + value.length, end + value.length + 40))) return null;
  let len = cutBeforeNextSecretKey(s, end, value.length);
  if (/^[|>][+-]?$/.test(value)) { BLOCK_SCALAR_RE.lastIndex = end + len; const b = BLOCK_SCALAR_RE.exec(s); if (b) len += b[0].length; }
  return [len, '[redacted]'];
}

function redactKeyedValues(s) {
  let out = '';
  let cursor = 0;
  for (const m of s.matchAll(KEYED_HEAD_RE)) {
    if (m.index < cursor || !isSecretIdentifier(m[1])) continue;
    const end = m.index + m[0].length;
    const span = keyedValueSpan(s, m, end);
    if (!span) continue;
    out += s.slice(cursor, m.index) + m[0] + span[1];
    cursor = end + span[0];
  }
  return out + s.slice(cursor);
}

// ---- Command lines and prose ---------------------------------------------
// Each regex restates the flag value: a quoted string, or a run not starting
// with '-'. Literals, not built strings, so the scanner can read them. The
// value may start on the next line.
const LONG_FLAG_RE = /(?<![\w-])--([A-Za-z][A-Za-z0-9_-]*)(=|\s+(?:\\\s+)?)("[^"\n]*"?|'[^'\n]*'?|`[^`\n]*`?|[^\s"'`-]\S*)/g;
const USER_FLAG_RE = /(?<![\w-])(-u\s+(?:\\\s+)?|--user(?:=|\s+(?:\\\s+)?))("[^"\n]*"?|'[^'\n]*'?|`[^`\n]*`?|[^\s"'`-]\S*)/g;
const CLIENT_P_RE = /\b(mysql|MYSQL|Mysql|mysqladmin|MYSQLADMIN|mysqldump|MYSQLDUMP|mysqlimport|mariadb|MARIADB|psql|PSQL|Psql|pg_dump|PG_DUMP|pg_dumpall|pg_restore|redis-cli|REDIS-CLI|mongo|MONGO|mongosh|mongodump|mongorestore|sshpass|SSHPASS)\b([^\n|;&]{0,300}?\s)-p(?:\s+(?:\\\s+)?|(?=[^\s-]))("[^"\n]*"?|'[^'\n]*'?|`[^`\n]*`?|[^\s"'`-]\S*)/g;
const FLAG_PROSE = new Set(['flag', 'option', 'argument', 'param', 'parameter', 'instead', 'is', 'and', 'or', 'in', 'on', 'to', 'the', 'a', 'an', 'not', 'required', 'missing']);
const FLAG_KEY_PREFIX = new Set(['api', 'access', 'private', 'secret', 'client']);
const FLAG_SEGMENTS = new Set(['password', 'passwd', 'pwd', 'pass', 'passphrase', 'secret', 'secrets', 'token', 'tokens', 'auth', 'authorization', 'credential', 'credentials', 'apikey']);

/** A long flag carries a secret when a name segment is a credential word (`key` only after api/access/private/secret/client). */
function isSecretFlag(name) {
  const parts = name.toLowerCase().split(/[-_]+/);
  return parts.some((p, i) => FLAG_SEGMENTS.has(p) || (p === 'key' && i > 0 && FLAG_KEY_PREFIX.has(parts[i - 1])));
}

function redactFlags(s) {
  return s
    .replace(LONG_FLAG_RE, (m, name, sep, v) => {
      if (!isSecretFlag(name) || isWholeMarker(v)) return m;
      if (sep !== '=' && FLAG_PROSE.has(v.toLowerCase())) return m;
      return `--${name}${sep}[redacted]`;
    })
    .replace(USER_FLAG_RE, (m, head, v) => (!isWholeMarker(v) && (/^[^\s:]*:/.test(v) || head.startsWith('--')) ? head + '[redacted]' : m))
    .replace(CLIENT_P_RE, (m, client, mid, v) => (isWholeMarker(v) || (/^(?:psql|pg_)/i.test(client) && /^\d{1,5}$/.test(v)) ? m : `${client}${mid}-p [redacted]`));
}

// netrc: `machine h login u password x`.
const NETRC_RE = /\b(login\s+\S+\s+password\s+)("[^"\n]*"?|'[^'\n]*'?|\S+)/g;
// "the password is x", "token was x", "password is: x", "password -> x", "Password - x".
const PROSE_IS_RE = /(?<![\w.-])(?:pass(?:word|wd|phrase)|pwd|pw|secret|token|pin|otp|jwt|pat|sid|api[ _-]?key|credentials?)[ \t]+(?:(?:is|was)[ \t]*:?|->|=>)[ \t]+("[^"\n]+"?|'[^'\n]+'?|`[^`\n]+`?|[^\s"'`]+)([ \t]+[a-z]+(?![\w-]))?/gi;
// "password (x)" and "pw x" / "token x" / "api key x" (a bare word after the credential word).
// "password - x" / "Password \u2014 x": a dash form counts only for a secret-looking last token on the line,
// or one followed by punctuation ("pin \u2014 supply-chain risk" is a sentence).
const PROSE_DASH_RE = /(?<![\w.-])(?:pass(?:word|wd|phrase)|pwd|pw|secret|token|pin|otp|jwt|pat|sid|api[ _-]?key|credentials?)[ \t]+[-\u2013\u2014][ \t]+([^\s"'`]+)(?=[ \t]*(?:[.,;:!?)]|$))/gim;
const PROSE_PAREN_RE = /(?<![\w.-])(?:pass(?:word|wd|phrase)|pwd|pw|secret|token|pin|otp|api[ _-]?key)[ \t]+\(([^()\s]{3,100})\)/gi;
const PROSE_BARE_RE = /(?<![\w.-])(?:pass(?:word|wd|phrase)|pwd|pw|secret|token|pin|otp|api[ _-]?key)[ \t]+([^\s"'`()]{3,})/gi;

function redactProse(s) {
  return s
    .replace(NETRC_RE, '$1[redacted]')
    .replace(PROSE_IS_RE, (m, v, next) => {
      if (isWholeMarker(v) || isProseWord(v.replace(/^["'`]|["'`]$/g, ''))) return m;
      const tail = /^["'`]/.test(v) ? '' : (v.match(/[.!?,;:]+$/) || [''])[0];
      const body = /^["'`]/.test(v) || looksSecret(v, false, next !== undefined);
      if (!body) return m;
      return m.slice(0, m.length - v.length - (next || '').length) + '[redacted]' + tail + (next || '');
    })
    .replace(PROSE_DASH_RE, (m, v) => (!isWholeMarker(v) && looksSecret(v, true) ? m.slice(0, m.length - v.length) + '[redacted]' + (v.match(/[.,;:!?)]+$/) || [''])[0] : m))
    .replace(PROSE_PAREN_RE, (m, v) => (!isWholeMarker(v) && looksSecret(v, true) ? m.slice(0, m.length - v.length - 1) + '[redacted])' : m))
    .replace(PROSE_BARE_RE, (m, v) => (isWholeMarker(v) || !looksSecret(v, true) ? m : m.slice(0, m.length - v.length) + '[redacted]'));
}

/**
 * PEM blocks, linear: from each BEGIN marker to its END marker (or, with no
 * END, to the end of the text: a header pasted alone is followed by key
 * material we cannot see the edge of), then any stray BEGIN/END marker line.
 */
function redactPem(s) {
  let out = '';
  let cursor = 0;
  let from = 0;
  for (;;) {
    const at = s.indexOf('-----BEGIN', from);
    if (at < 0) break;
    PEM_BEGIN_RE.lastIndex = at;
    const head = PEM_BEGIN_RE.exec(s);
    if (!head) { from = at + 10; continue; }
    const endAt = s.indexOf('-----END', at + head[0].length);
    let stop = s.length;
    if (endAt >= 0) {
      PEM_END_RE.lastIndex = endAt;
      const tail = PEM_END_RE.exec(s);
      stop = tail ? endAt + tail[0].length : endAt + 8;
    }
    out += s.slice(cursor, at) + '[redacted]';
    cursor = stop;
    from = stop;
  }
  return (out + s.slice(cursor)).replace(PEM_STRAY_RE, '[redacted]');
}

/**
 * Cut over-long input at the last whitespace at or before the cap, so a token
 * is never left as a recognisable prefix; with no whitespace in the last 200
 * characters, back off to 200 short of the cap.
 */
function cutRaw(raw) {
  if (raw.length <= MAX_RAW_TEXT_LEN) return raw;
  for (let i = MAX_RAW_TEXT_LEN; i >= MAX_RAW_TEXT_LEN - 200; i--) {
    if (/\s/.test(raw[i])) return raw.slice(0, i);
  }
  return raw.slice(0, MAX_RAW_TEXT_LEN - 200);
}

/**
 * Strip anything that looks like a credential or an e-mail address, then
 * cap the result. Returns null for empty / non-string input.
 *
 * @param {unknown} raw
 * @returns {string | null}
 */
function redactFeedbackText(raw) {
  if (typeof raw !== 'string') return null;
  // Drop control characters (keep tab / newline for the whitespace collapse
  // below). Unicode property escape, not `\u` ranges — the homoglyph rule
  // reads escaped control characters in a regex literal as the characters.
  let cur = cutRaw(raw).replace(/(?![\t\n\r])\p{Cc}/gu, '');
  let out = '';
  // Collapsing newlines can put a key next to a value it was not beside; run
  // again on the result until it stops changing, so redact(redact(x)) is
  // redact(x). Text with nothing to redact settles in one round.
  for (let round = 0; round < 4; round++) {
    const pre = redactRound(cur);
    out = pre.replace(/\s+/g, ' ').trim().slice(0, MAX_TEXT_LEN);
    if (out === cur) break;
    cur = out;
  }
  return out || null;
}

function redactRound(input) {
  let s = redactPem(input);
  s = redactVendorTokens(s);
  s = redactBearer(s);
  s = s.replace(DB_URL_USERINFO_RE, '$1[redacted]@').replace(URL_USERINFO_RE, '$1[redacted]@');
  s = redactFlags(s);
  s = redactKeyedValues(s);
  s = redactProse(s);
  s = s.replace(EMAIL_RE, '[redacted-email]');
  s = redactCardData(s);
  return redactOpaqueRuns(s).replace(BASE64_LINE_RE, (m) => (GIT_HASH_RE.test(m.trim()) ? m : '[redacted]'));
}

function optionalString(value, max, field, errors) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string') { errors.push(`${field} must be a string`); return null; }
  const trimmed = value.trim();
  if (trimmed.length > max) { errors.push(`${field} too long (max ${max} chars)`); return null; }
  return trimmed || null;
}

/**
 * Shape-check a feedback body. Returns the normalised, REDACTED event or
 * the 400 the route should send. `page` is reduced to its path — a query
 * string can carry a Stripe session id and belongs to nobody's feedback row.
 *
 * @param {unknown} body
 * @returns {{ ok: true, event: object } | { ok: false, status: 400, error: string }}
 */
function validateFeedbackBody(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, status: 400, error: 'Invalid request body' };
  }
  const errors = [];
  const surface = typeof body.surface === 'string' ? body.surface.trim().toLowerCase() : '';
  if (!surface) errors.push('missing required field: surface');
  else if (surface.length > MAX_SURFACE_LEN || !SURFACE_RE.test(surface)) errors.push('invalid surface');

  const rating = typeof body.rating === 'string' ? body.rating.trim().toLowerCase() : '';
  if (!rating) errors.push('missing required field: rating');
  else if (!RATINGS.has(rating)) errors.push('invalid rating — expected "up" or "down"');

  const tier = optionalString(body.tier, MAX_TIER_LEN, 'tier', errors);
  const scanId = optionalString(body.scanId, MAX_SCAN_ID_LEN, 'scanId', errors);
  // A rule that does not parse as `module` / `module:rule` is dropped, not
  // rejected — the text still records the complaint; the escalation just
  // cannot key an issue on it.
  const ruleRaw = optionalString(body.rule, MAX_RULE_LEN, 'rule', errors);
  const rule = ruleRaw && RULE_RE.test(ruleRaw) ? ruleRaw : null;
  let page = optionalString(body.page, MAX_PAGE_LEN, 'page', errors);
  if (page) page = page.split(/[?#]/)[0] || null;
  if (body.text !== undefined && body.text !== null && typeof body.text !== 'string') errors.push('text must be a string');

  if (errors.length) return { ok: false, status: 400, error: errors.join('; ') };
  return {
    ok: true,
    event: { surface, rating, tier, scanId, rule, page, text: redactFeedbackText(body.text) },
  };
}

module.exports = {
  redactFeedbackText,
  redactCardData,
  luhnValid,
  validateFeedbackBody,
  MAX_TEXT_LEN,
  RATINGS,
  RULE_RE,
};
