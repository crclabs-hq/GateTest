/**
 * Feedback redaction, the keyed half: a value under a secret-named key (`password=...`,
 * `"token": "..."`, `api_key: ...`) and the value-shape tests the other passes share. Split out
 * of feedback-redact.js, which loads it; that file's header says what the redactor is for.
 *
 * Pure CommonJS, no I/O.
 */

'use strict';

// A value that is only one of the three markers the passes write (`[redacted]`, `[redacted-card]`,
// `[redacted-email]`; quoted, or with trailing punctuation) was handled by an earlier pass.
// `[redactedHunter2]` is not a marker. One that starts with a marker and goes on still holds secret text.
const WHOLE_MARKER_RE = /^["'`]?\[redacted(?:-card|-email)?\]["'`]?[.,;:!?)]*$/;
function isWholeMarker(v) {
  return WHOLE_MARKER_RE.test(v);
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
// so the scan stays linear. A key may also follow a flag's one or two dashes (`-password=x`,
// `--pwd: x`) or a lone dot after punctuation (`` `.token: x ``), but not a dash or dot inside a
// word (`x-api-key` is one key, `config.password` one path).
const KEYED_HEAD_RE = /(?:(?<![\w.-])|(?<=(?:^|[^\w-])--?|(?:^|[^\w.-])\.))([A-Za-z_][\w.-]*)(?:(?:["'`]|&quot;|&#39;)?\s*(?:=>|={1,3}|:|%3[Dd]|%3[Aa])\s*|(\s+)(?=["'`]))/g;
// A quoted value, or a bare run; a quote inside a bare run belongs to the value only when a
// non-space follows it (`ab'cd`), so a closing backtick or quote after the value is left alone.
// A leading `Bearer `/`Basic `/`Token ` scheme word (the value may start on the next line) is part of the value.
const KEYED_VALUE_RE = /(?:(?:Bearer|Basic|Token)\s+)?(?:"[^"\n]*"?|'[^'\n]*'?|`[^`\n]*`?|[^\s"'`])(?:[^\s"'`]|["'`](?=\S)|"[^"\n]*"|'[^'\n]*'|`[^`\n]*`)*/iy;
const QUOTED_VALUE_RE = /(?:"[^"\n]+"?|'[^'\n]+'?|`[^`\n]+`?)/y;
const REST_OF_LINE_RE = /[^\n]*/y;
const BLOCK_SCALAR_RE = /(?:[ \t]*\n[ \t]+[^\n]*)+/y;
const KEYED_HEAD_STICKY_RE = new RegExp(KEYED_HEAD_RE.source, 'y');
/** The name of the secret key whose head starts at `at`, or null. */
function secretKeyHeadAt(s, at) {
  KEYED_HEAD_STICKY_RE.lastIndex = at;
  const head = KEYED_HEAD_STICKY_RE.exec(s);
  return head && isSecretIdentifier(head[1]) ? head[1] : null;
}
// Code, not data, and only these: the JSX attribute `key={expr}`, and a call or index on an
// identifier that repeats the key's own stem whose brackets hold nothing, a short lower-case
// identifier or the stem (`token = tokens[i]`, `session = getSession()`). Everything else
// under a secret key is redacted, a declaration (`const password = ...`) included.
const JSX_VALUE_RE = /^\{[^{}\s]*\}[>/]*$/;
// A right side rooted in a known code root and identifiers all the way: `process.env.X`, `req.body.x`, `this.x`.
// The root says the value MAY be code; it is left alone only when every name in it is a root word or a known name.
const ROOTED_PATH_RE = /^(?:process\.env|req\.body|req\.query|req\.params|request|os\.environ|env|config|settings|this|self|options|opts|args|params|props)(?:\.[A-Za-z_$][\w$]*)+[;,)]*$/;
const LITERAL_VALUES = new Set(['true', 'false', 'none', 'null', 'nil', 'undefined', 'nan', 'include', 'omit', 'same-origin', 'string', 'number', 'boolean', 'any', 'unknown', 'object', 'void', 'never', 'str', 'int', 'bool', 'float', 'bytes']);
// A value that stands for a value: dots, an ellipsis, <token>, a run of three or more x, ***, REDACTED.
const PLACEHOLDER_RE = /^(?:\$\{[A-Za-z_]\w*\}|\$[A-Z_][A-Z0-9_]*|[{[(]|\.{2,}|…+|<(?:redacted|token|secret|password|key|value|string|api[_-]?key|your[-_][a-z_-]+)>|[xX]{3,}|\*+|REDACTED|redacted|\[redacted(?:-card|-email)?\])$/;
// `$TOKEN` and `${api_token}` name a variable; `${Qx7Kp9vW2m}` and `${sunshine}` are values in a placeholder's clothes.
function isPlaceholder(v) {
  const bare = v.replace(/^(?:Bearer|Basic|Token)\s+/i, '').replace(/^["'`]+|["'`,;)]+$/g, '');
  if (!PLACEHOLDER_RE.test(bare)) return false;
  const variable = /^\$\{?([A-Za-z_]\w*)\}?$/.exec(bare);
  return !variable || isKnownName(variable[1]);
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
// After `module:`, a key is the rule's own name only when the rule name has the engine's shape
// (lower-case kebab, case-sensitive), a bare `:` follows it, and the value is a source path with a
// directory (`secrets:hardcoded-password:src/a.js:12`). Anything else is a key with its value
// (`secrets:token=x`, `secrets:password:hunterhunter`, `secrets:API-KEY:sunshine`, `secrets:token:x.see`).
const RULE_PATH_RE = /^(?:[a-z0-9_.-]+\/)+[a-z0-9_-]+\.([a-z]{1,6})(?::\d+)*[.,;)]*$/;
const RULE_ID_NAME_RE = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
function isRulePath(value) {
  const m = RULE_PATH_RE.exec(value);
  return Boolean(m) && SOURCE_EXT.has(m[1]);
}
function isRuleIdKey(s, at, name, head, value) {
  if (head.endsWith(':') && isModuleName(name)) return true;
  if (s[at - 1] !== ':' || head !== `${name}:` || !RULE_ID_NAME_RE.test(name) || !isRulePath(value)) return false;
  const left = /([a-z][a-z0-9-]*)$/.exec(s.slice(Math.max(0, at - 60), at - 1));
  return Boolean(left) && isModuleName(left[1]);
}
/** The safety net's rule-id form: `module:rule-name:path`, where main's key (`password`) ends the rule name. */
function isReadableRuleId(s, at, key, sep, value) {
  if (sep !== ':') return false;
  const m = /([a-z][a-z0-9-]*):([a-z0-9-]*)$/.exec(s.slice(Math.max(0, at - 80), at));
  return Boolean(m) && isModuleName(m[1]) && RULE_ID_NAME_RE.test(m[2] + key) && isRulePath(value);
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

// Words a field or variable is named with besides the credential words (`this.username`,
// `opts.authToken`, `process.env.DATABASE_URL`). Kept small on purpose: a value under a code root is
// left alone only when each name in it is made of these and SECRET_SEGMENTS, so `this.name` stays and
// `this.hunterhunter`, `config.sunshine`, `env.CORRECT_HORSE_BATTERY` go. Shape cannot tell those
// apart; a word list can.
const NAME_WORDS = new Set([
  'name', 'username', 'user', 'email', 'id', 'host', 'hostname', 'port', 'url', 'uri', 'path', 'value', 'db', 'database',
  'api', 'access', 'client', 'app', 'admin', 'service', 'default', 'current', 'new', 'old', 'raw', 'hashed', 'encrypted', 'refresh',
  // Vendor prefixes of common environment names (`STRIPE_SECRET_KEY`, `AWS_ACCESS_KEY`).
  'aws', 'gcp', 'stripe', 'github', 'slack', 'smtp', 'redis', 'npm',
]);
const isKnownWord = (w) => SECRET_SEGMENTS.has(w) || NAME_WORDS.has(w);
const NAME_SEGMENT_RE = /^(?:[a-z]+(?:_[a-z]+)*|[A-Z]+(?:_[A-Z]+)*|[a-z]+(?:[A-Z][a-z]+)+|(?:[A-Z][a-z]+)+)$/;
/** One case style, letters only, at most 32 characters: the spelling of an identifier, not a judgement on it. */
function isNameSegment(seg) {
  return seg.length <= 32 && NAME_SEGMENT_RE.test(seg);
}
/** A variable or field name made of known words only (`DB_PASSWORD`, `authToken`, `username`).
 *  No suffix rule: `CORRECT_HORSE_BATTERY_KEY` is not one. */
function isKnownName(word) {
  return isNameSegment(word) && identifierSegments(word).every(isKnownWord);
}
// A callee that reads a credential: an optional verb, then known words that include the key's own
// credential word (`getPassword`, `readSecret`, `getAccessToken`, `tokens`). `getPasswordhunter()` is not one.
const ACCESSOR_VERBS = new Set(['get', 'read', 'load', 'fetch', 'find', 'lookup', 'resolve', 'decrypt', 'require', 'use']);
const singular = (w) => (w.endsWith('s') && isKnownWord(w.slice(0, -1)) ? w.slice(0, -1) : w);
function isAccessorOf(name, callee) {
  const last = callee.split('.').pop();
  const words = identifierSegments(last).map(singular);
  if (ACCESSOR_VERBS.has(words[0])) words.shift();
  const stems = identifierSegments(name).filter((seg) => SECRET_SEGMENTS.has(seg)).map(singular);
  if (!isNameSegment(last) || !words.length || !words.some((w) => stems.includes(w))) return false;
  return words.every(isKnownWord);
}

// The words of the code roots themselves (`process.env`, `req.body`, `this`).
const ROOT_WORDS = new Set(['process', 'env', 'req', 'body', 'query', 'params', 'request', 'os', 'environ', 'config', 'settings', 'this', 'self', 'options', 'opts', 'args', 'props']);
/** A key name made of known words (`DB_PASSWORD`, `x-api-key`, `id-token`); `hunter2-token` is not one, so it is read as part of a value. */
function isKeyName(name) {
  if (!name.split(/[._-]+/).filter(Boolean).every(isNameSegment)) return false;
  return identifierSegments(name).every((w) => w.length === 1 || isKnownWord(singular(w)));
}

function isQuietCode(name, head, value) {
  if (JSX_VALUE_RE.test(value)) return name === 'key' && head === 'key=';
  return isReadableCode(name, value) || isReadableCode(name, value.replace(/[.,;:`}]+$/, ''));
}

// Words that are structure, not material: the credential and name words, the code roots, the
// auth scheme words and the redaction markers. Never secret text on their own.
const SCHEME_WORDS = new Set(['bearer', 'basic', 'digest', 'redacted', 'email', 'card']);
function isStructureWord(word) {
  const w = word.toLowerCase();
  const known = (seg) => isKnownWord(singular(seg)) || ROOT_WORDS.has(seg) || SCHEME_WORDS.has(seg);
  return known(w) || identifierSegments(word).every(known);
}
/**
 * The safety net's exact readable forms (feedback-redact.js, keepMainRedactions): a value main's
 * keyed pass removes stays only when it is one of these, whole. No prefix, suffix or substring rule.
 */
// One call with no arguments, or one index by a loop or name variable, and nothing after it:
// `getPassword().hunterhunter` and `tokens[i].Zq9x` are values.
const INDEX_CALL_RE = /^([A-Za-z_]\w*)(?:\(\)|\[(?:i|j|idx|key|id|name)\])$/;
function isReadableValue(key, value, before) {
  const bare = value.replace(/^`+/, '');
  for (const v of [bare, bare.replace(/[.,;:`}]+$/, '')]) {
    // GitHub's OIDC permission (`id-token: write`).
    if (/id-$/i.test(before) && key.toLowerCase() === 'token' && /^(?:write|read|none)$/.test(v)) return true;
    if (isWholeMarker(v) || isPlaceholder(v) || LITERAL_VALUES.has(v.toLowerCase()) || isReadableCode(key, v)) return true;
  }
  return false;
}
/** `this.name`, `process.env.DB_PASSWORD` (every name known), or `getPassword()` / `tokens[i]` (an accessor of the key), whole. */
function isReadableCode(key, v) {
  if (ROOTED_PATH_RE.test(v)) return v.replace(/[;,)]+$/, '').split('.').every((seg) => ROOT_WORDS.has(seg) || isKnownName(seg));
  const call = INDEX_CALL_RE.exec(v);
  return Boolean(call) && isAccessorOf(key, call[1]);
}

/** `-e "DB_SECRET=Zq9 xTr4m"`: the key sits just inside an opening quote, so the value runs to the closing one. */
function openQuoteValue(s, at, name, end, value) {
  const q = s[at - 1];
  if (q !== '"' && q !== "'" || s[at + name.length] === q) return value;
  const close = s.indexOf(q, end);
  const nl = s.indexOf('\n', end);
  // A quote right after the separator closes the key (`"token="Zq9x`): the value is what follows it.
  return close > end && (nl < 0 || close < nl) ? s.slice(end, close) : value;
}

/** True when the keyed match is a sentence or other prose, so the value is left alone. */
function isQuietProse(name, head, value, after) {
  if (/^["'`]/.test(value)) return false;
  const bare = value.replace(/[`'".,;:)]+$/, '');
  if (LITERAL_VALUES.has(bare.toLowerCase())) return true;
  if (!/:\s/.test(head.slice(-4)) && !/:\s+$/.test(head)) return false;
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
  if (value.length > 8 || !TYPE_WORDS.has(value.toLowerCase())) return null;
  TYPED_SEP_RE.lastIndex = end + value.length;
  const sep = TYPED_SEP_RE.exec(s);
  if (!sep) return null;
  const at = end + value.length + sep[0].length;
  KEYED_VALUE_RE.lastIndex = at;
  const v = KEYED_VALUE_RE.exec(s);
  if (!v || !v[0] || isPlaceholder(v[0]) || isWholeMarker(v[0])) return null;
  const len = cutBeforeNextSecretKey(s, at, v[0].length);
  return len ? [value.length + sep[0].length + len, value + sep[0] + '[redacted]'] : null;
}

// The same key-head shape, searched (not iterated) inside one value.
const KEYED_HEAD_IN_VALUE_RE = new RegExp(KEYED_HEAD_RE.source, 'g');
// A key glued on after a word by a dot or dashes (`Qx7.access-key: y`, `Qx7--token=y`) cannot start
// a head where it stands. The name is bounded, so the search stays linear.
const GLUED_KEY_RE = /[.-]([A-Za-z_][\w-]{0,40})(?=[ \t]*(?:=>|={1,3}|:|%3[Dd]|%3[Aa]))/g;
/** A value read across a quote or a Markdown code span can run over the next key (`password: x` and
 *  `token: y`). The cursor then jumps past that key's head and its secret comes back unkeyed. The
 *  value ends where the next secret key's head begins (`password= tokens[x)"id-token = y`,
 *  `pwd=x'`id-token=>string = y`); that key is then redacted on its own, in this round or, for a
 *  glued key, the next. Only a head whose name is made of known words counts (isKeyName): in
 *  `token: this.Qx7Kp9Authorization: y` or `token= sunshinedragonid-token: y` the whole run is the
 *  value, and the value after it goes with it. Returns the value's new length (0: the value is
 *  the next key's head). The search covers the value and a few characters either side, so the scan
 *  stays linear. */
function cutBeforeNextSecretKey(s, end, fullLen) {
  // Only the first VALUE_WINDOW characters are searched: a cut found there ends the value, none
  // found means the whole value goes (over-redacting a later key's head, never leaking a value).
  // That keeps a run of keys (`.token:.token:...`) linear instead of re-reading the rest each time.
  if (fullLen > VALUE_WINDOW) {
    const cut = cutBeforeNextSecretKey(s, end, VALUE_WINDOW);
    return cut < VALUE_WINDOW ? cut : Math.max(fullLen, cut);
  }
  const len = fullLen;
  const from = Math.max(0, end - 3);
  const win = s.slice(from, end + len + 64);
  let glued = len;
  GLUED_KEY_RE.lastIndex = end - from;
  for (let g = GLUED_KEY_RE.exec(win); g && from + g.index < end + len; g = GLUED_KEY_RE.exec(win)) {
    if (isSecretIdentifier(g[1]) && isKeyName(g[1])) { glued = from + g.index + 1 - end; break; }
    GLUED_KEY_RE.lastIndex = g.index + 1; // `.Qx7-id-token:`: the key may start inside this match
  }
  KEYED_HEAD_IN_VALUE_RE.lastIndex = end - from;
  for (let m = KEYED_HEAD_IN_VALUE_RE.exec(win); m && from + m.index < end + Math.min(len, glued); m = KEYED_HEAD_IN_VALUE_RE.exec(win)) {
    const at = from + m.index - end;
    // A rule id's module (`auth-bypass:`) is not a key, so it never ends a value.
    if (!isSecretIdentifier(m[1]) || (m[0].endsWith(':') && isModuleName(m[1]))) continue;
    if (isKeyName(m[1])) return at;
    if (m[2] !== undefined) continue;
    // Not a key name: the head is part of this value, and so is the value it introduces when that
    // runs past this one (`Bearer token.x.com:Bearer y`), itself cut before the next named key.
    const next = from + m.index + m[0].length;
    const v = readValue(KEYED_VALUE_RE, s, next);
    // A value never crosses a line, so a long one goes to the end of its line: a chain of such
    // heads then costs a window and a line search each, not a full read each.
    if (v && v[1]) return (s.indexOf('\n', next) + 1 || s.length + 1) - 1 - end;
    const vlen = v ? v[0].length : 0;
    if (next + vlen > end + len) return next - end + (vlen ? cutBeforeNextSecretKey(s, next, vlen) : 0);
  }
  return glued;
}

// A value is read through a window first. Every readable form is far shorter, so a value that
// fills the window is redacted without the form checks, and only then read in full: a run of keys
// costs a window each, not the rest of the text each.
const VALUE_WINDOW = 256;
/** The value `re` reads at `at`, through the window: null, or [text, long] where a long text is the window's part only. */
function readValue(re, s, at) {
  re.lastIndex = 0;
  const v = re.exec(s.slice(at, at + VALUE_WINDOW + 1));
  return v ? [v[0], v[0].length >= VALUE_WINDOW] : null;
}
/** The full length of the value `re` reads at `at`. */
function fullValueLength(re, s, at) {
  re.lastIndex = at;
  const v = re.exec(s);
  return v ? v[0].length : 0;
}

/** [length of the value after the key, replacement text] for what must go, or null to leave this match alone. */
function keyedValueSpan(s, m, end) {
  const name = m[1];
  const descriptive = m[2] !== undefined;
  if (isFileLine(name, m[0], s, end)) return null;
  const segs = identifierSegments(name);
  let re = KEYED_VALUE_RE;
  if (descriptive) re = QUOTED_VALUE_RE;
  else if (isCookieHeader(name, s, m.index, m[0])) re = REST_OF_LINE_RE;
  if (re === KEYED_VALUE_RE) {
    const w = readValue(re, s, end);
    if (w && w[1]) {
      // Longer than any readable form: it goes, up to the next key's head when one starts in the window.
      const cut = cutBeforeNextSecretKey(s, end, VALUE_WINDOW + 1);
      if (cut === 0) return null;
      return [cut < VALUE_WINDOW ? cut : Math.max(cut, fullValueLength(re, s, end)), '[redacted]'];
    }
  }
  re.lastIndex = end;
  const v = re.exec(s);
  if (!v || !v[0] || isWholeMarker(v[0]) || isRuleIdKey(s, m.index, name, m[0], v[0])) return null;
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
  if (len === 0) return null;
  if (/^[|>][+-]?$/.test(value)) { BLOCK_SCALAR_RE.lastIndex = end + len; const b = BLOCK_SCALAR_RE.exec(s); if (b) len += b[0].length; }
  return [len, '[redacted]'];
}

function keyedPass(s) {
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
/** A value cut before a glued key (`Qx7--secret: y`) leaves that key's head, now after the marker, to a second pass. */
function redactKeyedValues(s) {
  return redactGluedKeys(keyedPass(keyedPass(s)));
}

// A secret key glued on after key material by a dot or dashes (`Qx7Kp9-Authorization: y`) is a key;
// glued on after a name (`id-token`, `tag-pin`, `config.password`) it is part of one identifier. The
// name is bounded, so the scan stays linear.
const GLUED_HEAD_RE = /(?<=[A-Za-z0-9](?:\.|-{1,2}))([A-Za-z_][\w-]{0,40})["'`]?[ \t]*(?:=>|={1,3}|:|%3[Dd]|%3[Aa])[ \t]*/g;
function redactGluedKeys(s) {
  let out = '';
  let cursor = 0;
  GLUED_HEAD_RE.lastIndex = 0;
  for (let m = GLUED_HEAD_RE.exec(s); m; m = GLUED_HEAD_RE.exec(s)) {
    GLUED_HEAD_RE.lastIndex = m.index + 1; // a shorter key may start inside a longer run
    if (m.index < cursor || !isSecretIdentifier(m[1]) || !m[1].split('-').every(isNameSegment)) continue;
    const before = /[\w.-]+$/.exec(s.slice(Math.max(0, m.index - 64), m.index))[0];
    if (before.split(/[.-]/).filter(Boolean).every(isNameSegment)) continue;
    const end = m.index + m[0].length;
    const span = keyedValueSpan(s, m, end);
    if (!span) continue;
    out += s.slice(cursor, m.index) + m[0] + span[1];
    cursor = end + span[0];
    GLUED_HEAD_RE.lastIndex = cursor;
  }
  return out + s.slice(cursor);
}

module.exports = {
  isWholeMarker,
  isProseWord,
  looksSecret,
  secretKeyHeadAt,
  cutBeforeNextSecretKey,
  redactKeyedValues,
  isReadableValue,
  isReadableRuleId,
  isStructureWord,
};
