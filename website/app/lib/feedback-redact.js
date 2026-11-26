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

const {
  isWholeMarker, isProseWord, looksSecret, secretKeyHeadAt, cutBeforeNextSecretKey, redactKeyedValues,
  isReadableValue, isStructureWord,
} = require('./feedback-redact-keyed');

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
  /\bpypi-AgEIcHlwaS5vcmc[A-Za-z0-9_-]{20,}/g,          // PyPI upload token
  /\bxox[baprs]-[A-Za-z0-9-]{10,}/g,                    // Slack tokens
  /\bgtmcp_[A-Za-z0-9]{20,}\b/g,                        // our own hosted-MCP key
  // JWT: header, payload, and a signature of ANY length (or none: an unsigned token).
  /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]*)?/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/gi,              // Authorization headers
];
// A vendor match ends at its own character class; the token it starts runs on to the next
// whitespace, quote or bracket (`sk_live_abc!Rest`, `ghp_x.more`), so that tail goes with it.
// Sentence punctuation at the very end of the token stays, and the tail stops before a secret key's
// head glued on after it (`Bearer abcdefghijklmnop:SECRET=x`), which the keyed pass then reads.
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
      // A cut inside the match itself is a key head after `Bearer ` (`Bearer token.x:y`): it is left too.
      const cut = cutBeforeNextSecretKey(s, m.index, m[0].length + tail.length);
      cursor = m.index + (cut > 0 ? cut : m[0].length);
    }
    s = out + s.slice(cursor);
  }
  return s;
}
// `Bearer <value>` of any length, except where the next word is ordinary prose
// ("the Bearer token header").
const BEARER_ANY_RE = /\bBearer\s+([A-Za-z0-9._~+/=-]+)/g;
const BEARER_PROSE = new Set(['token', 'tokens', 'auth', 'authentication', 'authorization', 'scheme', 'header', 'headers', 'is', 'in', 'the', 'a', 'an', 'and', 'or', 'of', 'for', 'with', 'not', 'to', 'on', 'as', 'are', 'was', 'missing', 'invalid', 'required']);
// `Bearer password="x"`, `Bearer token: x`: the word is a secret key's head, so the keyed pass reads
// its value; redacting the head alone would leave the value with no key in front of it.
function redactBearer(s) {
  return s.replace(BEARER_ANY_RE, (m, v, at) => {
    if (BEARER_PROSE.has(v.toLowerCase())) return m;
    return secretKeyHeadAt(s, at + m.length - v.length) === v.split('=')[0] ? m : '[redacted]';
  });
}
// user:pass@host inside a URL (user may be empty: redis://:pw@host; a password may itself contain
// '@', so it runs to the last '@' before a '/'). The scheme is the whole run of scheme characters
// before `://`, so `-https://`, `.https://` and `+https://` are read as main reads them, and each run
// is tried once; nothing is capped, as main caps nothing.
const URL_USERINFO_RE = /(?<![\w+.-])([\w+.-]*:\/\/)[^\s/@:]*:[^\s/]+@/gi;
// A database or broker URL: the password may hold '/' too, so it runs to the last '@' of the same
// word. Read per word (one scan each), not by a pattern that would rescan the word from every scheme.
const DB_SCHEME_RE = /\b(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|rediss?|amqps?):\/\//i;
function redactDbUserinfo(s) {
  return s.replace(/\S+/g, (word) => {
    const scheme = word.includes('://') && DB_SCHEME_RE.exec(word);
    if (!scheme) return word;
    const from = scheme.index + scheme[0].length;
    const at = word.lastIndexOf('@');
    const colon = word.indexOf(':', from);
    const slash = word.indexOf('/', from);
    if (at <= from || colon < 0 || colon > at || (slash >= 0 && slash < colon)) return word;
    return `${word.slice(0, from)}[redacted]${word.slice(at)}`;
  });
}
// A 40+ character run mixing letters and digits is key material, not prose.
const LONG_OPAQUE_RUN_RE = /[A-Za-z0-9+/_-]{40,}/g;
// A git object id goes too: main redacts it, and its shape is a 40-hex token's (review of a668d44e).
function redactOpaqueRuns(s) {
  return s.replace(LONG_OPAQUE_RUN_RE, (m) => (/\d/.test(m) && /[A-Za-z]/.test(m) ? '[redacted]' : m));
}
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


