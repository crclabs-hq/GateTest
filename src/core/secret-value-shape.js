'use strict';
const { PLACEHOLDER_VALUE_RE } = require('./env-placeholder');
/**
 * Does a credential-named assignment's VALUE name something, rather than
 * hold a credential? The one definition, shared by the two rules that ask:
 * `secrets:` (src/modules/secrets.js) and `security:secret`
 * (src/modules/security.js). Until 2026-10-24 it lived inside secrets.js
 * only, whose own comment cites django docs/_ext/djangodocs.py
 * `token = "make.bat"` as the reason for the filename shape — and
 * security.js, which never applied it, kept that very line blocking (and
 * dragged its secrets rollup to blocking with it; verdicts #90, #91).
 *
 * A value that NAMES something is not a credential (corpus, 2026-09-14):
 *
 *   django/django  docs/_ext/djangodocs.py:290
 *       token = "make.bat"                       ← a filename
 *   django/django  django/contrib/auth/views.py:262
 *       reset_url_token = "set-password"         ← a URL slug
 *   django/django  django/contrib/auth/views.py:246
 *       INTERNAL_RESET_SESSION_TOKEN = "_password_reset_token"  ← a session key
 *
 * Three files, three blocking "secrets" at confidence 1.0, none of them a
 * value that authenticates anything. security.js already draws the slug
 * line (LABEL_RE: "nobody's secret is the word password"); secrets.js did
 * not, so the same line blocked under `secrets:` after `security:` had
 * learned to let it through.
 *
 * Two shapes, both narrow:
 *   - a FILENAME: one path-safe token ending in a known source, config,
 *     script, document or key-file extension. `make.bat`, `server.key`,
 *     `settings.local.json`. Not a path with slashes, not a sentence.
 *   - a LABEL: two to four lowercase words joined by `-` or `_`, no digits,
 *     one of which is a credential word. `set-password`,
 *     `_password_reset_token`, `old-password`. A slug that does NOT name a
 *     credential (`layova-admin`) is still a weak password and still fires;
 *     so does the bare word (`password: 'password'` — a weak default, pinned
 *     by tests/secrets-corpus6-precision.test.js).
 *
 * Neither shape can suppress a value that LOOKS random. `isCredentialShaped`
 * is the guard: 16+ characters, ≥ 3.5 bits/char of Shannon entropy and a
 * letter/digit mix is what a generated key measures, and no filename or
 * slug rule may quiet one. (Entropy alone cannot tell `set-password` from
 * `hunter2!x` at these lengths — the shape rules carry the decision, the
 * entropy guard bounds them.)
 */
const FILENAME_VALUE_RE = /^[A-Za-z0-9_][A-Za-z0-9_.-]*\.(?:bat|cmd|sh|bash|zsh|ps1|exe|py|pyc|js|mjs|cjs|ts|tsx|jsx|json|ya?ml|toml|ini|cfg|conf|txt|md|rst|html?|css|scss|xml|csv|tsv|log|env|lock|pem|key|crt|cer|p12|pfx|jks|db|sqlite3?|so|dll|jar|zip|tar|gz|png|jpe?g|gif|svg|ico|woff2?|ttf)$/i;
// `.` separates too: a dotted storage-key name (`context.secrets.store(
// "<ext>.pat", token)`, Gluecron editor-extensions/vscode) names the slot a
// credential lives in. `pat` is a personal access token.
// Two to six words. Four was too few: `wrong_password:
// "delete-step-up-wrong-password"` (merjax.com #8755, an error-code map) is
// five lower-case words and blocked as a secret while the four-word
// "step-up-wrong-password" beside it passed. A label still needs a credential
// word as a whole segment, and isCredentialShaped still overrides it.
const LABEL_VALUE_RE = /^[_-]?[a-z]+(?:[_.-][a-z]+){1,5}[_-]?$/;
// A template-default segment (`here`, `your`, `changeme`, ...) means the value is a
// template default someone is meant to overwrite; shipped as runtime config it
// IS the credential: `cookieSecret: "session_cookie_secret_key_here"` (OWASP
// NodeGoat config/env/all.js). It is not a label that merely names a slot.
const LABEL_PLACEHOLDER_WORD_RE = /(?:^|[_.-])(?:here|your|yours|changeme|change|replace|replaceme|insert|fixme|todo|example|sample|dummy|placeholder|xxx+)(?:[_.-]|$)/;
const LABEL_CREDENTIAL_WORD_RE =/(?:^|[_.-])(?:password|passwd|secret|token|key|credential|auth|pat)(?:[_.-]|$)/;
const CREDENTIAL_SHAPE_MIN_LENGTH = 16;
const CREDENTIAL_SHAPE_MIN_ENTROPY = 3.5;

/** Shannon entropy of `value` in bits per character. */
function shannonEntropy(value) {
  if (!value) return 0;
  const counts = new Map();
  for (const ch of value) counts.set(ch, (counts.get(ch) || 0) + 1);
  let h = 0;
  for (const n of counts.values()) {
    const p = n / value.length;
    h -= p * Math.log2(p);
  }
  return h;
}

/** Long, high-entropy, mixed letters and digits/base64 — what a generated key measures. */
function isCredentialShaped(value) {
  return value.length >= CREDENTIAL_SHAPE_MIN_LENGTH
    && shannonEntropy(value) >= CREDENTIAL_SHAPE_MIN_ENTROPY
    && /[A-Za-z]/.test(value)
    && /[0-9+/=]/.test(value);
}


