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
  /\bsk-[A-Za-z0-9_-]{16,}/g,                           // sk-… API keys
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g,                    // GitHub tokens
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,                  // GitHub fine-grained
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,                     // AWS access key id (long-lived, STS)
  /\bwhsec_[A-Za-z0-9]{6,}/g,                           // Stripe webhook signing secret
  /\bglpat-[A-Za-z0-9_-]{10,}/g,                        // GitLab personal access token
  /\bnpm_[A-Za-z0-9]{16,}/g,                            // npm token
  /\bxox[baprs]-[A-Za-z0-9-]{10,}/g,                    // Slack tokens
  /\bgtmcp_[A-Za-z0-9]{20,}\b/g,                        // our own hosted-MCP key
  // JWT: header, payload, and a signature of ANY length (or none: an unsigned token).
  /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]*)?/g,
  /\bBearer[ \t]+[A-Za-z0-9._~+/=-]{16,}/gi,            // Authorization headers
];
// `Bearer <value>` of any length, except where the next word is ordinary prose
// ("the Bearer token header").
const BEARER_ANY_RE = /\bBearer[ \t]+([A-Za-z0-9._~+/=-]+)/g;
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
const LONG_OPAQUE_RE = /\b(?=[A-Za-z0-9+/_-]*\d)(?=[A-Za-z0-9+/_-]*[A-Za-z])[A-Za-z0-9+/_-]{40,}\b/g;
// A git object id (40 hex, or 64 for SHA-256) is an identifier people paste on purpose.
const GIT_HASH_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
// A lone base64 line of 40+ characters (the body of a key block pasted
// without its header). Over-redacts a 40+ letter identifier alone on a line.
const BASE64_LINE_RE = /^[ \t]*[A-Za-z0-9+/]{40,}={0,2}[ \t]*$/gm;
const PEM_END_RE = /-----END[^-\n]*-----/y;
const PEM_BEGIN_RE = /-----BEGIN[^-\n]*-----/y;
const PEM_STRAY_RE = /-----(?:BEGIN|END)[^-\n]*-----/g;
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;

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
// of the key, `=`, `==`, `:`, `=>`) or whitespace followed by a quote (the
// descriptive form `password "value"`). Only the key and separator are
// matched; the value is read by a sticky regex so a non-secret key never
// swallows a secret one inside its value (`next=password=x`). The lookbehind
// confines attempts to identifier starts, so the scan stays linear.
const KEYED_HEAD_RE = /(?<![\w.-])([A-Za-z_][\w.-]*)(?:["'`]?\s*(?:=>|={1,3}|:)\s*|(\s+)(?=["'`]))/g;
// A quoted value (closing quote optional: an unterminated one runs to the end
// of the line), or a bare run; a leading `Bearer `/`Basic `/`Token ` scheme
// word is part of the value. Any length >= 1.
const KEYED_VALUE_RE = /(?:(?:Bearer|Basic|Token)[ \t]+)?(?:[^\s"'`]|"[^"\n]*"?|'[^'\n]*'?|`[^`\n]*`?)+/iy;
const QUOTED_VALUE_RE = /(?:"[^"\n]+"?|'[^'\n]+'?|`[^`\n]+`?)/y;
const REST_OF_LINE_RE = /[^\n]+/y;
// A value that is code, not data: a JSX expression `{item.id}` or an index /
// call chain `tokens[i]`, `getToken()`. Plain `a.b` is NOT skipped: a dotted
// secret is still a secret.
const CODE_VALUE_RE = /^(?:\{[^{}\s]*\}[>/]*|[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*(?:\[[\w$.'"-]*\]|\([^()\s]*\))(?:\.[A-Za-z_$][\w$]*|\[[\w$.'"-]*\]|\([^()\s]*\))*[;,)]*)$/;

function redactKeyedValues(s) {
  let out = '';
  let cursor = 0;
  for (const m of s.matchAll(KEYED_HEAD_RE)) {
    const end = m.index + m[0].length;
    if (m.index < cursor || !isSecretIdentifier(m[1])) continue;
    // `src/auth.js:12: msg` is a file and a line number, not a key and a value.
    if (m[1].includes('.') && m[0].endsWith(':') && /\d/.test(s[end] || '')) continue;
    const descriptive = m[2] !== undefined;
    const re = descriptive ? QUOTED_VALUE_RE : (identifierSegments(m[1]).includes('cookie') ? REST_OF_LINE_RE : KEYED_VALUE_RE);
    re.lastIndex = end;
    const v = re.exec(s);
    if (!v) continue;
    if (!descriptive && CODE_VALUE_RE.test(v[0])) continue;
    out += s.slice(cursor, m.index) + m[0] + '[redacted]';
    cursor = end + v[0].length;
  }
  return out + s.slice(cursor);
}

// ---- Command lines and prose ---------------------------------------------
// A value after a credential flag (`--password x`, `--api-key=x`, `-u user:pw`)
// and after `-p` only on a line that starts a known client.
// Each regex restates the flag value: a quoted string, or a run not starting
// with '-'. Literals, not built strings, so the scanner can read them.
const CRED_FLAG_RE = /(?<![\w-])(--(?:password|passwd|pass|passphrase|token|secret|api-?key|access-?token|auth-?token|client-?secret|private-?key)(?:=|[ \t]+))("[^"\n]*"?|'[^'\n]*'?|`[^`\n]*`?|[^\s"'`-]\S*)/gi;
const USER_FLAG_RE = /(?<![\w-])(-u[ \t]+|--user(?:=|[ \t]+))("[^"\n]*"?|'[^'\n]*'?|`[^`\n]*`?|[^\s"'`-]\S*)/g;
const CLIENT_P_RE = /\b(mysql|mysqldump|mariadb|psql|redis-cli|mongo|mongosh|sshpass)\b([^\n|;&]{0,300}?\s)-p(?:[ \t]+|(?=[^\s-]))("[^"\n]*"?|'[^'\n]*'?|`[^`\n]*`?|[^\s"'`-]\S*)/g;
const FLAG_PROSE = new Set(['flag', 'option', 'argument', 'param', 'parameter', 'instead', 'is', 'and', 'or', 'in', 'on', 'to', 'the', 'a', 'an', 'not', 'required', 'missing']);

function redactFlags(s) {
  return s
    .replace(CRED_FLAG_RE, (m, head, v) => (head.endsWith('=') || !FLAG_PROSE.has(v.toLowerCase()) ? head + '[redacted]' : m))
    .replace(USER_FLAG_RE, (m, head, v) => (/^[^\s:]*:/.test(v) || head.startsWith('--') ? head + '[redacted]' : m))
    .replace(CLIENT_P_RE, (m, client, mid, v) => (client === 'psql' && /^\d{1,5}$/.test(v) ? m : `${client}${mid}-p [redacted]`));
}

// "the password is x", "token was x": a credential word, `is` / `was`, then a
// value that is not an ordinary word.
const PROSE_RE = /(?<![\w.-])(?:pass(?:word|wd|phrase)|pwd|pw|secret|token|pin|otp|jwt|pat|sid|api[ _-]?key|credentials?)[ \t]+(?:is|was)[ \t]+("[^"\n]+"?|'[^'\n]+'?|`[^`\n]+`?|[^\s"'`,;]+)/gi;
const PROSE_WORDS = new Set([
  'required', 'missing', 'invalid', 'wrong', 'incorrect', 'empty', 'set', 'not', 'too', 'weak', 'expired', 'valid', 'hashed', 'stored',
  'the', 'a', 'an', 'unset', 'optional', 'used', 'sent', 'correct', 'in', 'on', 'also', 'still', 'being', 'always', 'never', 'only',
  'shown', 'visible', 'hidden', 'logged', 'blank', 'null', 'undefined', 'none', 'this', 'that', 'my', 'your', 'our', 'it', 'stale',
]);

function redactProse(s) {
  return s.replace(PROSE_RE, (m, v) => {
    if (PROSE_WORDS.has(v.toLowerCase().replace(/[.!?]+$/, ''))) return m;
    const tail = /^["'`]/.test(v) ? '' : (v.match(/[.!?]+$/) || [''])[0];
    return m.slice(0, m.length - v.length) + '[redacted]' + tail;
  });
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
  let s = raw.slice(0, MAX_RAW_TEXT_LEN).replace(/(?![\t\n\r])\p{Cc}/gu, '');
  s = redactPem(s);
  for (const re of VENDOR_TOKEN_RES) s = s.replace(re, '[redacted]');
  s = redactBearer(s);
  s = s.replace(DB_URL_USERINFO_RE, '$1[redacted]@').replace(URL_USERINFO_RE, '$1[redacted]@');
  s = redactFlags(s);
  s = redactKeyedValues(s);
  s = redactProse(s);
  s = s.replace(EMAIL_RE, '[redacted-email]');
  s = redactCardData(s);
  s = s.replace(LONG_OPAQUE_RE, (m) => (GIT_HASH_RE.test(m) ? m : '[redacted]')).replace(BASE64_LINE_RE, '[redacted]');
  s = s.replace(/\s+/g, ' ').trim();
  if (!s) return null;
  return s.slice(0, MAX_TEXT_LEN);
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