// ---- Command lines and prose ---------------------------------------------
// Each regex restates the flag value: a quoted string, or a run not starting
// with '-'. Literals, not built strings, so the scanner can read them. The
// value may start on the next line.
const LONG_FLAG_RE = /(?<![\w-])--([A-Za-z][A-Za-z0-9_-]*)(=|\s+(?:\\\s+)?)("[^"\n]*"?|'[^'\n]*'?|`[^`\n]*`?|[^\s"'`:=-]\S*)/g;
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
    .replace(LONG_FLAG_RE, (m, name, sep, v, at) => {
      if (!isSecretFlag(name) || isWholeMarker(v)) return m;
      if (sep !== '=' && FLAG_PROSE.has(v.toLowerCase())) return m;
      const len = cutBeforeNextSecretKey(s, at + m.length - v.length, v.length);
      return len ? `--${name}${sep}[redacted]${v.slice(len)}` : m;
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

function redactProse(input) {
  const s = input
    .replace(NETRC_RE, '$1[redacted]')
    .replace(PROSE_IS_RE, (m, v, next) => {
      if (isWholeMarker(v) || isProseWord(v.replace(/^["'`]|["'`]$/g, ''))) return m;
      const tail = /^["'`]/.test(v) ? '' : (v.match(/[.!?,;:]+$/) || [''])[0];
      const body = /^["'`]/.test(v) || looksSecret(v, false, next !== undefined);
      if (!body) return m;
      return m.slice(0, m.length - v.length - (next || '').length) + '[redacted]' + tail + (next || '');
    })
    .replace(PROSE_DASH_RE, (m, v) => (!isWholeMarker(v) && looksSecret(v, true) ? m.slice(0, m.length - v.length) + '[redacted]' + (v.match(/[.,;:!?)]+$/) || [''])[0] : m))
    .replace(PROSE_PAREN_RE, (m, v) => (!isWholeMarker(v) && looksSecret(v, true) ? m.slice(0, m.length - v.length - 1) + '[redacted])' : m));
  // A bare run can hold a key glued on after it (`pwd :x`id-token: y`): it ends before that key's head.
  return s.replace(PROSE_BARE_RE, (m, v, at) => {
    if (isWholeMarker(v) || !looksSecret(v, true)) return m;
    const len = cutBeforeNextSecretKey(s, at + m.length - v.length, v.length);
    return len ? m.slice(0, m.length - v.length) + '[redacted]' + v.slice(len) : m;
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
  const original = cutRaw(raw).replace(/(?![\t\n\r])\p{Cc}/gu, '');
  let out = settle(original);
  // The safety net, on the original text first, then on the output itself (what main would
  // remove from it), with the passes run again after each change, so the output stays a fixed point.
  let source = original;
  for (let round = 0; round < 5; round++) {
    const netted = keepMainRedactions(source, out);
    if (netted !== out) out = settle(netted);
    else if (source === out) break;
    source = out;
  }
  return out || null;
}

// Collapsing newlines can put a key next to a value it was not beside; run
// again on the result until it stops changing, so redact(redact(x)) is
// redact(x). Text with nothing to redact settles in one round.
function settle(text) {
  let cur = text;
  let out = '';
  for (let round = 0; round < 4; round++) {
    const pre = redactRound(cur);
    out = pre.replace(/\s+/g, ' ').trim().slice(0, MAX_TEXT_LEN);
    if (out === cur) break;
    cur = out;
  }
  return out;
}

// ---- Safety net: nothing main redacted survives (reviews of ac4784dc, a668d44e) ----
// Each round of review found a new route through the finer passes above; this makes "head never
// keeps what main removes" true by construction. MAIN_PASSES is main 466c9255's
// redactFeedbackText, pass for pass and in its order, with its patterns restated verbatim
// (tests/feedback-redact-main-passes.test.js reads main's file and fails on any pass left out or
// any pattern changed). They run on the original text and record every span they remove, whatever
// its characters (letters, digits, other scripts, symbols, words that are also key names); any
// stretch of the output holding five characters in a row of one, or a shorter piece of one standing
// on its own, is replaced (keepMainRedactions). The
// one exemption is a keyed value in an exact readable form, isReadableValue (`password = this.name`,
// `getPassword()`).
const MAIN_VENDOR_TOKEN_RES = [
  /-----BEGIN[^-]*-----[\s\S]*?-----END[^-]*-----/g,
  /\b[sprk]k_(?:live|test)_[A-Za-z0-9]{8,}\b/g,
  /\bsk-[A-Za-z0-9_-]{16,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}/g,
  /\bgtmcp_[A-Za-z0-9]{20,}\b/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/gi,
];
const MAIN_PATTERNS = {
  VENDOR_TOKEN_RES: MAIN_VENDOR_TOKEN_RES,
  URL_USERINFO_RE: /(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+:[^\s/@]+@/gi,
  IDENTIFIER_KEYED_RE:
    /\b(password|passwd|pwd|secret|token|api[_-]?key|apikey|access[_-]?key|private[_-]?key|authorization)\b\s*[:=]\s*["']?[^\s"',;]{6,}/gi,
  EMAIL_RE: /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g,
  LONG_OPAQUE_RE: /\b(?=[A-Za-z0-9+/_-]*\d)(?=[A-Za-z0-9+/_-]*[A-Za-z])[A-Za-z0-9+/_-]{40,}\b/g,
};
const MAIN_KEYED_SEP_RE = /^\s*[:=]\s*["']?/;
function mainKeyedPass(s, take) {
  return s.replace(MAIN_PATTERNS.IDENTIFIER_KEYED_RE, (m, key, at, all) => {
    const sep = MAIN_KEYED_SEP_RE.exec(m.slice(key.length))[0];
    const value = m.slice(key.length + sep.length);
    return isReadableValue(key, value, all.slice(Math.max(0, at - 3), at)) ? m : `${key}=${take(value)}`;
  });
}
/** Main's card pass, with what it removed: the text it returns is the normalised input with each removal replaced by the marker. */
function mainCardPass(s, take) {
  const out = redactCardData(s);
  if (out === s) return s;
  const n = normaliseForCardScan(s);
  const kept = out.split('[redacted-card]');
  let pos = kept[0].length;
  for (let i = 1; i < kept.length; i++) {
    const at = i === kept.length - 1 ? n.length - kept[i].length : n.indexOf(kept[i], pos);
    take(n.slice(pos, at));
    pos = at + kept[i].length;
  }
  return out;
}
// Each pass is (text, take) => text, where take(removed) records what the pass removed and returns
// its marker.
const MAIN_PASSES = [
  ['VENDOR_TOKEN_RES', (s, take) => MAIN_VENDOR_TOKEN_RES.reduce((t, re) => t.replace(re, take), s)],
  // Only text with `://` can match; skipping the rest avoids the pattern's quadratic scan of `a-a-a-...`.
  ['URL_USERINFO_RE', (s, take) => (s.includes('://') ? s.replace(MAIN_PATTERNS.URL_USERINFO_RE, (m, scheme) => `${scheme}${take(m.slice(scheme.length, -1))}@`) : s)],
  ['IDENTIFIER_KEYED_RE', mainKeyedPass],
  // Only text with `@` can match; skipping the rest avoids the pattern's quadratic scan of `a.a.a...`.
  ['EMAIL_RE', (s, take) => (s.includes('@') ? s.replace(MAIN_PATTERNS.EMAIL_RE, take) : s)],
  // The same function main runs: the test holds this file's card block to main's, byte for byte.
  ['redactCardData', mainCardPass],
  // Run per character run: the same matches (a run's edges are word boundaries either way),
  // without the pattern's quadratic lookaheads on a long run that has no digit.
  ['LONG_OPAQUE_RE', (s, take) => s.replace(/[A-Za-z0-9+/_-]{40,}/g, (run) =>
    (/\d/.test(run) && /[A-Za-z]/.test(run) ? run.replace(MAIN_PATTERNS.LONG_OPAQUE_RE, take) : run))],
];
/** Everything main's passes remove from `input`, character for character, whatever the characters are. */
function mainRemovedSpans(input) {
  const spans = [];
  const take = (span) => { spans.push(span); return '[redacted]'; };
  let s = input;
  for (const [, pass] of MAIN_PASSES) s = pass(s, take);
  return spans;
}
const GRAM = 5;
const MARKER_SPLIT_RE = /(\[redacted(?:-card|-email)?\])/;
const SCHEME_ONLY_RE = /^(?:bearer|basic|digest)$/i;
// What a stretch of material spreads to: the rest of its word, up to whitespace or a delimiter.
const WORD_CHAR_RE = /[^\s=:"'`,;()[\]{}<>]/u;
const LETTER_OR_DIGIT_RE = /[\p{L}\p{N}]/u;
const SUB_RUN_RE = /[\p{L}\p{N}]{3,}/gu;
/**
 * Replace, in the redactor's output, every word that holds what main removed, whatever its
 * characters: five characters in a row of a removed span (each whitespace-separated piece of it,
 * as written and NFKC-normalised, since a found card returns the whole text normalised), or a
 * shorter piece, or a letter-digit run of three or more that is not a structural word, standing
 * on its own. A piece that is only an auth scheme name (main's
 * keyed pattern stops after `Bearer`) is not material. Markers are never matched.
 */
function keepMainRedactions(input, out) {
  const grams = new Set();
  const shorts = new Set();
  for (const span of mainRemovedSpans(input)) {
    for (const piece of `${span} ${span.normalize('NFKC')}`.split(/\s+/)) {
      if (SCHEME_ONLY_RE.test(piece)) continue;
      if (piece.length >= GRAM) for (let i = 0; i + GRAM <= piece.length; i++) grams.add(piece.slice(i, i + GRAM));
      else if (piece.length >= 2) shorts.add(piece);
      for (const [run] of piece.matchAll(SUB_RUN_RE)) if (run.length < GRAM && !isStructureWord(run)) shorts.add(run);
    }
  }
  if (!grams.size && !shorts.size) return out;
  return out.split(MARKER_SPLIT_RE).map((part, i) => (i % 2 ? part : replaceMaterial(part, grams, shorts))).join('');
}
function replaceMaterial(text, grams, shorts) {
  const hit = new Uint8Array(text.length);
  for (let i = 0; i + GRAM <= text.length; i++) if (grams.has(text.slice(i, i + GRAM))) hit.fill(1, i, i + GRAM);
  for (const piece of shorts) {
    for (let at = text.indexOf(piece); at >= 0; at = text.indexOf(piece, at + 1)) {
      const end = at + piece.length;
      if (!LETTER_OR_DIGIT_RE.test(text[at - 1] || ' ') && !LETTER_OR_DIGIT_RE.test(text[end] || ' ')) hit.fill(1, at, end);
    }
  }
  // Spread each hit to the whole word around it, so no edge of the material is left behind.
  for (let i = 1; i < text.length; i++) if (hit[i - 1] && !hit[i] && WORD_CHAR_RE.test(text[i])) hit[i] = 1;
  for (let i = text.length - 2; i >= 0; i--) if (hit[i + 1] && !hit[i] && WORD_CHAR_RE.test(text[i])) hit[i] = 1;
  let res = '';
  for (let i = 0; i < text.length; i++) {
    if (!hit[i]) res += text[i];
    else if (i === 0 || !hit[i - 1]) res += '[redacted]';
  }
  return res;
}

function redactRound(input) {
  // Cards first: a key before a card number (`password: 4111 1111 ...`) would otherwise take its
  // first group as the value and leave the rest unrecognisable as a card.
  let s = redactCardData(redactPem(input));
  s = redactVendorTokens(s);
  s = redactBearer(s);
  s = redactDbUserinfo(s).replace(URL_USERINFO_RE, '$1[redacted]@');
  s = redactFlags(s);
  s = redactKeyedValues(s);
  s = redactProse(s);
  s = s.replace(EMAIL_RE, '[redacted-email]');
  return redactOpaqueRuns(s).replace(BASE64_LINE_RE, '[redacted]');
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
  // The finer passes alone, without the safety net: the tests hold each of them to main on its own.
  redactBeforeNet: (raw) => settle(cutRaw(raw).replace(/(?![\t\n\r])\p{Cc}/gu, '')) || null,
  keepMainRedactions,
  MAIN_PASSES,
  MAIN_PATTERNS,
  redactCardData,
  luhnValid,
  validateFeedbackBody,
  MAX_TEXT_LEN,
  RATINGS,
  RULE_RE,
};