// A sentinel constant: `"__gluecron_secret_undecryptable__"`. Dunder-wrapped.
const SENTINEL_VALUE_RE = /^__[A-Za-z0-9]+(?:_[A-Za-z0-9]+)*__$/;
// A recognised negative-probe FIXTURE literal: `glcr_garbage`, `invalid-token`,
// `fake`, `dummy_key`. At most one prefix word, a probe word, at most one
// trailing credential word. `prod-revoked-pass` is not one: a real-looking
// password with an incidental word in it must keep firing.
const NEGATIVE_PROBE_RE = /^(?:[a-z]+[_-])?(?:garbage|invalid|bogus|fake|dummy|nonexistent|nonsense|malformed|junk|notreal|notatoken)(?:[_-](?:token|key|secret|password|value))?$/;
// An environment-variable NAME: upper-case words joined by `_`, at least two,
// each a run of letters with at most one trailing digit (`S3_BUCKET`).
const ENV_NAME_VALUE_RE = /^[A-Z]+[0-9]?(?:_[A-Z]+[0-9]?)+$/;
// Prose words: letters only, so no digit, no symbol, nothing key-shaped.
const PROSE_WORD_RE = /^[A-Za-z][A-Za-z'’-]*[.,;:!?]?$/;
const ROLE_LABEL_VALUE_RE = /^(?:password|passwd|pwd|pass|secret|token|key)$/i;
const ENV_SLOT_NAME_RE = /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/;
// RFC 6761: `.invalid` never resolves.
const INVALID_HOST_RE = /^(?:[a-z0-9-]+\.)*[a-z0-9-]+\.invalid$/i;
// `&lt;password&gt;` / `&#60;password&#62;`: an HTML-escaped placeholder.
const ESCAPED_PLACEHOLDER_RE = /^(?:&lt;|&#0*60;)[^&<>]{1,40}(?:&gt;|&#0*62;)$/i;
// A credential slot that READS a value instead of holding one: `${dbpw}`,
// `$DB_PW`, `{{ pw }}`, `%(pw)s`, printf `%s`/`%d`, `<password>`. A bare `process.env.X` inside a string is literal
// text, not a reference (`${process.env.X}` is, via `${...}`). The whole
// slot must be the reference; `S3cr3t${x}` still carries a literal.
const CREDENTIAL_REFERENCE_RE = /^(?:\$\{[^}]+\}|\$[A-Za-z_]\w*|\{\{[^}]+\}\}|%[sd]|%\([^)]+\)s|<[^<>]+>)$/;
// A password slot written in REGEX syntax, as in `sed 's#^redis://[^:]*:([^@]+)@.*#\1#p'`.
// Two conditions, both required (a bracket around a real password is not
// evidence): (1) every atom of the slot is a NEGATED class (`[^@]`) or an
// escape class / dot (`\w \W \d \D \s \S .`), each followed by an unbounded
// quantifier, optionally wrapped in ONE capture group; `[abc]`, `[a-z]{8}`,
// literal text in a group and alternations do not qualify; (2) the same line
// is a regex context (REGEX_CONTEXT_RE).
const REGEX_ATOM = String.raw`(?:\[\^[^\]\s]+\]|\\[wWdDsS]|\.)(?:[+*?]|\{\d+,\d*\})`;
const REGEX_SLOT = String.raw`(?:${REGEX_ATOM}+|\(${REGEX_ATOM}+\))`;
// The whole userinfo, because the class `[^:]` holds a colon the generic
// parts regex would split on: `(user-or-regex):(regex)@`.
const REGEX_USERINFO_RE = new RegExp('^[a-z][a-z0-9+.-]*://(?:' + REGEX_SLOT + '|[\\w.-])*:' + REGEX_SLOT + '@', 'i');
const REGEX_CONTEXT_RE = new RegExp([
  String.raw`\b(?:sed|awk|grep|perl)\b`,
  String.raw`['"]s[#/|,]`,
  String.raw`(?:[=(,:!&|?]|\breturn)\s*/\^?[^/*\s]`,
  String.raw`\bnew\s+RegExp\s*\(|\bRegExp\s*\(`,
  String.raw`\bre\.(?:compile|match|search|sub|subn|findall|finditer|fullmatch|split)\s*\(`,
  String.raw`=~`,
].join('|'));
// Whole password slot: three or more mask glyphs, or one redaction word (optionally bracketed).
const CONNECTION_MASK_RE = /^(?:[*\u2022\u25CF#]{3,}|[[<(]?(?:redacted|masked|hidden|removed|obfuscated)[\]>)]?)$/i;
const CONNECTION_MASKED_HOST_RE = /^[[<(](?:redacted|masked|hidden|removed|obfuscated|host|\*+)[\]>)]$/i;
const CONNECTION_PARTS_RE = /^[a-z][a-z0-9+.-]*:\/\/(?:([^:@/?#\s]*)(?::([^@/?#\s]*))?@)?([^:/?#\s'"`]+)/i;

// What the NAME of the assigned slot says about its value. The head noun of
// the slot (its last word) decides: `install_description` is a description,
// `install_token` is a token, `apiKeyEnv` names an env var.
const DESCRIPTION_HEADS = new Set([
  'description', 'desc', 'label', 'title', 'help', 'hint', 'message', 'msg', 'placeholder', 'name',
  'display', 'text', 'note', 'notes', 'comment', 'tooltip', 'caption', 'summary', 'error',
]);
// `REASON_NO_API_KEY`, `errorMissingToken`, `label_password`: the slot is a text for people.
const DESCRIPTION_LEADS = new Set(['display', 'reason', 'message', 'msg', 'label', 'title', 'error', 'hint', 'help', 'description']);
const REFERENCE_HEADS = new Set(['env', 'name', 'var', 'variable', 'envvar', 'ref', 'reference']);

function slotWords(identifier) {
  return String(identifier || '')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .split(/[^A-Za-z0-9]+/).filter(Boolean).map((w) => w.toLowerCase());
}

/** `description`, `label`, `*_desc`, `displayName`...: a field that holds words for people. */
function isDescriptionSlot(identifier) {
  const w = slotWords(identifier);
  return w.length > 0 && (DESCRIPTION_HEADS.has(w[w.length - 1]) || DESCRIPTION_LEADS.has(w[0]));
}

/** `envVar`, `apiKeyEnv`, `key_name`, `ENV_*`: a field that names an env var. */
function isReferenceSlot(identifier) {
  const w = slotWords(identifier);
  return w.length > 0 && (REFERENCE_HEADS.has(w[w.length - 1]) || w[0] === 'env');
}

/** True when `value` is an upper-case env-var name. */
function isEnvVarNameValue(value) {
  return typeof value === 'string' && ENV_NAME_VALUE_RE.test(value);
}

/** Two or more plain words separated by spaces. */
function isProseValue(value) {
  if (typeof value !== 'string' || !/\s/.test(value.trim())) return false;
  const words = value.trim().split(/\s+/);
  return words.length >= 2 && words.every((w) => PROSE_WORD_RE.test(w));
}

/**
 * May prose sit in this slot without being a credential? Only in a
 * description or label field. In any other slot (password, secret, token, key,
 * pass, pwd, credential, auth ...) the words of the value never exempt it:
 * a passphrase routinely contains stopwords (`my secret garden`).
 * @param {string} identifier
 * @param {string} value
 * @returns {boolean}
 */
function proseIsExemptForSlot(identifier, value) {
  return isProseValue(value) && slotAllowsProse(identifier, value);
}

/**
 * A text template, not a literal: more than one word and a format
 * placeholder (`%(password)s`, `%s`, `{name}`, `${name}`) such as
 * `ALTER USER %(user)s IDENTIFIED BY "%(password)s"`. Judged by the
 * placeholder, never by the words around it.
 * @param {string} value
 * @returns {boolean}
 */
function isFormatTemplate(value) {
  return typeof value === 'string' && /\s/.test(value.trim())
    && /%\(\w+\)[sd]|%[sd](?![A-Za-z0-9])|\{\w+\}|\$\{[^}]+\}/.test(value);
}

/**
 * Is line `i` an entry of a DESCRIPTION MAP: a docs or message table whose
 * values are written for people? Judged by the structure of the run of
 * consecutive entries, never by the words in a value:
 *   - env table: two or more `ENV_NAME: "value"` entries, every value six or
 *     more words (a docs table keyed by env-var name);
 *   - message table: three or more `key: "Sentence."` entries, every value
 *     capitalised, ending in `.` `!` or `?`, four or more words (an error-code
 *     to message table).
 * @param {string[]} lines
 * @param {number} i
 * @returns {boolean}
 */
function isDescriptionMapEntry(lines, i) {
  const ENTRY = /^\s*['"]?([A-Za-z_][A-Za-z0-9_]*)['"]?\s*:\s*(['"`])(.+)\2\s*,?\s*(?:\/\/.*)?$/;
  const words = (v) => v.trim().split(/\s+/).length;
  const kinds = {
    // Six words of anything, or four plain words (`clone your private GitHub
    // repos`): a pair of consecutive ENV_NAME entries holding sentences is a
    // label table. One entry alone is never enough (a lone passphrase fires).
    env: { min: 2, ok: (k, v) => /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/.test(k) && (words(v) >= 6 || (words(v) >= 4 && isProseValue(v))) },
    message: { min: 3, ok: (k, v) => /^[A-Z].*[.!?]$/.test(v.trim()) && words(v) >= 4 },
  };
  const entryOk = (idx, kind) => {
    const m = ENTRY.exec(lines[idx] || '');
    return Boolean(m) && kinds[kind].ok(m[1], m[3]);
  };
  if (isMessageTableEntry(lines, i)) return true;
  return Object.keys(kinds).some((kind) => {
    if (!entryOk(i, kind)) return false;
    let lo = i;
    let hi = i;
    while (entryOk(lo - 1, kind)) lo -= 1;
    while (entryOk(hi + 1, kind)) hi += 1;
    return hi - lo + 1 >= kinds[kind].min;
  });
}

const MESSAGE_ENTRY_RE = /(?:^|[\s,{])['"]?([A-Za-z_][A-Za-z0-9_]*)['"]?\s*:\s*(['"`])((?:(?!\2)[^\n])+)\2/g;
const MESSAGE_BLOCK_MAX_LINES = 400;

/** A capitalised sentence of four or more words ending `.` `!` or `?`. */
function isSentenceValue(v) {
  const t = String(v || '').trim();
  return /^[A-Z]/.test(t) && /[.!?]$/.test(t) && t.split(/\s+/).length >= 4;
}

/**
 * Is line `i` an entry of a MESSAGE TABLE: an object literal (an error-code to
 * text map) holding three or more `name: "Capitalised sentence."` entries,
 * whose own value is one of them? Judged on the whole literal, not on a run of
 * adjacent lines, so a table whose entries wrap, or sit between short messages
 * with no full stop (`InvalidRequest: "Invalid Request"`), still reads as one.
 * The entry's own value must be a sentence: `password: "Zq8vK2mRt9Lx"` in the
 * same table is not.
 * @param {string[]} lines
 * @param {number} i
 * @returns {boolean}
 */
function isMessageTableEntry(lines, i) {
  const own = new RegExp(MESSAGE_ENTRY_RE.source).exec(lines[i] || '');
  if (!own || !isSentenceValue(own[3])) return false;
  let lo = i;
  while (lo > 0 && i - lo < MESSAGE_BLOCK_MAX_LINES && !/[{[(]\s*$/.test(lines[lo - 1] || '') ) lo -= 1;
  let hi = i;
  while (hi < lines.length - 1 && hi - i < MESSAGE_BLOCK_MAX_LINES && !/^\s*[}\])]/.test(lines[hi + 1] || '')) hi += 1;
  const block = lines.slice(lo, hi + 1).join('\n');
  let n = 0;
  for (const m of block.matchAll(MESSAGE_ENTRY_RE)) if (isSentenceValue(m[3])) n += 1;
  return n >= 3;
}

const NAME_ABBREVIATIONS = new Set([
  'db', 'id', 'url', 'uri', 'api', 'jwt', 'sql', 'tls', 'ssl', 'sms', 'dsn', 'cdn', 'dns', 'ssh', 'tcp', 'udp', 'http', 'https', 'smtp',
  'pwd', 'pw', 'rpc', 'sdk', 'cli', 'cpu', 'gpu', 'vps', 'hmac', 'aws', 'gcp', 'npm', 'csrf', 'oidc', 'saml', 'org', 'src', 'dst', 'ttl',
  'mfa', 'totp', 'rsa', 'ssr', 'ci', 'cd', 'ml', 'ai', 'ws', 'fs', 'tz', 'ip', 'os', 'ui',
]);

/**
 * Is `seg` a word a person wrote: a known abbreviation, or letters (one digit
 * may close it: `S3`) with a vowel in at least one letter of five and no run
 * of five consonants? `JARVIS`, `WATCH`, `STRIPE`, `bearer` pass;
 * `QWRTPSDFGHJKLZXCVBNM`, `KQXZBVNMRT`, `kqzvwjxmrtbn` do not. Judges one
 * segment; callers require every segment of a value to pass.
 * @param {string} seg
 * @returns {boolean}
 */
function isNameWord(seg) {
  const w = String(seg).toLowerCase();
  if (NAME_ABBREVIATIONS.has(w)) return true;
  const m = /^([a-z]{1,12})[0-9]?$/.exec(w);
  if (!m) return false;
  const letters = m[1];
  const vowels = (letters.match(/[aeiouy]/g) || []).length;
  return vowels * 5 >= letters.length && vowels > 0 && !/[^aeiouy]{5}/.test(letters);
}

const BARE_CREDENTIAL_SLOT_RE = /^(?:password|passwd|pwd|pass|passphrase|secret|token|key|credential|credentials)$/i;
const ENV_TABLE_ENTRY_RE = /^\s*(?:export\s+)?(?:(?:const|let|var|final|static|readonly)\s+)?['"]?([A-Za-z_$][\w$]*)['"]?\s*(?::\s*[\w.<>[\], |]+?)?\s*[:=]\s*(['"`])([A-Z]+[0-9]?(?:_[A-Z]+[0-9]?)+)\2\s*[,;]?\s*(?:\/\/.*|#.*)?$/;

/**
 * Is line `i` one row of an ENV-NAME TABLE: a run of two or more adjacent
 * lines, each `slot: "UPPER_CASE_NAME"` or `SLOT = "UPPER_CASE_NAME"`, that
 * maps a slot to the environment variable (or store key) it lives under?
 *
 *   export const JARVIS_LINK_STORE_KEYS = {
 *     baseUrl: "JARVIS_WATCH_URL",
 *     bearer: "JARVIS_WATCH_TOKEN",
 *   }
 *   export const VAPID_PUBLIC_SECRET = "VAPID_PUBLIC_KEY";
 *   export const VAPID_PRIVATE_SECRET = "VAPID_PRIVATE_KEY";
 *
 * Both the shape (letters, at most one digit closing a word: `S3_BUCKET`, never
 * `ZQ8VK2MR_T9LX4PNW`, the words (pronounceable, never a consonant run) and the slot (never a bare `password`) must hold. Judged by the run, never by one value: `const API_KEY = "SOME_REAL_LOOKING_KEY"`
 * alone is still a credential-shaped literal in a key slot and fires.
 * @param {string[]} lines
 * @param {number} i
 * @returns {boolean}
 */
function isEnvNameTableEntry(lines, i, readNames) {
  const ok = (idx) => idx >= 0 && idx < lines.length && ENV_TABLE_ENTRY_RE.test(lines[idx] || '');
  if (!ok(i) || !(ok(i - 1) || ok(i + 1))) return false;
  // The row's own slot must not be a BARE credential word: `password: "PROD_DB_PASSWORD"`
  // is a password that happens to be upper-case. Compound slots (`bearer`,
  // `VAPID_PUBLIC_SECRET`) are names of what the value is stored under.
  const [, slot, , value] = ENV_TABLE_ENTRY_RE.exec(lines[i]);
  if (BARE_CREDENTIAL_SLOT_RE.test(slot)) return false;
  // "Looks like an env name" is not evidence the value IS one: every
  // underscore-separated word must be a pronounceable word or a known
  // abbreviation, or the file itself must read that exact name as an env var.
  return Boolean(readNames && readNames.has(value)) || value.split('_').every(isNameWord);
}

/**
 * The slot half of the question, for a value the caller already judged prose
 * (secrets.js `_looksLikeProse`: four plain words, punctuation allowed).
 * @param {string} identifier
 * @param {string} value
 * @returns {boolean}
 */
function slotAllowsProse(identifier, _value) {
  return isDescriptionSlot(identifier);
}

const PROSE_STRING_MIN_WORDS = 8;
const CREDENTIAL_KEY_WORDS = new Set(['password', 'passwd', 'pwd', 'pass', 'passphrase', 'secret', 'token', 'key', 'credential', 'credentials', 'auth', 'bearer']);

/**
 * Is the JSON property this line opens (`"password": "..."`) itself a
 * credential word? Then a long string after it is a value, not a note.
 * @param {string} line
 * @returns {boolean}
 */
function jsonKeyIsCredential(line) {
  const m = /^\s*"([^"]+)"\s*:/.exec(line);
  return Boolean(m) && slotWords(m[1]).some((w) => CREDENTIAL_KEY_WORDS.has(w));
}

/**
 * Does the quote at `openIdx` sit INSIDE a longer string literal of another
 * quote kind, and is that string a sentence (eight or more words)? A JSON
 * `"action": "... grep -c '^X_TOKEN=' /opt/app/.env prints 0 ..."` holds the
 * shell's own quotes as text, so what follows the inner `'` is the rest of a
 * sentence, not a credential. The enclosing literal must be closed on the
 * line, and the walk honours backslash escapes.
 * @param {string} line
 * @param {number} openIdx index of the value's opening quote
 * @returns {boolean}
 */
function quoteInsideProseString(line, openIdx) {
  let delim = null;
  let start = -1;
  for (let i = 0; i < openIdx; i++) {
    const ch = line[i];
    if (delim) {
      if (ch === '\\') i++;
      else if (ch === delim) delim = null;
    } else if (ch === '"' || ch === "'" || ch === '`') {
      delim = ch;
      start = i + 1;
    }
  }
  if (!delim || delim === line[openIdx]) return false;
  let end = -1;
  for (let i = openIdx + 1; i < line.length; i++) {
    if (line[i] === '\\') i++;
    else if (line[i] === delim) { end = i; break; }
  }
  if (end === -1) return false;
  return line.slice(start, end).trim().split(/\s+/).length >= PROSE_STRING_MIN_WORDS;
}

/** Env-var names the file reads (`process.env.X`, `os.environ["X"]`, `getenv("X")`). */
function envNamesReadIn(text) {
  const names = new Set();
  const re = /(?:process\.env\.|process\.env\[\s*['"]|environ(?:\.get)?\s*[([]\s*['"]|getenv\(\s*['"]|Deno\.env\.get\(\s*['"]|(?:Bun|import\.meta)\.env\.|\benv\(\s*['"]|\$\{?)([A-Z][A-Z0-9_]+)/g;
  let m;
  while ((m = re.exec(text || '')) !== null) names.add(m[1]);
  return names;
}

const KEY_NAME_CRED_WORDS = new Set(['secret', 'token', 'password', 'passwd', 'credential', 'credentials']);
const KEY_NAME_VALUE_TAILS = new Set(['token', 'secret', 'key', 'password', 'passwd', 'pwd']);

/** `X_<TOKEN|SECRET|...>_KEY = "Y_TOKEN"`: the constant holds the NAME the credential is stored under. */
function isKeyNameConstant(identifier, value) {
  if (typeof identifier !== 'string' || !ENV_SLOT_NAME_RE.test(identifier) || !ENV_NAME_VALUE_RE.test(value)) return false;
  const w = slotWords(identifier);
  if (w.length < 3 || w[w.length - 1] !== 'key' || !KEY_NAME_CRED_WORDS.has(w[w.length - 2])) return false;
  const v = value.toLowerCase().split('_');
  return KEY_NAME_VALUE_TAILS.has(v[v.length - 1]);
}

function envNameIsReference(identifier, value, readNames) {
  if (!ENV_NAME_VALUE_RE.test(value)) return false;
  if (isReferenceSlot(identifier)) return true;
  if (readNames && readNames.has(value)) return true;
  // A key-NAME constant: an UPPER_SNAKE `<credential word>_KEY` constant (the key a secret is stored under) holding an
  // UPPER_SNAKE env-var name that ends in a credential word (`MERJAX_LEGACY_TOKEN_SECRET_KEY = "OLDHOST_API_TOKEN"`).
  // Narrow on purpose: a plain `API_KEY = "SOME_REAL_LOOKING_KEY"` or random upper-case words in a key slot still fire.
  if (isKeyNameConstant(identifier, value)) return true;
  const slot = slotWords(identifier);
  const val = value.toLowerCase().split('_');
  const norm = (a) => a.join('');
  if (slot.length > 0 && norm(val).includes(norm(slot))) return true; // apiKey: "VULTR_API_KEY"
  let shared = 0; // alias map: VAPRON_API_KEY -> TALLRIG_API_KEY
  while (shared < slot.length && shared < val.length && slot[slot.length - 1 - shared] === val[val.length - 1 - shared]) shared += 1;
  return shared >= 2;
}

const SELF_DESCRIBING_WORDS = new Set([
  'secret', 'key', 'value', 'token', 'password', 'pass', 'pwd', 'pw', 'api', 'test', 'fake', 'dummy', 'sample',
  'example', 'demo', 'mock', 'stub', 'default', 'fixture', 'bearer',
]);
const TEST_DATA_WORDS = new Set(['test', 'selftest', 'fixture', 'fake', 'mock', 'dummy', 'stub']);

/**
 * A value made ONLY of credential and stand-in words, with at most one short
 * alphanumeric tail: `SECRET-KEY-VALUE-9f3a`, `pw-secret-x9`. Three or more
 * segments, two or more of them from the word list; nothing else may appear.
 * @param {string} value
 * @returns {boolean}
 */
function isSelfDescribingPlaceholder(value) {
  const segs = String(value).split(/[-_]/);
  if (segs.length < 3) return false;
  const tail = segs[segs.length - 1];
  const words = /^[A-Za-z0-9]{1,4}$/.test(tail) && !SELF_DESCRIBING_WORDS.has(tail.toLowerCase()) ? segs.slice(0, -1) : segs;
  return words.length >= 2 && words.every((w) => SELF_DESCRIBING_WORDS.has(w.toLowerCase()));
}

/**
 * Two to five lower-case words (12 letters at most each) joined by `-` or `_`, one of them a test-data
 * word (`test-bearer`, `selftest-fixture-no-dns`): a value that declares
 * itself fixture data. Any digit, capital or symbol disqualifies it, and the
 * caller has already ruled out credential-shaped values.
 * @param {string} value
 * @returns {boolean}
 */
function isTestDataLabel(value) {
  // Every word at most 12 letters: a long lower-case run is random, not a word.
  if (value.length > 40 || !/^[a-z]{1,12}(?:[-_][a-z]{1,12}){1,4}$/.test(value)) return false;
  const words = value.split(/[-_]/);
  // A `test-` prefix on random letters is still a secret-shaped value: every word must be a real label word.
  return words.some((w) => TEST_DATA_WORDS.has(w)) && words.every(isNameWord);
}

/**
 * A run of ten or more consecutive characters counting up or down
 * (`0123456789`, `abcdefghij`, `9876543210`): nobody's generated key. Ten, not
 * eight: `abcdefgh` is filler in other rules' own real-credential controls.
 * @param {string} value
 * @param {number} [min]
 * @returns {boolean}
 */
function hasSequentialRun(value, min = 10) {
  const v = String(value).toLowerCase();
  let up = 1;
  let down = 1;
  for (let i = 1; i < v.length; i++) {
    const d = v.charCodeAt(i) - v.charCodeAt(i - 1);
    const alnum = /[0-9a-z]/.test(v[i]) && /[0-9a-z]/.test(v[i - 1]);
    up = alnum && d === 1 ? up + 1 : 1;
    down = alnum && d === -1 ? down + 1 : 1;
    if (up >= min || down >= min) return true;
  }
  return false;
}

/**
 * Value-only form: true when `value` (the text between the quotes) names a
 * file, a credential slot, a dunder sentinel, or is a recognised negative-probe
 * fixture literal, instead of holding a credential. Never when it is
 * credential-shaped. The decisions that need the NAME of the slot (prose, env
 * names, role words) are in `assignmentNamesSomething`.
 * @param {string} value
 * @returns {boolean}
 */
function valueNamesSomething(value) {
  if (typeof value !== 'string' || !value) return false;
  // Fabricated before random: a counting run (`0123456789abcdef`) or a value
  // made only of credential words (`SECRET-KEY-VALUE-9f3a`) has no secret in
  // it however high its measured entropy, so these are judged FIRST.
  // (A bare 32+ digit hex string is key-shaped whatever it spells: never a counting-run exemption.)
  if ((hasSequentialRun(value) && !/^[0-9a-fA-F]{32,}$/.test(value)) || isSelfDescribingPlaceholder(value)) return true;
  if (isCredentialShaped(value)) return false;
  if (isTestDataLabel(value)) return true;
  if (FILENAME_VALUE_RE.test(value)) return true;
  if (SENTINEL_VALUE_RE.test(value) || NEGATIVE_PROBE_RE.test(value)) return true;
  return LABEL_VALUE_RE.test(value) && LABEL_CREDENTIAL_WORD_RE.test(value)
    && !LABEL_PLACEHOLDER_WORD_RE.test(value);
}

// Short letters-only words that ARE what people use as passwords. A token or
// key slot holding one still fires; the word is not a product name.
const WEAK_WORD_RE = /^(?:password|passwd|passw0rd|secret|admin|administrator|changeme|letmein|welcome|qwerty|default|guest|hunter|master|monkey|dragon|sunshine|princess|football|iloveyou|trustno|abc)/i;

const USER_AGENT_PRODUCT_RE = /^[A-Za-z][A-Za-z0-9.]{2,23}\/\d{1,3}(?:\.\d{1,3}){1,2}$/;

/**
 * A short brand or product word in a TOKEN or KEY slot that names a product
 * or user-agent identity (`UA_TOKEN`, `USER_AGENT_TOKEN`, `PRODUCT_KEY`,
 * `BRAND_TOKEN`, `APP_NAME_TOKEN`): `UA_TOKEN = 'GateTest'` is a product name. One word, letters only, 4 to 11 characters,
 * at most two capitals (Capitalised or CamelCase of two words; `kQzXpLmR` has
 * four), not a word people use as a password. Password, secret, pass, pwd and
 * credential slots never take this exemption: a short word there is a weak
 * password. Digits or symbols (`hunter22`, `Summer2024!`) are never a name.
 * @param {string} identifier
 * @param {string} value
 * @returns {boolean}
 */
function isBrandWordInTokenSlot(identifier, value) {
  const w = slotWords(identifier);
  if (w.length === 0 || !(w[w.length - 1] === 'token' || w[w.length - 1] === 'key')) return false;
  if (w.some((x) => ['password', 'passwd', 'pwd', 'pass', 'passphrase', 'secret', 'credential'].includes(x))) return false;
  // Only a slot that names a product or user-agent IDENTITY. A bare API_KEY or
  // AUTH_TOKEN keeps firing: ten random letters are not told from a word by
  // their shape, so the slot has to say what the value is.
  const named = (i) => w[i] === 'user' && w[i + 1] === 'agent';
  const identity = w.some((x, i) => x === 'ua' || x === 'agent' || x === 'useragent' || x === 'product' || x === 'brand'
    || named(i) || ((x === 'app' || x === 'client') && w[i + 1] === 'name'));
  if (!identity) return false;
  // A user-agent product token (RFC 9110 `product/version`: `NyiloImport/1.0`): a name, a slash, a dotted
  // version. Random key material is not shaped like that, and the slot says it is an identity.
  if (USER_AGENT_PRODUCT_RE.test(value)) return true;
  if (!/^[A-Za-z]{4,11}$/.test(value) || WEAK_WORD_RE.test(value)) return false;
  return (value.match(/[A-Z]/g) || []).length <= 2;
}

// The last word of a phrase that NAMES a kind of credential (`a deploy token`, `an SSH key`, `a signed-in web session`).
// `password` and `passphrase` are not here: a phrase ending in one is a candidate secret, never a kind label.
const CREDENTIAL_KIND_NOUNS = new Set(['token', 'tokens', 'key', 'keys', 'secret', 'secrets', 'credential', 'credentials', 'grant', 'session', 'cookie', 'certificate', 'login']);
// The acronyms a kind label may carry in capitals (`a CI workflow token`, `an OAuth app grant`, `an SSH key`).
const KIND_ACRONYMS = new Set(['CI', 'SSH', 'OAuth', 'API', 'PAT', 'GPG', 'TLS', 'JWT', 'SSO', 'SAML', 'OIDC', 'CLI', 'SDK', 'MFA', 'TOTP', 'SMS', 'ID', 'AWS', 'GCP']);
// The imperative verbs an action-label map may open with (`create_api_key: "create an API key"`); the slot must start with the same verb.
const ACTION_VERBS = new Set(['create', 'generate', 'rotate', 'revoke', 'delete', 'regenerate', 'issue', 'copy', 'view', 'reveal', 'add', 'remove', 'reset', 'refresh', 'manage', 'use', 'enter', 'paste']);
// A slot that holds a human-chosen secret: never read as a label holder.
const PASSPHRASE_SLOT_RE_WORDS = new Set(['password', 'passwd', 'pwd', 'passphrase', 'pass']);

/**
 * `a personal access token`, `an app installation token`, `a CI workflow token`: a label that names the KIND of credential a
 * map entry stands for (`deploy_token: "a deploy token"`). Judged on the value, and never in a password or passphrase slot: a
 * lower-case article, then one to three more words (hyphenated compounds allowed), each lower case (at most 12 letters) or a
 * known acronym, the last a credential noun. Capitalised words, digits, underscores, a long run or any other shape is not a
 * label, so a vendor-prefixed or high-entropy value never passes (`ghp_...`, `glpat-...` carry no spaces at all).
 * Stated limit: a four-word passphrase spelled as an article phrase ending in a credential noun is read as a label.
 * @param {string} value
 * @param {string} [identifier] the full assigned name, when known
 * @returns {boolean}
 */
function namesACredentialKind(value, identifier) {
  if (typeof value !== 'string' || value.length > 60 || isCredentialShaped(value)) return false;
  if (slotWords(identifier).some((w) => PASSPHRASE_SLOT_RE_WORDS.has(w))) return false;
  let words = value.split(' ');
  // An action label (`create_api_key: "create an API key"`): one closed-list imperative verb, then the article phrase. The
  // slot's own first word must be that same verb, so `token: "use the admin key"` (no verb in the slot) is still a candidate.
  const verbed = ACTION_VERBS.has(words[0]) && slotWords(identifier)[0] === words[0];
  if (verbed) words = words.slice(1);
  if (words.length < 3 || words.length > 4 || !/^(?:a|an|the)$/.test(words[0])) return false;
  const plain = (w) => w.split('-').every((part) => /^[a-z]{1,12}$/.test(part) || KIND_ACRONYMS.has(part));
  if (!words.slice(1).every(plain)) return false;
  return CREDENTIAL_KIND_NOUNS.has(words[words.length - 1].toLowerCase());
}

/**
 * Slot-aware form. `valueNamesSomething`, plus, by what the slot is:
 *   - prose in a description slot, or a sentence about a credential (not a
 *     passphrase) anywhere;
 *   - an env-var NAME in a reference slot, a self-describing slot
 *     (`apiKey: "VULTR_API_KEY"`), an alias map, or a name the file reads;
 *   - a role word (`"password"`) in an ALL_CAPS env slot. A lower-case account
 *     field (`password: 'password'`) is a weak default and still fires.
 * @param {string} identifier the full assigned name
 * @param {string} value
 * @param {{readNames?: Set<string>}} [ctx]
 * @returns {boolean}
 */
function assignmentNamesSomething(identifier, value, ctx) {
  if (typeof value !== 'string' || !value) return false;
  if (valueNamesSomething(value)) return true;
  if (isCredentialShaped(value)) return false;
  if (namesACredentialKind(value, identifier)) return true;
  // The engine's one stand-in shape (`change-me`, `your-key`, `dummy`,
  // `...`): secrets: applies it to the whole match, so security:secret must too.
  if (PLACEHOLDER_VALUE_RE.test(value)) return true;
  if (proseIsExemptForSlot(identifier, value) || isFormatTemplate(value)) return true;
  if (isBrandWordInTokenSlot(identifier, value)) return true;
  if (valueLabelsSlot(identifier, value)) return true;
  if (envNameIsReference(identifier, value, ctx && ctx.readNames)) return true;
  return isRoleMapping(identifier, value);
}

/**
 * `WEBHOOK_SECRET: "Webhook signing secret"` (a name-to-label table, Tallrig legacy-names.ts):
 * the value is a short phrase of plain words that restates EVERY word of a slot of two or
 * more words. A name match alone is not evidence; the value must itself read as the slot's
 * label. Three to six letters-only words, no digit or symbol, a capitalised first word.
 * A one-word slot (`SECRET: "my secret garden"`) and a phrase that leaves a slot word out
 * (`DB_PASSWORD: "my secret garden"`) are passphrases and still fire.
 * @param {string} identifier
 * @param {string} value
 * @returns {boolean}
 */
function valueLabelsSlot(identifier, value) {
  if (typeof identifier !== 'string' || !ENV_SLOT_NAME_RE.test(identifier) || typeof value !== 'string') return false;
  const slot = slotWords(identifier);
  if (slot.length < 2 || slot.every((w) => w === 'api' || CREDENTIAL_KEY_WORDS.has(w))) return false;
  const words = value.trim().split(/\s+/);
  if (words.length < 3 || words.length > 6 || !/^[A-Z]/.test(words[0]) || !words.every((w) => /^[A-Za-z]+$/.test(w))) return false;
  const have = new Set(words.map((w) => w.toLowerCase()));
  return slot.every((w) => have.has(w));
}

/**
 * `POSTGRES_PASSWORD: "password"`: an ALL_CAPS env slot whose value is, in
 * lower case and exactly, one of the slot's OWN words, so the value names the
 * role the slot plays. Any other weak-password literal (`SECRET_TOKEN =
 * 'Password'`, `API_TOKEN = 'secret'`, `DB_PASSWORD = 'admin'`) is a weak
 * password and always fires, whatever its case. This is checked on the value
 * and the slot only: no file type decides it, so a `.ts` object and a compose
 * file are judged the same.
 */
function isRoleMapping(identifier, value) {
  if (typeof identifier !== 'string' || !ENV_SLOT_NAME_RE.test(identifier)) return false;
  if (!ROLE_LABEL_VALUE_RE.test(value) || value !== value.toLowerCase()) return false;
  return slotWords(identifier).includes(value);
}

const INERT_DEFAULT_RE = /^(?:user|username|pass|password|passwd|pwd)$/i;
const PLACEHOLDER_PIECES_RE = new RegExp(PLACEHOLDER_VALUE_RE.source, 'gi');
const PLACEHOLDER_FILLER_WORDS = new Set(['here', 'the', 'a', 'an', 'my', 'your', 'goes', 'value', 'for', 'to', 'me', 'this', 'with', 'in', 'of']);
// Private stand-in for a resolved reference while expansions are folded innermost-first.
const REF = '\uE000';
const EXPANSION_RE = /^\$\{[A-Za-z_]\w*(:?[-=+?])([^}]*)\}$/;
const INNERMOST_EXPANSION_RE = /\$\{[^${}]*\}/g;

/**
 * Is the WHOLE value a stand-in? `changeme`, `password`, `****`,
 * `<your-key>`, `your_password_here`: yes. `changeme2024!` and `Hunter2_todo`
 * merely CONTAIN a stand-in word, so they are a real credential and are
 * not. The test removes every stand-in word and filler word; if anything
 * is left, it is not a stand-in. Empty counts: nothing is committed.
 * @param {string} value
 * @returns {boolean}
 */
function isPlaceholderValue(value) {
  const v = String(value == null ? '' : value);
  if (!v || v === REF || INERT_DEFAULT_RE.test(v) || CREDENTIAL_REFERENCE_RE.test(v)) return true;
  if (isSelfDescribingPlaceholder(v)) return true;
  let hit = false;
  const rest = v.replace(PLACEHOLDER_PIECES_RE, () => { hit = true; return ' '; });
  return hit && rest.split(/[\s_.:-]+/).every((w) => !w || PLACEHOLDER_FILLER_WORDS.has(w.toLowerCase()));
}

/**
 * What a `${NAME...}` expansion stands for in a connection string. A bare
 * reference, or one whose word (any of `:-` `-` `:=` `=` `:+` `+` `:?` `?`) is
 * empty or wholly a stand-in, is `${X}` (a reference). Any other word IS
 * the value the expansion can yield, so it is judged as the literal it is.
 * @param {string} expansion e.g. `${P:-hunter2}`
 * @returns {string}
 */
function expansionStandIn(expansion) {
  const d = EXPANSION_RE.exec(expansion);
  if (!d || isPlaceholderValue(d[2])) return REF;
  return d[2];
}

/**
 * Resolve every `${...}` expansion in a string, innermost first, so a nested
 * default (`${P:-${Q:-RealPw99}}`) is judged by its innermost literal.
 * @param {string} text
 * @returns {string}
 */
function resolveExpansions(text) {
  let out = String(text || '');
  for (let i = 0; i < 16 && INNERMOST_EXPANSION_RE.test(out); i++) {
    INNERMOST_EXPANSION_RE.lastIndex = 0;
    out = out.replace(INNERMOST_EXPANSION_RE, expansionStandIn);
  }
  INNERMOST_EXPANSION_RE.lastIndex = 0;
  return out.split(REF).join('${X}');
}

/**
 * A connection string whose credential cannot authenticate anywhere: the host
 * is on the reserved `.invalid` TLD, or the password is an HTML-escaped
 * `<placeholder>`.
 * @param {string} url
 * @param {string} [line] the source line holding the url; a regex-syntax password slot is inert only on a regex-context line
 * @returns {boolean}
 */
function connectionStringIsInert(url, line) {
  if (line && REGEX_CONTEXT_RE.test(line) && REGEX_USERINFO_RE.test(url || '')) return true;
  const m = CONNECTION_PARTS_RE.exec(resolveExpansions(url));
  if (!m) return false;
  if (INVALID_HOST_RE.test(m[3])) return true;
  if (m[2] && CREDENTIAL_REFERENCE_RE.test(m[2])) return true;
  // A MASKING template: `postgres://user:***@host`, `:REDACTED@<host>`,
  // `postgres://[redacted]`. The password slot holds only mask characters or a
  // redaction word, or (no password at all) the host is itself a bracketed
  // redaction word. A real password sharing the URL is not a mask.
  if (m[2] && CONNECTION_MASK_RE.test(m[2])) return true;
  if (!m[2] && CONNECTION_MASKED_HOST_RE.test(m[3])) return true;
  return Boolean(m[2]) && ESCAPED_PLACEHOLDER_RE.test(m[2]);
}

/**
 * What any finding may say about a matched credential: first four characters
 * and the length, never the value. The one helper behind secrets and
 * security:secret previews.
 */
function secretShape(matchText) {
  const quoted = /(["'`])((?:(?!\1).)+)\1\s*[;,)]?\s*$/.exec(matchText || '');
  const value = quoted ? quoted[2] : String(matchText || '');
  return value ? `${value.slice(0, 4)}\u2026 (${value.length} chars)` : 'value not captured';
}

// A sentence a validator shows a person (`Password is required.`), not a credential: three to ten plain
// words, capitalised, ended by sentence punctuation, with a message verb. A passphrase has no full stop,
// and a key-shaped run (letters mixed with digits or base64) or a hyphenated word-run vetoes it.
const MESSAGE_VERB_RE = /\b(?:is|are|must|cannot|can't|does|do|not|required|invalid|incorrect|expired|at least|at most|match|matches)\b/i;
// The container a validator writes into (`errors.password =`, `errors['password'] =`, `errors: { password:`).
const ERROR_CONTAINER_RE = /(?:^|[^\w$])[A-Za-z_$]*[Ee]rrors?\s*(?:\.\s*|\[\s*['"`]?|[:=]\s*\{[^{}]*)$/;
function isValidationMessage(value) {
  const v = String(value).trim().replace(/["'`]+$/, '');
  const words = v.split(/\s+/).filter(Boolean);
  if (words.length < 3 || words.length > 10 || !/^[A-Z]/.test(v) || !/[.!?]$/.test(v)) return false;
  if (!words.every((w) => /^[A-Za-z0-9,.;:!?()']+$/.test(w))) return false;
  if ((v.match(/[A-Za-z0-9+/=_-]{12,}/g) || []).some((r) => /[A-Za-z]/.test(r) && /[0-9+/=]/.test(r))) return false;
  return MESSAGE_VERB_RE.test(v);
}

// A regular-expression fragment captured as a value (`(?<=token:")(.*)(?=")`): a lookaround, a
// capture of `.*`, or a class escape with a quantifier. Real credentials carry none of these.
const REGEX_FRAGMENT_RE = /\(\?(?:<?[=!]|:)|\(\.\*\??\)|\\[dwsbDWSB](?:[*+?]|\{\d)|\[\^?[^\]\s]+\][*+?{]/;
const isRegexFragment = (value) => REGEX_FRAGMENT_RE.test(String(value));

/**
 * Does an identifier-keyed match (`password = "..."`, `token:"..."`) hold a value that is
 * demonstrably not a credential: a regex fragment, or a validator's sentence written into an
 * error container (`errors.password = "Password is required."`)? Judged on the value and the
 * text before the match. A sentence alone in a credential slot stays judged (it may be a passphrase).
 * @param {string} matchText the regex match, identifier through value
 * @param {string} [before] the line text before the match
 * @returns {boolean}
 */
function holdsNonCredentialText(matchText, before = '') {
  const q = /['"`]([\s\S]*)$/.exec(String(matchText));
  if (!q) return false;
  if (isRegexFragment(q[1])) return true;
  return isValidationMessage(q[1]) && ERROR_CONTAINER_RE.test(String(before));
}

module.exports = {
  holdsNonCredentialText,
  isValidationMessage,
  secretShape,
  namesACredentialKind,
  FILENAME_VALUE_RE,
  CREDENTIAL_SHAPE_MIN_LENGTH,
  shannonEntropy,
  isCredentialShaped,
  isEnvVarNameValue,
  isProseValue,
  isDescriptionSlot,
  isReferenceSlot,
  proseIsExemptForSlot,
  slotAllowsProse,
  isDescriptionMapEntry,
  isEnvNameTableEntry,
  isFormatTemplate,
  envNamesReadIn,
  isNameWord,
  valueNamesSomething,
  assignmentNamesSomething,
  connectionStringIsInert,
  isPlaceholderValue,
  isSelfDescribingPlaceholder,
  quoteInsideProseString,
  jsonKeyIsCredential,
  resolveExpansions,
};
