'use strict';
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
const LABEL_VALUE_RE = /^[_-]?[a-z]+(?:[_.-][a-z]+){1,3}[_-]?$/;
const LABEL_CREDENTIAL_WORD_RE = /(?:^|[_.-])(?:password|passwd|secret|token|key|credential|auth|pat)(?:[_.-]|$)/;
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


// An environment-variable NAME used as a value: `apiKey: "VULTR_API_KEY"`, an
// alias map `VAPRON_API_KEY: "TALLRIG_API_KEY"`. Upper-case words joined by
// `_`, at least two, each a run of letters with at most one trailing digit
// (`S3_BUCKET`, `OAUTH2_TOKEN`). A random upper-case key mixes digits through
// its segments, and the entropy guard bounds the long ones anyway.
const ENV_NAME_VALUE_RE = /^[A-Z]+[0-9]?(?:_[A-Z]+[0-9]?)+$/;
// A sentinel constant: `"__gluecron_secret_undecryptable__"`. Dunder-wrapped.
const SENTINEL_VALUE_RE = /^__[A-Za-z0-9]+(?:_[A-Za-z0-9]+)*__$/;
// Prose describing an env var: `"app installation token"`. Two or more plain
// words, letters only: no digit, no symbol, nothing key-shaped.
const PROSE_WORD_RE = /^[A-Za-z][A-Za-z'’-]*[.,;:!?]?$/;
// A negative-probe token: lowercase words, one of which says it is not real
// (`glcr_garbage`). Tests plant these to prove a credential is rejected.
const NEGATIVE_PROBE_RE = /^[a-z]+(?:[_-][a-z]+){1,3}$/;
const NEGATIVE_PROBE_WORD_RE = /(?:^|[_-])(?:garbage|invalid|bogus|fake|dummy|nonexistent|nonsense|malformed|junk|notreal|notatoken|expired|revoked)(?:[_-]|$)/;
// The role words an ALL_CAPS env-var slot can hold as a label:
// `POSTGRES_PASSWORD: "password"` names the role, it is not a secret.
const ROLE_LABEL_VALUE_RE = /^(?:password|passwd|pwd|pass|secret|token|key)$/i;
const ENV_SLOT_NAME_RE = /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/;
// RFC 6761: `.invalid` never resolves, so a credential for a host on it
// authenticates nothing.
const INVALID_HOST_RE = /^(?:[a-z0-9-]+\.)*[a-z0-9-]+\.invalid$/i;
// `&lt;password&gt;` / `&#60;password&#62;`: a fill-this-in placeholder that
// went through HTML escaping.
const ESCAPED_PLACEHOLDER_RE = /^(?:&lt;|&#0*60;)[^&<>]{1,40}(?:&gt;|&#0*62;)$/i;
const CONNECTION_PARTS_RE = /^[a-z][a-z0-9+.-]*:\/\/(?:([^:@/?#\s]*)(?::([^@/?#\s]*))?@)?([^:/?#\s'"`]+)/i;

/** True when `value` is an upper-case env-var name (classes a and i). */
function isEnvVarNameValue(value) {
  return typeof value === 'string' && ENV_NAME_VALUE_RE.test(value);
}

/** Two or more plain words separated by spaces: a description, not a credential. */
function isProseValue(value) {
  if (typeof value !== 'string' || !/\s/.test(value.trim())) return false;
  const words = value.trim().split(/\s+/);
  return words.length >= 2 && words.every((w) => PROSE_WORD_RE.test(w));
}

/**
 * True when `value` (the text between the quotes) names something instead of
 * holding a credential: a filename, a credential-word slug, an env-var name,
 * a dunder sentinel, a prose description, or a negative-probe token. Never
 * when it is credential-shaped.
 * @param {string} value
 * @returns {boolean}
 */
function valueNamesSomething(value) {
  if (typeof value !== 'string' || !value) return false;
  if (isCredentialShaped(value)) return false;
  if (FILENAME_VALUE_RE.test(value)) return true;
  if (ENV_NAME_VALUE_RE.test(value) || SENTINEL_VALUE_RE.test(value)) return true;
  if (isProseValue(value)) return true;
  if (NEGATIVE_PROBE_RE.test(value) && NEGATIVE_PROBE_WORD_RE.test(value)) return true;
  return LABEL_VALUE_RE.test(value) && LABEL_CREDENTIAL_WORD_RE.test(value);
}

/**
 * Key-aware form: `valueNamesSomething`, plus an ALL_CAPS env-var slot
 * (`POSTGRES_PASSWORD`, at least one underscore) holding a role word
 * (`"password"`). A lower-case account field (`password: 'password'`) is a weak
 * default and still fires (tests/secrets-corpus6-precision.test.js).
 * @param {string} identifier the full assigned name
 * @param {string} value
 * @returns {boolean}
 */
function assignmentNamesSomething(identifier, value) {
  if (valueNamesSomething(value)) return true;
  return typeof identifier === 'string' && ENV_SLOT_NAME_RE.test(identifier)
    && typeof value === 'string' && ROLE_LABEL_VALUE_RE.test(value);
}

/**
 * A connection string whose credential cannot authenticate anywhere: the host
 * is on the reserved `.invalid` TLD, or the password is an HTML-escaped
 * `<placeholder>`.
 * @param {string} url
 * @returns {boolean}
 */
function connectionStringIsInert(url) {
  const m = CONNECTION_PARTS_RE.exec(url || '');
  if (!m) return false;
  if (INVALID_HOST_RE.test(m[3])) return true;
  return Boolean(m[2]) && ESCAPED_PLACEHOLDER_RE.test(m[2]);
}

module.exports = {
  FILENAME_VALUE_RE,
  CREDENTIAL_SHAPE_MIN_LENGTH,
  shannonEntropy,
  isCredentialShaped,
  isEnvVarNameValue,
  isProseValue,
  valueNamesSomething,
  assignmentNamesSomething,
  connectionStringIsInert,
};
