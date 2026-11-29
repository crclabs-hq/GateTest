/**
 * Secrets Module - Scans for hardcoded secrets, API keys, tokens, and passwords.
 * Zero tolerance for secrets in source code or git history.
 */

const BaseModule = require('./base-module');
const { honoured } = require('../core/inline-markers');
const { findRepoRoot, isOwnGateTestRepo } = require('../core/repo-root');
const { gitignoreCovers } = require('../core/gitignore-covers');
const fs = require('fs');
const path = require('path');
const { repoRelative } = require('../core/repo-path');
const { WALK_EXCLUDES, isSecretScanPath } = require('../core/walk-excludes');
const { literalKindAt } = require('../core/source-strip');
const { checkHistory } = require('../core/secret-history');
const { ParseIndex } = require('../core/parse-index');
const { liveCredentialKind } = require('../core/live-credential-format');
const { findAstReconstructedSecrets } = require('../core/ast-secrets');

/**
 * Values that ANNOUNCE they are not credentials.
 *
 * This regex existed twice, character-for-character, with a comment above one
 * copy reading "rather than duplicating the placeholder list — one definition,
 * one behaviour". The two copies had already diverged: one carried the `i`
 * flag and one did not, so `CHANGEME` was suppressed on the env-fallback path
 * and reported on the main scan path. A comment asserting single-sourcing is
 * not single-sourcing.
 *
 * `<...>` was added 2026-09-01 when documentation files were brought into
 * scope. Angle brackets are THE convention for a fill-this-in slot, and
 * NodeGoat's README carries the canonical example:
 *
 *     mongodb://<username>:<password>@<cluster>/<dbname>?ssl=true
 *
 * which the Database-URL rule matched. Without this, switching on docs
 * scanning traded a false negative for a false positive.
 */
// An ELIDED value cannot be a working credential. Documentation redacts by
// truncation — `sk_test_51...`, `sk-ant-api03-...`, `MIIE...` — and
// docs/ops/GO_LIVE_RUNBOOK.md was reported as a committed secret at ERROR
// severity for a table of exactly those examples. Every customer with a
// setup runbook has the same table.
//
// Three dots or more, never one or two: a JWT is `header.payload.signature`
// and a real key can contain a dot, so `\.{3,}` is the line between a
// truncation mark and ordinary punctuation.
//
// The shape list itself lives in src/core/env-placeholder.js beside the
// present-but-fake env detector the website reads through its
// `env-placeholder` shim \u2014 one definition of "this value is filler" (#842
// DR-6: `secret_key: str = "change-me-in-production"` was reported because
// only the unhyphenated `changeme` was listed here).
const { PLACEHOLDER_VALUE_RE } = require('../core/env-placeholder');

/**
 * A bullet/asterisk RUN is a UI's own redaction, not a value someone typed \u2014
 * `secret: "whsec_\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022"` (AlecRae webhooks.ts:63/90/132/214, a masked
 * example rendered by a settings page) cannot authenticate anything with
 * three-plus mask characters standing in for the real bytes. Three or more
 * so a single literal `*` (a glob, a markdown bullet) never trips it.
 */
const MASKED_VALUE_RE = /[\u2022*]{3,}/;

/**
 * A Database-URL match is a CREDENTIAL only when it carries one.
 *
 * Measured 2026-09-05 on four third-party repos (corpus6): every blocking
 * Database-URL finding was one of three shapes, none of them a secret \u2014
 *
 *   nestjs/nest   integration/mongoose/src/app.module.ts:7
 *       MongooseModule.forRoot('mongodb://localhost:27017/test')
 *   prisma        packages/1-framework/3-tooling/cli/scripts/record.ts:171
 *       const DEFAULT_DATABASE_URL = 'postgres://postgres:postgres@127.0.0.1:5433/postgres'
 *   prisma        packages/3-extensions/mongo/src/runtime/binding.ts:122
 *       '... (e.g. mongodb://host:27017/mydb), or pass dbName explicitly'
 *
 * A URL with no userinfo names a LOCATION. On a loopback host that location
 * is the developer's own machine and discloses nothing; a placeholder host
 * (`host`, `example.com`) is documentation. A URL whose password is the word
 * `password` / `pass` / `PASS` is a template, and `postgres:postgres` on
 * loopback is the Docker image default that no one chose.
 *
 * Deliberately NOT suppressed, and pinned by the NodeGoat recall floor: a
 * credential-less URL to a NAMED host (`mongodb://mongo:27017/nodegoat` in
 * docker-compose.yml \u2014 that host name is topology), a real password on any
 * host including loopback, and `user==pass` on a non-loopback host.
 */
const DB_URL_PARTS_RE = /^[a-z][a-z0-9+.-]*:\/\/(?:([^:@/?#]*)(?::([^@/?#]*))?@)?(\[[^\]]+\]|[^:/?#]+)/i;
const LOOPBACK_HOST_RE = /^(?:localhost|127(?:\.\d{1,3}){3}|0\.0\.0\.0|\[::1\]|::1)$/i;
// Filler the shared PLACEHOLDER_VALUE_RE does not name (holdout 2026-11-24:
// fastapi's `.env` full of `changethis`), and values that are not secrets at all.
const EXTRA_FILLER_RE = /(?:^|[^a-z0-9])(?:change[_-]?this|your[_-][\w-]*here)(?=[^a-z0-9]*$)/i;
// `password = "{{ password }}"`: a template slot filled at render time.
const TEMPLATE_SLOT_VALUE_RE = /["'`]\s*\{\{[^{}]*\}\}\s*["'`]?$/;
// A bcrypt hash is a one-way digest, never a credential, wherever it sits.
const BCRYPT_HASH_VALUE_RE = /["'`]\$2[abxy]\$\d{2}\$[./A-Za-z0-9]{53}["'`]?/;
// `${VAR:?Variable not set}`: a message with a space is an error sentence, not a value.
// One word (`${P:?RealPw99}`) could be the password itself and stays judged.
const ERROR_EXPANSION_RE = /\$\{([A-Za-z_]\w*):?\?[^}\s]*\s[^}]*\}/g;
const isFillerValue = (v) => PLACEHOLDER_VALUE_RE.test(v) || EXTRA_FILLER_RE.test(v);

const PLACEHOLDER_HOST_RE = /^(?:host|hostname|server|db[-_]?host|your[-_]?host|my[-_]?host|(?:[a-z0-9-]+\.)*example\.(?:com|org|net))$/i;
const COMPOSE_SAME_DEFAULT_RE = /^[a-z][a-z0-9+.-]*:\/\/\$\{[A-Za-z_]\w*:?-([A-Za-z0-9_]+)\}:\$\{[A-Za-z_]\w*:?-\1\}@[a-z0-9_-]+(?::\d+)?(?:[/?#]|$)/i;
const QUERY_PASSWORD_PARAM_RE = /(?:password|passwd|pwd|pass)$/i;

function safeDecode(text) {
  try { return decodeURIComponent(String(text).replace(/\+/g, ' ')); } catch { return String(text); }
}

/**
 * True when the URL's query string carries a password parameter whose value
 * is a real literal: not empty, not a reference, not wholly a stand-in. A
 * `?password=...` credential is a credential whatever the userinfo says.
 * Parameter names are URL-decoded first (`pass%77ord`) and any name ENDING in
 * password / passwd / pwd / pass counts (`sslpassword`).
 * @param {string} url
 * @returns {boolean}
 */
function queryCarriesPassword(url) {
  const q = String(url).split('?')[1];
  if (!q) return false;
  for (const pair of q.split(/[&;#]/)) {
    const eq = pair.indexOf('=');
    if (eq < 0 || !QUERY_PASSWORD_PARAM_RE.test(safeDecode(pair.slice(0, eq)))) continue;
    const v = pair.slice(eq + 1);
    if (/^%s$/.test(v) || isPlaceholderValue(safeDecode(v))) continue;
    return true;
  }
  return false;
}

/**
 * A Database URL with its credential VALUES taken out (expansions resolved,
 * the userinfo password and every password-named query value removed), so the
 * generic "this match contains a stand-in word" gate judges the host and
 * path only. The credential itself is judged whole by
 * `_databaseUrlIsPlaceholder`: `changeme2024!` contains a stand-in word and
 * is still a password.
 * @param {string} url
 * @returns {string}
 */
function urlWithoutCredentialValues(url) {
  const [head, query = ''] = resolveExpansions(url).split('?');
  const bare = head.replace(/(\/\/[^:@/\s]*):[^@/\s]*@/, '$1@');
  const kept = query.split(/[&;#]/).filter((pair) => {
    const eq = pair.indexOf('=');
    return eq < 0 || !QUERY_PASSWORD_PARAM_RE.test(safeDecode(pair.slice(0, eq)));
  });
  return kept.length ? `${bare}?${kept.join('&')}` : bare;
}

/**
 * Is column `col` of `line` JSX DISPLAY TEXT — plain text rendered between a
 * tag's `>` and the next `{` expression hole, not a JS string or comment?
 * Same heuristic feature-flag.js (`jsxTextContext`) and money-float.js
 * (`inside JSX children`) already use: `src/core/source-strip.js` treats JSX
 * text as ordinary code (there is no JS string/comment syntax around it — see
 * claude-compliance.js's `kind === 'code'` comment), so only the file
 * extension plus a nearby unclosed `>` can tell JSX text from real code.
 *
 * `src/routes/admin-database.tsx:172` (#682) renders
 * `DATABASE_URL=postgres://gluecron:&lt;password&gt;@postgres:543…` inside a
 * `<code>` element as documentation — the `>` of `<code>` sits before the
 * match with no `{` in between.
 */
const JSX_FILE_RE = /\.[jt]sx$/i;

/**
 * Keys a vendor DESIGNS to ship in a client bundle are public by contract,
 * not leaked. Stripe publishable keys announce it in the prefix. Algolia
 * DocSearch keys do not \u2014 they are 32 hex chars like any other Algolia key \u2014
 * so those are recognised only inside an `algolia:` / `docsearch` block
 * that says nothing about `admin` or `write`:
 *
 *   trpc/trpc  www/docusaurus.config.ts:48
 *       algolia: { appId: 'BTGPSR4MOE', apiKey: '<32-hex search-only key>', indexName: 'trpc' }
 *
 * Docusaurus's own template comments that line "Public API key: it is safe
 * to commit it". A search-only key cannot read, write or list indices.
 */
const PUBLISHABLE_KEY_RE = /^pk_(?:live|test)_[A-Za-z0-9]+$/;
const ALGOLIA_KEY_RE = /^[a-f0-9]{32}$/;
const SEARCH_CONFIG_WINDOW = 6;
// Tokens in a key's own name that mean it is NOT the public search key.
const PRIVILEGED_KEY_TOKENS = new Set(['admin', 'write', 'secret', 'master', 'private']);

/**
 * Files whose whole purpose is to hold key material. The line-pattern loop
 * is wrong for them \u2014 a PEM body is base64, and a 200 KB CA bundle is 3,000
 * lines of it \u2014 so they are classified by their header instead:
 * private key material, recognisably public (a certificate, a public key,
 * a CSR), or unknown.
 *
 * Until 2026-09-05 the module never opened these at all. OWASP NodeGoat's
 * committed `artifacts/cert/server.key` \u2014 a real RSA private key \u2014 was only
 * ever reported as ".gitignore missing pattern: *.key", which names the
 * wrong defendant: adding the line would not un-commit the key.
 */
// A directory segment that is a fixture/example/mock dir, or a basename in
// which fixture/example/mock is a whole token (`.env.example`, `fixture.key`,
// `user.mock.ts`, `MockServer.ts`) — never a substring of a longer word.
// No `i` flag: with it `[A-Z]` matches lowercase and `mockingbird` is a mock.
const FIXTURE_PATH_RE = /(?:^|\/)(?:__fixtures__|[Ff]ixtures?|[Ee]xamples?|[Ss]amples?|__mocks__|[Mm]ocks?)(?:\/|$)|(?:^|\/)[^/]*(?:^|[._-]|\b)(?:[Ff]ixture|[Ee]xample|[Mm]ock)s?(?=[._-]|[A-Z]|$)[^/]*$/;
const KEY_FILE_EXTENSIONS = new Set(['.pem', '.key', '.p8', '.pk8', '.ppk']);
const KEY_FILE_HEAD_BYTES = 64 * 1024;
const PRIVATE_KEY_HEADER_RE = /-----BEGIN (?:(?:RSA|EC|DSA|OPENSSH|ENCRYPTED|PGP) )?PRIVATE KEY(?: BLOCK)?-----|^PuTTY-User-Key-File-\d/m;
const PUBLIC_PEM_HEADER_RE = /-----BEGIN (?:(?:TRUSTED |X509 )?CERTIFICATE|PUBLIC KEY|CERTIFICATE REQUEST|NEW CERTIFICATE REQUEST|X509 CRL)-----/;

/**
 * Credential types recognisable from the VALUE alone.
 *
 * These carry a vendor prefix or a structural header — `AKIA…`, `sk_live_…`,
 * `ghp_…`, `-----BEGIN … PRIVATE KEY-----`. Nobody writes one to illustrate a
 * concept, so finding one in a README means a key is in the README.
 *
 * Everything else in `this.patterns` keys off the IDENTIFIER (`password`,
 * `api_key`, `token`) and matches any 8+ character value after it. That is
 * exactly what authentication documentation contains, which is why the two
 * groups have to be told apart rather than treated as one "credential rule"
 * family. Measured on axios: nine doc false positives, every one from the
 * identifier-keyed group, none from this one.
 */
const VENDOR_SHAPED_TYPES = new Set([
  'Private Key',
  'GitHub PAT',
  'GitHub OAuth Token',
  'GitHub User/Server/Refresh Token',
  'GitHub Fine-Grained Token',
  'OpenAI/Stripe Key',
  'API Secret Key',
  'Stripe Live Key',
  'Stripe Restricted Live Key',
  'Stripe Webhook Secret',
  'Slack Token',
  'AWS Access Key ID',
  'npm Access Token',
  'SendGrid API Key',
  'PyPI Upload Token',
]);

/**
 * Where a credential-shaped value is an ILLUSTRATION — a test tree or a
 * documentation file — the question is no longer "does this look like a
 * key" (it does; that is what a fixture is for) but "could this one be
 * live". Fifty-three of this repository's own test files were reported as
 * "potential secret(s)" on 2026-09-13, every one a fixture the test plants
 * on purpose (`apiKey: 'test-key'`, `ghp_AAAA…`, AWS's published example
 * key), and security.js already draws the first half of this line:
 * identifier-keyed matches (`password = "…"`) key off the NAME, and the
 * name is exactly what fixtures are full of.
 *
 * The second half is what a vendor-shaped value cannot be:
 *   - a PUBLISHED example. AWS documents `AKIAIOSFODNN7EXAMPLE` /
 *     `wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY` as the pair to write in
 *     docs; they authenticate nothing anywhere.
 *   - visibly SYNTHETIC. A run of one character (`ghp_AAAA…`), a short unit
 *     repeated (`ghp_realrealreal…`), or the alphabet / the digits in order
 *     (`ghp_1234567890abcdef…`) is a value typed to have the right length.
 *     Random base62 hits none of these: a six-run is (1/62)^5 per position.
 *   - a PEM header with no key material behind it. `\`-----BEGIN RSA
 *     PRIVATE KEY-----\n${body}\n…\`` and a header alone in an array of
 *     lines carry no bits; a real key has 64-character base64 lines whose
 *     TAIL is random (the openssh / PKCS#8 preambles are constant and DO
 *     contain runs, so only the last 32 characters of a line are judged).
 *
 * Anything that passes those tests in a test tree stays a warning — "a
 * test file does not make an AWS key fake" (security.js). Outside test
 * trees and prose nothing here applies: a synthetic key in src/ is a
 * placeholder someone will replace in place, and stays an error.
 */
const PUBLISHED_EXAMPLE_CREDENTIALS = new Set([
  // Exact strings only (never a pattern, never the word EXAMPLE alone): a key
  // one character different is a real-shaped key and still fires.
  // AWS IAM user guide, "Access keys": https://docs.aws.amazon.com/IAM/latest/UserGuide/id_credentials_access-keys.html
  'AKIAIOSFODNN7EXAMPLE',
  'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
  // AWS CLI v1 guide, "Configuration and credential file settings" (the [user1] profile example):
  // https://docs.aws.amazon.com/cli/v1/userguide/cli-configure-files.html
  'AKIAI44QH8DHBEXAMPLE',
  'je7MtGbClwBF/2Zp9Utk/h3yCo8nvbEXAMPLEKEY',
]);

/**
 * Documented example values on a line: every published example that appears
 * in `text` as a whole token. They are reported at info, "documented example
 * value", wherever they sit; they authenticate nothing anywhere.
 *
 * @param {string} text
 * @returns {string[]}
 */
function documentedExamplesIn(text) {
  return [...PUBLISHED_EXAMPLE_CREDENTIALS].filter((e) => {
    const at = text.indexOf(e);
    return at !== -1 && !/[A-Za-z0-9/+]/.test(text[at - 1] || '') && !/[A-Za-z0-9/+=]/.test(text[at + e.length] || '');
  });
}

/** `text` with each documented example (and the quotes around it) replaced by `0`. */
function withoutDocumentedExamples(text, examples) {
  let out = text;
  for (const e of examples) {
    const bare = e.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
    out = out.replace(new RegExp(`(['"\`])${bare}\\1|${bare}`, 'g'), '0');
  }
  return out;
}
// A slot with one of these words never takes the sentence exemption: a word list
// (a mnemonic, a diceware phrase) is a credential there.
const PASSPHRASE_SLOT_WORDS = new Set(['password', 'passwd', 'pwd', 'pw', 'pass', 'passcode', 'passphrase', 'phrase', 'secret', 'secrets',
  'credential', 'credentials', 'cred', 'creds', 'seed', 'mnemonic', 'recovery', 'wallet']);
// A UI-copy slot (`create_api_key`, `api_key_label`) or the copy map holding it (`FOO_COPY`): the slot, never the value alone.
const COPY_SLOT_LEAD_WORDS = new Set(['create', 'new', 'add', 'get', 'generate', 'copy', 'show', 'your', 'enter', 'revoke', 'rotate', 'delete', 'remove', 'view', 'manage', 'edit', 'update', 'regenerate', 'reveal', 'paste']);
const COPY_SLOT_TRAIL_WORDS = new Set(['label', 'hint', 'title', 'copy', 'text', 'message', 'placeholder', 'description', 'help', 'cta']);
// Stated limit: a passphrase made only of ordinary message words under a verb-led slot
// (`your_api_key`, `new_api_key`) is accepted; a bare `apiKey` slot never is.
const COPY_MAP_LAST_WORDS = new Set(['copy', 'labels', 'messages', 'strings', 'text', 'i18n']);
/** Is the LAST WORD of the object name (split on `_`, `$`, camelCase) a copy-map word? `CONTEXT` and `pretext` are not. */
const isCopyMapName = (name) => {
  const w = String(name).replace(/([a-z0-9])([A-Z])/g, '$1 $2').split(/[^A-Za-z0-9]+/).filter(Boolean);
  return w.length > 0 && COPY_MAP_LAST_WORDS.has(w[w.length - 1].toLowerCase());
};
const MAP_OPEN_RE = /(?:^|[\s,(])([A-Za-z_$][\w$]*)\s*(?::[^=]*)?=\s*\{\s*$/;
// A slot that names a MESSAGE for a person (`InvalidProviderToken`), not a credential slot.
const MESSAGE_LEAD_WORDS = new Set(['invalid', 'expired', 'missing', 'bad', 'unknown', 'unexpected', 'wrong', 'failed', 'rejected', 'denied']);
const MESSAGE_ANY_WORDS = new Set(['error', 'errors', 'message', 'msg', 'description', 'desc', 'label', 'title', 'hint', 'reason', 'text', 'help', 'tooltip', 'placeholder', 'caption']);
// What a next line may start with if the literal was the whole value: it closes the structure, or it
// positively begins a new entry (a key followed by `:`, `=` or `=>`) or a statement that cannot continue an
// expression. Anything else (a word operator such as and/or/if/in/instanceof/not, any symbol operator, a
// quote, a call) may carry the expression on, so the literal is then not the whole value.
const NEXT_LINE_ENDS_ENTRY_RE = new RegExp([
  String.raw`^[)\]},;]`,
  String.raw`^(?:[A-Za-z_$][\w$-]*|"[^"]*"|'[^']*')\s*(?::|=>|=(?!=))`,
  String.raw`^(?:const|let|var|return|export|import|function|class|def|end|fi|done)\b`,
].join('|'));
const LITERAL_LOOKAHEAD_LINES = 20;

/**
 * Is the string literal that closes on this line the WHOLE right-hand side? Positive and total:
 * after the closing quote, closers `) ] }`, whitespace, complete `/* c *\/` comments and `as const`
 * are skipped, then a line comment (`//`, `#`) ends the line. What remains must be empty or begin with
 * `,` or `;` (the entry ended). When it is empty the NEXT non-blank, non-comment-only line decides: it
 * must close the structure or positively start a new entry (NEXT_LINE_ENDS_ENTRY_RE: a closer, `,`, `;`, a
 * key followed by `:`, `=` or `=>`, or a statement keyword). An accept list: a word operator (and, or, if, in,
 * instanceof) or any symbol operator is not prose. So are twenty lines of blanks and comments, an
 * unterminated `/*`, or code after the literal (a false alarm, never a false quiet).
 * @param {string} after text after the closing quote
 * @param {string[]} lines the file's lines
 * @param {number} i index of the line holding the literal
 * @returns {boolean}
 */
function literalIsWholeValue(after, lines, i) {
  let rest = String(after).replace(/\r/g, '');
  for (;;) {
    rest = rest.replace(/^[\s)\]}]+/, '');
    if (rest.startsWith('/*')) {
      const close = rest.indexOf('*/');
      if (close < 0) return false;
      rest = rest.slice(close + 2);
    } else if (/^as\s+const\b/.test(rest)) {
      rest = rest.replace(/^as\s+const\b/, '');
    } else break;
  }
  if (rest.startsWith('//') || rest.startsWith('#')) rest = '';
  if (rest.startsWith(',') || rest.startsWith(';')) return true;
  if (rest !== '') return false;
  for (let j = i + 1; j <= i + LITERAL_LOOKAHEAD_LINES; j++) {
    if (j >= lines.length) return true;
    let t = String(lines[j]).replace(/\r/g, '').trim();
    while (t.startsWith('/*') && t.includes('*/')) t = t.slice(t.indexOf('*/') + 2).trim();
    if (t.startsWith('/*')) return false;
    if (t === '' || t.startsWith('//') || t.startsWith('#')) continue;
    return NEXT_LINE_ENDS_ENTRY_RE.test(t);
  }
  return false;
}
const SYNTHETIC_RUN_RE = /(.)\1{5,}|(.{2,4})\2{3,}/;
const KEY_MATERIAL_RE = /[A-Za-z0-9+/=]{48,}/g;
const SEQUENTIAL_RUN = 8;

/**
 * The identifier-keyed patterns: matched on the NAME (`token = "…"`), any
 * 8+ character value. Everything below applies to these three only — a
 * vendor-shaped value is a credential whatever it is assigned to.
 */
const IDENTIFIER_KEYED_TYPES = new Set(['API Key', 'Password/Secret', 'Token']);

/**
 * What may sit between an identifier-keyed NAME and its quoted value: `:` or
 * `=`, or a type annotation and then `=`.
 *
 * The annotation arm exists because the typed shape was invisible:
 *
 *   DavenRoe  backend/app/core/config.py:12
 *       secret_key: str = "…"             (pydantic Settings)
 *   TypeScript
 *       const apiToken: string = "…";
 *
 * A type is a dotted name, optionally subscripted (`Optional[str]`), optionally
 * a `|` union (`str | None`). It cannot contain a quote, `:`, `=` or `(`, so
 * the match still begins at the keyword and still cannot reach past the value
 * into another field — the property tests/secrets-value-extraction.test.js
 * guards.
 */
const TYPE_NAME = String.raw`[A-Za-z_][\w.]*(?:\[[\w.,\s|]*\])?`;
const IDENT_ASSIGN = String.raw`(?:\s*:\s*${TYPE_NAME}(?:\s*\|\s*${TYPE_NAME})*\s*=(?!=)|\s*[:=])\s*['"][^'"]{8,}`;

/** An identifier-keyed pattern: `name` (a regex source) followed by IDENT_ASSIGN. */
function identifierKeyed(name) {
  return new RegExp(`(?:${name})${IDENT_ASSIGN}`, 'gi');
}

/**
 * RFC 6749's own vocabulary is not a credential (#682, Gluecron):
 *
 *   scripts/doctor.ts:124
 *       const badRefresh = await jpost("/oauth/token",
 *         { grant_type: "refresh_token", refresh_token: "<a real-looking test value>" })
 *
 * `refresh_token`, `authorization_code`, `client_credentials`, `password`,
 * `bearer`, `code` and `token` are the well-known enum values OAuth defines
 * for a `grant_type` / `token_type` / `response_type` field — the STRING
 * naming the flow, never a secret that authenticates anything. A line that
 * names one of those three fields and whose matched value IS one of those
 * seven words, in any case, is a protocol constant beside the credential the
 * line is actually about — not the credential itself.
 */
const OAUTH_ENUM_VALUES = new Set([
  'refresh_token', 'authorization_code', 'client_credentials', 'password', 'bearer', 'code', 'token',
]);
// `KEY=value with spaces` in a dotenv file, the key naming a credential.
const UNQUOTED_DOTENV_SECRET_RE = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*(?:PASSWORD|PASSWD|PWD|PASSPHRASE|SECRET|TOKEN|API_?KEY)[A-Za-z0-9_]*)\s*=\s*([^'"\s#$`][^#\r\n$`]*?)\s*$/i;
const isProseLike = (v) => /^[A-Za-z][A-Za-z'-]*(?:\s+[A-Za-z][A-Za-z'-]*)+$/.test(v) && v.length >= 8;
const OAUTH_FIELD_RE = /\b(?:grant_type|token_type|response_type)\s*[:=]/i;

// FILENAME_VALUE_RE, isCredentialShaped and the label shape: one definition,
// src/core/secret-value-shape.js (shared with security.js's security:secret).
const {
  FILENAME_VALUE_RE, CREDENTIAL_SHAPE_MIN_LENGTH, isCredentialShaped, assignmentNamesSomething,
  connectionStringIsInert, isPlaceholderValue, resolveExpansions, secretShape, proseIsExemptForSlot, slotAllowsProse, isDescriptionMapEntry, isEnvNameTableEntry, envNamesReadIn, quoteInsideProseString, jsonKeyIsCredential,
} = require('../core/secret-value-shape');
const { isMessageText } = require('../core/message-vocabulary');

/**
 * Words that mark an env-var NAME as secret-bearing for the Fallback Secret
 * rule (#682, Gluecron) — matched as a whole `_`/`-`/camelCase SEGMENT, never
 * a substring (Doctrine §5). `WEBAUTHN_RP_NAME` contains the raw substring
 * "auth" (WEB-AUTH-N) the way `.git` is a substring of `.github`; segmenting
 * on word boundaries and comparing whole segments is what tells
 * `AUTH_SECRET` (segment "secret") apart from `WEBAUTHN_RP_NAME` (segments
 * "webauthn", "rp", "name" — a display-name field, not a credential).
 * `auth` alone is deliberately NOT in this list: a var named bare `AUTH`
 * could as easily be a mode flag as a secret, and every case this module
 * actually needs (`AUTH_SECRET`, `AUTH_TOKEN`) already carries a word that
 * IS on the list.
 */
const SECRET_BEARING_NAME_WORDS = new Set([
  'secret', 'token', 'key', 'password', 'pass', 'private', 'credential', 'credentials', 'passphrase', 'dsn', 'apikey',
]);

/** Split an identifier into lowercase `_`/`-`/camelCase segments. */
function nameSegments(name) {
  return name
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .split(/[_-]+/)
    .map((s) => s.toLowerCase())
    .filter(Boolean);
}

/** True when `name` has a whole segment that reads as secret-bearing. */
function isSecretBearingName(name) {
  return nameSegments(name).some((seg) => SECRET_BEARING_NAME_WORDS.has(seg));
}

/**
 * A fallback value with its own embedded credential is secret-bearing
 * whatever the variable is called — `DATABASE_URL ?? 'postgres://u:p@h'`
 * names no SECRET/TOKEN/KEY word but the literal is a live connection string.
 */
const URL_WITH_CREDENTIAL_RE = /^[a-z][a-z0-9+.-]*:\/\/[^:@/?#]+:[^@/?#]+@/i;

/**
 * A TRIVIAL fallback value is not a secret even on a secret-bearing name: a
 * bare hostname/domain, or a single plain word short of credential shape —
 * `WEBAUTHN_RP_NAME || "gluecron"` is a display name, not a password, and
 * `SUPPORT_HOST || "mail.example.com"` is a location. Anything with a digit,
 * a symbol, mixed case, or more than one word survives this and is judged
 * the normal way (placeholder / prose / reference checks below).
 */
const BARE_HOSTNAME_RE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/i;
function isTrivialFallbackValue(value) {
  if (BARE_HOSTNAME_RE.test(value)) return true;
  // A LOCATION, not a credential: a URL with no userinfo, or a relative file
  // path ending in a known extension — `CELITECH_TOKEN_URL ??
  // "https://api.celitech.com/oauth2/token"`, `DEPLOY_MANIFEST_KEY ??
  // "deploys/manifest.json"` (Tallrig 2026-10-03). Every path and query
  // segment must itself fall short of credential shape, so a webhook URL
  // carrying its secret in the path (`/services/T0/B0/<random>`) still counts.
  const url = /^[a-z][a-z0-9+.-]*:\/\/([^/?#]*)(.*)$/i.exec(value);
  if (url && !url[1].includes('@')) {
    return url[2].split(/[/?#&=]+/).filter(Boolean).every((seg) => !isCredentialShaped(seg));
  }
  if (/^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+$/.test(value)) {
    const segs = value.split('/');
    return FILENAME_VALUE_RE.test(segs[segs.length - 1]) && segs.every((seg) => !isCredentialShaped(seg));
  }
  return /^[A-Za-z]+$/.test(value) && value.length < CREDENTIAL_SHAPE_MIN_LENGTH;
}

/**
 * A doctest line is documentation whatever file it sits in:
 *
 *   django/django  django/template/base.py:746
 *       >>> token = 'variable|default:"Default value"|date:"Y-m-d"'
 *
 * That line is inside a docstring, which the mask below also catches — but
 * `>>>` in a .rst or a README is the same thing, and the prompt is the
 * cheaper, more direct test.
 */
const DOCTEST_LINE_RE = /^\s*(?:>>>|\.\.\.)\s/;

/**
 * Files the source stripper parses well enough to answer "is this line
 * inside a block comment / docstring / regex literal". Everything else
 * (config formats, shell, prose) keeps the line-start comment test only —
 * the line-level fallback stripper cannot see a block that spans lines,
 * and guessing would fail toward silence.
 */
const DOC_CONTEXT_EXTENSIONS = new Set(['.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx', '.py', '.go', '.rs', '.java']);

/** Eight or more characters each one code point after (or before) the last. */
function hasSequentialRun(value, n = SEQUENTIAL_RUN) {
  let up = 1;
  let down = 1;
  for (let i = 1; i < value.length; i += 1) {
    const d = value.charCodeAt(i) - value.charCodeAt(i - 1);
    up = d === 1 ? up + 1 : 1;
    down = d === -1 ? down + 1 : 1;
    if (up >= n || down >= n) return true;
  }
  return false;
}

/** Not a published example and not visibly synthetic (a run of one character, a repeated unit, digits in order). */
function isRealLookingValue(value) {
  if (PUBLISHED_EXAMPLE_CREDENTIALS.has(value)) return false;
  return !SYNTHETIC_RUN_RE.test(value) && !hasSequentialRun(value);
}

/** Key material on the header's own line (after the header) or the next line, whose tail is not a typed run. */
function pemKeyMaterialFollows(lines, i, header) {
  const after = lines[i].slice(lines[i].indexOf(header) + header.length);
  const window = `${after}\n${lines[i + 1] || ''}`;
  return (window.match(KEY_MATERIAL_RE) || []).some((run) => !SYNTHETIC_RUN_RE.test(run.slice(-32)));
}

// Does this env file carry at least one `KEY=value` / `KEY: value` line (optionally
// `export KEY=value`)? Comments and blank lines are not assignments. A file we
// cannot read answers yes — an unreadable `.env` is not evidence of safety, the
// module fails toward detection.
// `KEY: value` (YAML-style, read by docker/compose env files and several
// dotenv loaders) is an assignment too; a bare `KEY:` with nothing after it is not.
const ENV_ASSIGNMENT_RE = /^\s*(?:export\s+)?[A-Za-z_][\w.-]*\s*(?:=|:\s*[^\s#])/;
function envFileHasAssignment(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf-8');
  } catch {
    return true;
  }
  return text.split(/\r?\n/).some((l) => ENV_ASSIGNMENT_RE.test(l));
}

/**
 * The pattern table — built fresh per caller so the /g regexes never share a
 * lastIndex. ONE definition (Doctrine #4): the scanner (SecretsModule) and
 * redactSecrets() below read the same list, so whatever the scanner would
 * block is exactly what redaction removes.
 */
function buildSecretPatterns() {
  return [
    { regex: identifierKeyed('api[_-]?key|apikey'), type: 'API Key' },
    // `(?:[_-]?key)?` so the compound name is seen: `SECRET_KEY = "…"`
    // (Django settings.py) and `const secretKey = "…"` were quiet while
    // `SECRET = "…"` fired. No `token` suffix: `secret_token` already
    // matches the Token rule, and a second rule on the same name would
    // count one value twice.
    { regex: identifierKeyed('(?:secret|password|passwd|pwd)(?:[_-]?key)?'), type: 'Password/Secret' },
    { regex: identifierKeyed('token|bearer'), type: 'Token' },
    { regex: /(?:aws|amazon).{0,20}(?:key|secret|token).{0,20}['"][A-Za-z0-9/+=]{20,}/gi, type: 'AWS Credential' },
    // The header ALONE is not a key. A setup runbook writes
    // `-----BEGIN RSA PRIVATE KEY-----\nMIIE...\n-----END...` in a table to
    // tell an operator what to paste, and docs/ops/GO_LIVE_RUNBOOK.md was
    // reported as a committed private key at ERROR severity for exactly
    // that line. The comment above this list says "nobody writes one to
    // illustrate a concept" — a runbook does, and so does every customer's.
    //
    // The header has to keep matching on its own, because a real .pem has
    // it alone on line one and this scanner reads a line at a time — so
    // "require key material" cannot be the test. What separates a key from
    // a mention is ELISION: `MIIE...` cannot authenticate, and neither a
    // .pem on disk nor a key inlined in source ever carries an ellipsis.
    // `illustrationIfElided` applies that to the LINE, since the ellipsis
    // sits beside the header rather than inside the match.
    { regex: /-----BEGIN (?:(?:RSA|EC|DSA|OPENSSH|ENCRYPTED|PGP) )?PRIVATE KEY(?: BLOCK)?-----/g, type: 'Private Key', illustrationIfElided: true },
    { regex: /ghp_[A-Za-z0-9_]{36,}/g, type: 'GitHub PAT' },
    { regex: /gho_[A-Za-z0-9_]{36,}/g, type: 'GitHub OAuth Token' },
    { regex: /gh[usr]_[A-Za-z0-9_]{36,}/g, type: 'GitHub User/Server/Refresh Token' },
    { regex: /github_pat_[A-Za-z0-9_]{22,}/g, type: 'GitHub Fine-Grained Token' },
    { regex: /sk-[A-Za-z0-9]{32,}/g, type: 'OpenAI/Stripe Key' },
    { regex: /sk-(?:proj|ant-api\d+|svcacct)-[A-Za-z0-9_-]{24,}/g, type: 'API Secret Key' },
    { regex: /sk_live_[A-Za-z0-9]{24,}/g, type: 'Stripe Live Key' },
    { regex: /rk_live_[A-Za-z0-9]{24,}/g, type: 'Stripe Restricted Live Key' },
    { regex: /whsec_[A-Za-z0-9]{32,}/g, type: 'Stripe Webhook Secret' },
    { regex: /xox[bprs]-[A-Za-z0-9-]{10,}/g, type: 'Slack Token' },
    { regex: /npm_[A-Za-z0-9]{36}/g, type: 'npm Access Token' },
    { regex: /SG\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}/g, type: 'SendGrid API Key' },
    { regex: /pypi-AgEIcHlwaS5vcmc[A-Za-z0-9_-]{50,}/g, type: 'PyPI Upload Token' },
    // A backtick closes a template literal or a Markdown code span the same
    // way a quote closes a string; without it `mongodb://localhost` in a
    // sentence of docs/HISTORY.md read as `localhost\`` — a host that no
    // loopback test could recognise (2026-09-13).
    { regex: /(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|rediss?|amqps?):\/\/[^'"`\s]{10,}/gi, type: 'Database URL' },
    { regex: /AKIA[A-Z0-9]{16}/g, type: 'AWS Access Key ID' },
    { regex: /(?:sendgrid|mailgun|twilio).{0,20}['"][A-Za-z0-9.]{20,}/gi, type: 'Service API Key' },
  ];
}

/**
 * Replace every credential-shaped match of the pattern table with
 * `[REDACTED <type>]`. For text the repository did not write — the flywheel's
 * Hacker News trainer stores scraped stories and comments, and on 2026-10-24
 * a report carried an sk-… string from a story, so Gluecron's push scan
 * refused the rolling branch and the nightly went red. Over-redaction of an
 * identifier-keyed assignment (`api_key = "x"`) is accepted: nothing in
 * scraped prose is load-bearing. Non-strings pass through unchanged.
 */
function redactSecrets(text) {
  if (typeof text !== 'string' || text.length === 0) return text;
  let out = text;
  for (const p of buildSecretPatterns()) {
    const flags = p.regex.flags.includes('g') ? p.regex.flags : `${p.regex.flags}g`;
    out = out.replace(new RegExp(p.regex.source, flags), `[REDACTED ${p.type}]`);
  }
  return out;
}

/**
 * What a finding may say about a matched credential: never the value. The
 * stored finding used to carry `evidence: null` (no pattern name, so the repo
 * owner could not triage) and `details[].preview` held the raw source line,
 * secret included. A reader now gets the pattern name, the first four
 * characters and the length, and a preview with the match replaced. Built on
 * `redactSecrets` (the one redactor over the one pattern table) so a second
 * credential on the same line is removed too.
 */
function safePreview(line, matchText, type) {
  let out = String(line);
  if (matchText && out.includes(matchText)) out = out.split(matchText).join(`[REDACTED ${type}]`);
  // No captured match (an env fallback): blank every quoted literal.
  else out = out.replace(/(["'`])(?:(?!\1).){4,}\1/g, '$1[REDACTED]$1');
  out = redactSecrets(out).trim();
  return out.length > 80 ? `${out.substring(0, 80).trim()}...` : out;
}

// Files this module reads, in the working tree and in history (one list).
const SOURCE_EXTENSIONS = ['.js', '.ts', '.jsx', '.tsx', '.py', '.rb', '.go', '.rs',
    '.java', '.env', '.yml', '.yaml', '.json', '.toml', '.cfg', '.ini', '.conf',
    '.sh', '.bash', '.zsh', '.ps1', '.bat', '.cmd',
    // Documentation. A live key pasted into a README or a SETUP guide is one
    // of the most common ways credentials actually get committed, and until
    // 2026-09-01 this module could not see any of them: a real
    // `sk_live_…` planted in README.md produced ZERO findings.
    //
    // Found while cross-checking against another engine. It had reported a
    // docs guide as a hardcoded-credential CRITICAL, and I set out to show
    // ours stayed quiet on the same file. It did — because it never opened
    // it. Silence from not looking is not precision, and the two are
    // indistinguishable from the outside unless you plant a positive
    // control, which is what turned a favourable comparison into a defect.
    //
    // The false positives docs invite (`your-api-key-here`, `sk_live_xxxx`,
    // `<paste-key>`) are already handled by the stand-in allow-list this
    // module shares between both of its scan paths.
    '.md', '.mdx', '.txt', '.rst', '.adoc',
    ...KEY_FILE_EXTENSIONS];

class SecretsModule extends BaseModule {
  constructor() {
    super('secrets', 'Secret & Credential Detection');
    this.patterns = buildSecretPatterns();
  }

  /**
   * True when the quoted value in a `key: 'value'` match reads as English
   * prose rather than a credential.
   *
   * Why this exists: the pattern rules key off the IDENTIFIER (`secret`,
   * `token`, `api_key`), so any object that maps env-var names to
   * human-readable descriptions trips them — a documentation map, not a
   * leak. Found by GateTest's own self-scan on
   * scripts/marketplace-preflight.js (`CRON_SECRET: 'the scan queue is
   * never drained ...'`).
   *
   * The test is deliberately conservative — a value only counts as prose
   * when it has 4+ whitespace-separated words AND contains no contiguous
   * 12-char run mixing letters with digits/`+/=` (the signature of a real
   * key). A multi-word passphrase like `'correct horse battery staple'`
   * is the one shape this could mask, so the token test stays strict and
   * anything with key-like entropy is still reported.
   *
   * @param {string} match - full regex match, e.g. `SECRET: 'some words'`
   * @returns {boolean}
   */
  /**
   * True when the quoted value REFERENCES a secret instead of containing one:
   * a shell expansion, a command substitution, or an interpolation.
   *
   * Why this exists: this exact false positive blocked GateTest's OWN CI for
   * days. `scripts/deploy/tick.sh:34` reads the secret out of a file —
   *
   *   SECRET="$(sed -n 's/^CRON_SECRET=//p' "$ENV_FILE" | head -n1)"
   *
   * — and the `secret\s*[:=]\s*['"]...` rule matched `SECRET="` followed by
   * eight-plus characters. That line is the OPPOSITE of a hardcoded secret:
   * it is the safe pattern we tell customers to use. GATE: BLOCKED on it,
   * which is both a false positive and a Forbidden #25 violation (we must
   * never block our own operators).
   *
   * Deliberately narrow — the value must START with the expansion, so a real
   * credential that merely contains a `$` later is still reported. A secrets
   * module must fail toward detection, never toward silence.
   *
   * @param {string} match - full regex match, e.g. `SECRET="$(cmd)"`
   * @returns {boolean}
   */
  _looksLikeReference(match) {
    // Anchor on the FIRST quote — the one that opens the assignment's value.
    // (_looksLikeProse anchors on the last quote, which is right for its own
    // test but wrong here: on `SECRET="$(sed -n 1p "$ENV_FILE")` the last
    // quote yields `")` and the expansion is missed entirely.)
    // `match` is the secrets regex hit, which always begins at the identifier,
    // so the first quote in it is always the value's opening quote.
    const q = match.match(/['"]([\s\S]*)$/);
    if (!q) return false;
    const value = q[1].trim();
    return (
      value.startsWith('$(')    // POSIX command substitution
      || value.startsWith('${')  // shell / template-literal expansion
      || value.startsWith('`')   // backtick command substitution
      || /^\$[A-Za-z_]/.test(value)      // bare $VAR
      || /^%[A-Za-z_][A-Za-z0-9_]*%/.test(value)  // Windows %VAR%
      || /^process\.env\b/.test(value)   // Node
      || /^os\.environ\b/.test(value)    // Python
      || /^ENV\[/.test(value)            // Ruby
    );
  }

  /**
   * See JSX_FILE_RE. `col` is the raw-line index of the match (`line.indexOf`
   * for a scanLine-neutralised match, since JSX text is never touched by the
   * comparison-literal or env-read rewrites).
   *
   * @param {string} line - the raw source line
   * @param {number} col - column of the match on `line`, or -1 when unknown
   * @param {string} ext - lowercased file extension, e.g. `.tsx`
   * @returns {boolean}
   */
  _isJsxDisplayText(line, col, ext) {
    if (col < 0 || !JSX_FILE_RE.test(ext)) return false;
    return />[^{]*$/.test(line.slice(0, col));
  }

  /**
   * True when a Database-URL match carries no credential worth reporting.
   * See the DB_URL_PARTS_RE comment for the measured shapes and the lines
   * that stay reported.
   *
   * @param {string} url - the matched URL, e.g. `postgres://u:p@h:5432/db`
   * @param {boolean} [isJsxText] - is this match sitting in JSX display text?
   * @param {string} [line] - the source line, for the regex-syntax password-slot rule
   * @returns {boolean}
   */
  _databaseUrlIsPlaceholder(url, isJsxText = false, line = '') {
    // Redis ships with no auth by default, so `redis://host:port` carrying
    // no userinfo AT ALL (AlecRae docker-compose.yml:170/250 —
    // `REDIS_URL: redis://redis:6379`) just names the service to talk to,
    // whatever the host is called. Mongo/Postgres/MySQL keep the stricter
    // rule below — those normally DO require auth, so a credential-less URL
    // to a NAMED host stays reported there (NodeGoat's `mongodb://mongo
    // :27017/nodegoat` recall floor). A real `redis://default:<password>@host`
    // still carries the `@` this test checks for and falls through to it.
    // The same holds for `rediss://` (TLS) and the broker schemes `amqp(s)://`.
    if (/^(?:rediss?|amqps?):\/\//i.test(url) && !url.includes('@') && !queryCarriesPassword(url)) return true;
    // A host on the reserved `.invalid` TLD, or an HTML-escaped
    // `&lt;password&gt;` - one definition, src/core/secret-value-shape.js.
    if (connectionStringIsInert(url, line)) return true;
    // `scheme://role@/db?host=/run/...` is the socket form: a role with no
    // password and no host. Nothing in it can authenticate over the network.
    if (/^[a-z][a-z0-9+.-]*:\/\/[^:@/?#\s]*@\//i.test(url) && !queryCarriesPassword(url)) return true;
    // Compose dev default: user and password share one `${X:-default}` default
    // (our docker-compose.yml) and the host is a single-label service name, so
    // the value is the role name on a network that never leaves the compose file.
    if (COMPOSE_SAME_DEFAULT_RE.test(url)) return true;
    // A real `?password=` parameter is a credential whatever the userinfo or
    // host says (loopback included).
    if (queryCarriesPassword(url)) return false;
    const parts = resolveExpansions(url).match(DB_URL_PARTS_RE);
    if (!parts) return false;
    const [, user = '', password = '', host = ''] = parts;
    const loopback = LOOPBACK_HOST_RE.test(host);
    // No userinfo at all (`mongodb://mongodb:27017/x`): nothing in it can authenticate.
    if (/^[a-z][a-z0-9+.-]*:\/\/[^@:/?#\s]+(?::\d+)?(?:[/?#]|$)/i.test(url)) return true;
    if (!password) {
      // `user@host` with no password is still no credential.
      return loopback || PLACEHOLDER_HOST_RE.test(host);
    }
    // JSX escapes a literal `<` as `&lt;` in display text, so the
    // `<password>` fill-this-in convention PLACEHOLDER_VALUE_RE already
    // recognises is written `&lt;password&gt;` inside a <code> element
    // (#682). Decoding only in JSX display text keeps a real credential that
    // happened to contain the literal substring "&lt;" elsewhere from being
    // waved through by this rule.
    const decodedPassword = isJsxText ? password.replace(/&lt;/gi, '<').replace(/&gt;/gi, '>') : password;
    if (isPlaceholderValue(decodedPassword)) return true;
    // `postgres:postgres@127.0.0.1` — the image default on the dev machine.
    return loopback && user.toLowerCase() === password.toLowerCase();
  }

  /**
   * A connection string written as adjacent string literals joined by `+`
   * (never through a variable: those pieces are unknown). The pattern stops at
   * the first quote, so the match holds only the head; this joins the literal
   * pieces and judges the whole URL by the same stand-in rules.
   *
   * @param {string} line - the raw source line
   * @param {RegExpExecArray} m - the Database URL match
   * @returns {boolean}
   */
  _spelledUrlIsPlaceholder(line, m) {
    const joined = line.slice(m.index).replace(/(["'`])\s*\+\s*\1/g, '');
    const url = joined.split(/['"`\s]/)[0];
    if (url.length <= m[0].length || !url.includes('@')) return false;
    return this._databaseUrlIsPlaceholder(url, false, line);
  }

  /**
   * True when the quoted value NAMES the thing it is assigned to instead of
   * holding a credential.
   *
   * Two shapes, both from corpus6 (2026-09-05):
   *
   *   nestjs/nest  integration/injector/src/dynamic/dynamic.module.ts:3
   *       export const DYNAMIC_TOKEN = 'DYNAMIC_TOKEN';
   *   prisma       packages/3-extensions/supabase/src/runtime/supabase.ts:183
   *       const jwtSecret = 'jwtSecret' in options ? options.jwtSecret : undefined;
   *
   * The first is a DI injection token whose string value is its own
   * identifier; the second probes for a property. The own-name test requires
   * the value to LOOK like an identifier (an uppercase letter, `_` or `-`):
   * `password: 'password'` is equal to its name too, but it is a weak default
   * credential, not a symbol, and it stays reported.
   *
   * A third shape (AlecRae UpdateAvailableBanner.tsx:61) only ABBREVIATES its
   * own identifier rather than repeating it whole:
   *
   *   const SERVICE_WORKER_UPDATE_TOKEN = "service-worker";
   *
   * — a postMessage/event-channel tag naming the topic it belongs to, not a
   * credential. `norm(value)` ("serviceworker") is a PREFIX of
   * `norm(identifier)` ("serviceworkerupdatetoken") rather than equal to it.
   * Bounded to prefixes of 6+ characters so a short accidental overlap can't
   * wave through a real value — a real secret assigned to the same constant
   * fails this the same way `Q7v2hjwtSecret` fails the exact-equality case
   * below (see tests/secrets-corpus6-precision.test.js): its normalized form
   * is never a leading run of the identifier's.
   *
   * @param {string} scanLine - the neutralised line the pattern ran on
   * @param {RegExpExecArray} m - the identifier-keyed match
   * @returns {boolean}
   */
  _isSelfReferentialValue(scanLine, m) {
    const q = m[0].match(/^([^'"]*?)\s*[:=]\s*['"]([^'"]*)$/);
    if (!q) return false;
    const after = scanLine.slice(m.index + m[0].length);
    if (/^['"]\s+in\s/.test(after)) return true;
    const value = q[2];
    if (!/[A-Z_-]/.test(value)) return false;
    const before = (scanLine.slice(0, m.index).match(/[\w$]*$/) || [''])[0];
    const norm = (s) => s.replace(/[^a-z0-9]/gi, '').toLowerCase();
    const normValue = norm(value);
    const normIdent = norm(before + q[1]);
    if (normValue === normIdent) return true;
    return normValue.length >= 6 && normIdent.startsWith(normValue);
  }

  /**
   * True when an identifier-keyed match's value NAMES something — a filename
   * or a credential-word slug — rather than holding a credential. See
   * FILENAME_VALUE_RE / LABEL_VALUE_RE for the measured shapes and the
   * entropy guard that bounds them.
   *
   * @param {string} match - the full regex match, identifier through value
   * @returns {boolean}
   */
  _isLabelValue(match, scanLine, m) {
    const q = match.match(/['"]([^'"]*)$/);
    if (!q) return false;
    // The full assigned name: what precedes the keyword on the line, then the
    // keyword. Called with the match alone, only the keyword is known.
    const before = scanLine ? (scanLine.slice(0, m.index).match(/[\w$]*$/) || [''])[0] : '';
    const named = match.match(/^[\w$]*/)[0];
    return assignmentNamesSomething(before + named, q[1], { readNames: this._readNames });
  }

  /**
   * True when the quote that opens an identifier-keyed match's value actually
   * CLOSES a string literal begun earlier on the line, so the "assignment" is
   * the tail of a string: `cookie.indexOf('csrf_token=') > -1 ? "a" : "b"`
   * matched `token=') > -1 ? ` as a value. A small quote-state walk (both
   * quote kinds and backtick, backslash escapes) rather than a count, so the
   * apostrophe in `"it's"` does not flip the answer.
   *
   * @param {string} scanLine
   * @param {RegExpExecArray} m
   * @returns {boolean}
   */
  _valueQuoteClosesString(scanLine, m) {
    const q = m[0].match(/(['"])[^'"]*$/);
    if (!q) return false;
    const openIdx = m.index + m[0].length - q[0].length;
    let delim = null;
    for (let i = 0; i < openIdx; i++) {
      const ch = scanLine[i];
      if (delim) {
        if (ch === '\\') i++;
        else if (ch === delim) delim = null;
      } else if (ch === '"' || ch === "'" || ch === '`') {
        delim = ch;
      }
    }
    return delim === q[1];
  }

  /**
   * True when the quote that opens an identifier-keyed match's value sits
   * inside a longer sentence-length string of the other quote kind
   * (src/core/secret-value-shape.js `quoteInsideProseString`).
   *
   * @param {string} scanLine
   * @param {RegExpExecArray} m
   * @returns {boolean}
   */
  _valueInsideProseString(scanLine, m) {
    const q = m[0].match(/['"][^'"]*$/);
    return Boolean(q) && quoteInsideProseString(scanLine, m.index + m[0].length - q[0].length);
  }

  /**
   * True when an identifier-keyed match's value is a well-known OAuth
   * grant-type / token-type / response-type enum constant on a line that
   * names one of those fields. See OAUTH_ENUM_VALUES for the defect (#682).
   *
   * Checked against the LINE, not just the match, because the base regex
   * keys off whichever property on the object literal happens to end in
   * `token`/`bearer`/`secret`/`password` (`refresh_token: "…"` — the base
   * regex cannot see that `grant_type` sits earlier in the same statement),
   * so the OAuth-field test has to look at the statement, not the match.
   *
   * @param {string} scanLine - the neutralised line the pattern ran on
   * @param {RegExpExecArray} m - the identifier-keyed match
   * @returns {boolean}
   */
  _isOAuthEnumValue(scanLine, m) {
    const q = m[0].match(/['"]([^'"]*)$/);
    if (!q) return false;
    if (!OAUTH_ENUM_VALUES.has(q[1].toLowerCase())) return false;
    return OAUTH_FIELD_RE.test(scanLine);
  }

  /**
   * Is line `i` documentation — inside a block comment, or (Python) inside a
   * multi-line string, which is a docstring in every case that matters?
   *
   *   sindresorhus/got  source/core/options.ts:260
   *       secret: 'passphrase'
   *
   * sits in a fenced example inside a `/** … *\/` TSDoc block whose inner
   * lines carry no `*` prefix, so the line-start comment test above could
   * not see it: blocked at confidence 1.0. The mask (src/core/source-strip.js,
   * one definition of where a comment begins and ends) can.
   *
   * Judged at the line's FIRST non-space character, the way the confidence
   * layer judges a comment (confidence.js isInsideBlockComment): a trailing
   * comment after real code leaves that code real. In JS a multi-line
   * TEMPLATE literal is not skipped — an `.env` body inlined in a backtick
   * string is a committed credential — only Python's triple-quoted strings
   * are, because the docstring is where django keeps its doctests.
   *
   * @param {string[]} lines - raw lines
   * @param {string[]} masked - the same lines masked by _maskedLines
   * @param {number} i
   * @param {boolean} python
   * @returns {boolean}
   */
  _inDocContext(lines, masked, i, python) {
    const raw = lines[i] || '';
    const first = raw.search(/\S/);
    if (first === -1) return false;
    const kind = literalKindAt(lines, masked, i, first);
    return kind === 'comment' || (python && kind === 'string');
  }

  /**
   * Is the match at raw column `col` the SOURCE of a regex literal?
   * `/AKIA[0-9A-Z]{16}/` in a pattern table is a description of a key, not
   * a key; the same text in quotes is a value and stays reported.
   *
   * @param {string[]} lines
   * @param {string[]} masked
   * @param {number} i
   * @param {number} col - column on the raw line; -1 when unknown
   * @returns {boolean}
   */
  _inRegexLiteral(lines, masked, i, col) {
    if (col < 0) return false;
    return literalKindAt(lines, masked, i, col) === 'regex';
  }

  /**
   * Could this vendor-shaped match be a LIVE credential? See the
   * PUBLISHED_EXAMPLE_CREDENTIALS comment for the three things it cannot be.
   * Only consulted where the value sits in an illustration context (a test
   * tree, prose); identifier-keyed types never reach it.
   *
   * @param {{type: string}} pattern
   * @param {string} value - the full regex match
   * @param {string[]} lines - the raw file
   * @param {number} i - index of the current line
   * @returns {boolean}
   */
  _couldBeLive(pattern, value, lines, i) {
    if (!VENDOR_SHAPED_TYPES.has(pattern.type)) return false;
    if (pattern.type === 'Private Key') return pemKeyMaterialFollows(lines, i, value);
    return isRealLookingValue(value);
  }

  /**
   * Is this match a provider-shaped LIVE credential — the one question behind
   * "a live credential always blocks" (rule-standing.js `standingDecision`)?
   * Vendor-shaped, could be live (not a published example, not visibly
   * synthetic, a PEM with key material behind it), and in the provider's live
   * format with its checksum where it has one (src/core/live-credential-format.js).
   * The caller adds the file condition (not a test tree). Never a placeholder
   * or a test key: `sk_test_` is not a live format.
   */
  _isLiveCredential(pattern, value, lines, i) {
    if (!this._couldBeLive(pattern, value, lines, i)) return false;
    if (pattern.type === 'Private Key') return true;
    return liveCredentialKind(value, { lines, i }) !== null;
  }

  /**
   * True when the matched value is a key its vendor designed to be public.
   * See PUBLISHABLE_KEY_RE / ALGOLIA_KEY_RE for the contract.
   *
   * @param {string[]} lines - the whole file, for the lookback window
   * @param {number} i - index of the current line
   * @param {string} match - the full regex match
   * @returns {boolean}
   */
  _isPublicByDesign(lines, i, match, masked = null, col = 0) {
    const q = match.match(/['"]([^'"]*)$/);
    if (!q) return false;
    const value = q[1];
    if (PUBLISHABLE_KEY_RE.test(value)) return true;
    if (!ALGOLIA_KEY_RE.test(value) || !/^api[_-]?key\s*[:=]/i.test(match)) return false;
    // A nearby comment can VETO the exemption ("admin key"), never grant it:
    // "unlike algolia we use our own billing" hid a real key (2026-11-13).
    const window = lines.slice(Math.max(0, i - SEARCH_CONFIG_WINDOW), i + 1).join('\n');
    if (/\b(?:admin|write|secret)\b/i.test(window)) return false;
    // So can the key's OWN name: `adminApiKey`, `searchWriteApiKey`.
    const name = this._keyNameTokens(lines[i], col);
    if (name.some((t) => PRIVILEGED_KEY_TOKENS.has(t))) return false;
    return this._nameSaysAlgoliaSearch(name) || this._inAlgoliaConfig(lines, masked, i, col);
  }

  /** Lower-case tokens of the identifier that precedes the `apiKey` keyword (camel, snake and kebab). */
  _keyNameTokens(line, col) {
    const prefix = ((line || '').slice(0, col).match(/[\w$-]*$/) || [''])[0];
    return prefix.split(/[^A-Za-z0-9]+|(?<=[a-z0-9])(?=[A-Z])/).filter(Boolean).map((t) => t.toLowerCase());
  }

  /**
   * The key's own name says it is ALGOLIA's public search key: `docsearch`,
   * or `algolia` together with `search` (`ALGOLIA_SEARCH_API_KEY`). A bare
   * `search` token is not enough: Bing, Azure and Elastic search keys are
   * 32 hex too, and they are secrets.
   */
  _nameSaysAlgoliaSearch(tokens) {
    return tokens.includes('docsearch') || (tokens.includes('algolia') && tokens.includes('search'));
  }

  /**
   * Is the key INSIDE a config object that `algolia:` / `docsearch:` opens and
   * that is still open at the key? A `{ ... }` object is read from the masked
   * text (no string or comment braces), the opener's name from the raw line;
   * with no enclosing brace at all the file is read as indentation-scoped
   * YAML (Hugo / Jekyll `algolia:` blocks).
   */
  _inAlgoliaConfig(lines, masked, i, col) {
    const src = masked || lines.map((l) => (/^\s*(?:#|\/\/)/.test(l) ? '' : l));
    let depth = 0;
    for (let j = i; j >= Math.max(0, i - SEARCH_CONFIG_WINDOW * 2); j--) {
      const text = j === i ? (src[j] || '').slice(0, col) : (src[j] || '');
      for (let k = text.length - 1; k >= 0; k--) {
        if (text[k] === '}') depth++;
        else if (text[k] === '{' && depth-- === 0) {
          return /\b(?:algolia|docsearch)['"]?\s*[:=]$/i.test((lines[j] || '').slice(0, k).trimEnd());
        }
      }
    }
    return this._inYamlAlgoliaBlock(lines, i);
  }

  /** TOML (Hugo): the nearest `[table]` header above is `[algolia]` / `[docsearch]` (or `[params.algolia]`). */
  _inTomlAlgoliaTable(lines, i) {
    for (let j = i - 1; j >= Math.max(0, i - SEARCH_CONFIG_WINDOW * 4); j--) {
      const h = /^\s*\[{1,2}\s*([\w.-]+)\s*\]{1,2}\s*(?:#.*)?$/.exec(lines[j] || '');
      if (h) return /(?:^|\.)(?:algolia|docsearch)$/i.test(h[1]);
    }
    return false;
  }

  /** The nearest less-indented, non-comment line above is a bare `algolia:` / `docsearch:` key. */
  _inYamlAlgoliaBlock(lines, i) {
    const indent = (l) => l.length - l.trimStart().length;
    // YAML forbids tabs for indentation: a tab-indented line is not a block member.
    if (/^\s*\t/.test(lines[i] || '')) return false;
    const mine = indent(lines[i] || '');
    if (mine === 0) return this._inTomlAlgoliaTable(lines, i);
    for (let j = i - 1; j >= Math.max(0, i - SEARCH_CONFIG_WINDOW * 4); j--) {
      const l = lines[j] || '';
      if (!l.trim() || /^\s*#/.test(l) || indent(l) >= mine) continue;
      return /^\s*(?:algolia|docsearch)\s*:\s*(?:#.*)?$/i.test(l);
    }
    return false;
  }

  /**
   * Classify a `.pem` / `.key` style file by its header.
   *
   * @param {string} file - absolute path
   * @returns {'private'|'public'|'unknown'}
   */
  _classifyKeyFile(file) {
    let head = '';
    try {
      const fd = fs.openSync(file, 'r');
      try {
        const buf = Buffer.alloc(KEY_FILE_HEAD_BYTES);
        const n = fs.readSync(fd, buf, 0, KEY_FILE_HEAD_BYTES, 0);
        head = buf.toString('utf-8', 0, n);
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      return 'unknown';
    }
    if (PRIVATE_KEY_HEADER_RE.test(head)) return 'private';
    if (PUBLIC_PEM_HEADER_RE.test(head)) return 'public';
    return 'unknown';
  }

  /**
   * A key file the working tree ignores is a developer's local material, not
   * a committed one. Outside a git checkout nothing is ignored — the module
   * fails toward detection.
   *
   * @param {string} projectRoot
   * @param {string} relUnix
   * @returns {boolean}
   */
  _isGitIgnored(projectRoot, relUnix) {
    const { exitCode } = this._execFile('git', ['check-ignore', '-q', '--', relUnix], {
      cwd: projectRoot,
      timeout: 5000,
    });
    return exitCode === 0;
  }

  /**
   * Blank out string literals that are OPERANDS of a comparison, leaving the
   * rest of the line intact.
   *
   * `if (password === 'REJECTED_VALUE')` compares against a sentinel and is
   * not a secret. The module used to express that by skipping any line
   * containing `===`, which also silenced every real credential sharing a
   * line with a comparison — a hardcoded `sk_live_` key in a ternary was
   * invisible despite the module having an explicit pattern for it.
   *
   * Removing just the operand keeps the sentinel quiet AND keeps the
   * assignment's own literal visible, so one rule no longer trades away the
   * other. Handles both operand orders and loose (`==`) comparisons.
   *
   * @param {string} line
   * @returns {string} the line with comparison operands neutralised
   */
  _stripComparisonLiterals(line) {
    return line
      .replace(/(?:[!=]==?)\s*(['"])(?:(?!\1).)*\1/g, '== 0')
      .replace(/(['"])(?:(?!\1).)*\1\s*(?:[!=]==?)/g, '0 ==');
  }

  /**
   * Detect a hardcoded credential used as the FALLBACK on an env-var read:
   *
   *     const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD ?? 'layova-admin';
   *     SECRET = os.environ.get('AUTH_SECRET', 'dev-secret-change-me')
   *
   * This is not a hypothetical. It is the credential that authenticates
   * every request in any environment where the var is unset, it is committed
   * in plain text, and it survives to production far more often than a
   * directly-assigned secret because the code "looks like" it uses env vars.
   *
   * Narrow on purpose, so the blanket-skip this replaces keeps protecting
   * against its original false positive:
   *   - the NAME must read as SECRET-BEARING (a `process.env.PORT ?? '3000'`
   *     fallback is configuration, not a secret) — OR the value itself
   *     carries a URL credential, whatever the name is;
   *   - a bare read with no literal fallback returns null;
   *   - the value must be non-trivial: not a bare hostname, not a plain
   *     product/display-name word (`WEBAUTHN_RP_NAME || "gluecron"`, #682) —
   *   - the literal runs through the same placeholder / prose / reference
   *     suppressions as every other value, so `?? 'changeme'` stays quiet.
   *
   * @param {string} line - the source line, known to contain `process.env`
   * @returns {string|null} the offending literal, or null
   */
  _envFallbackSecret(line) {
    // The name may sit on either side: the assigned identifier, or the env
    // key itself. Either reading as secret-bearing is enough.
    const assigned = line.match(/(?:const|let|var|final|static)?\s*([A-Za-z_$][\w$]*)\s*[:=]\s*(?![=])/);
    const envKey = line.match(/process\.env(?:\.([A-Za-z_$][\w$]*)|\[\s*['"]([^'"]+)['"]\s*\])/);
    const names = [assigned && assigned[1], envKey && (envKey[1] || envKey[2])].filter(Boolean);

    // `||` / `??` fallback, or a template-literal default. Require 6+ chars:
    // shorter values are flags and sentinels, not credentials.
    const fb = line.match(/(?:\|\||\?\?)\s*(['"])([^'"]{6,})\1/);
    if (!fb) return null;
    const value = fb[2];

    const nameLooksSecretBearing = names.some((n) => isSecretBearingName(n));
    const valueCarriesUrlCredential = URL_WITH_CREDENTIAL_RE.test(value);
    if (!nameLooksSecretBearing && !valueCarriesUrlCredential) return null;
    if (isTrivialFallbackValue(value)) return null;

    // Reuse the module's own suppressions. They take the full regex-match
    // shape (identifier through value), so hand them a synthetic one rather
    // than duplicating the placeholder list — one definition, one behaviour.
    const synthetic = `${names[0]}="${value}`;
    if (PLACEHOLDER_VALUE_RE.test(value)) return null;
    if (this._looksLikeProse(synthetic)) return null;
    if (this._looksLikeReference(synthetic)) return null;

    return value;
  }

  /** The assigned name and the whole quoted value of a name-keyed match, through the closing quote; null when the literal is not the whole right-hand side. */
  _wholeQuotedSlotValue(scanLine, m, lines, i) {
    const quote = (m[0].match(/(['"])[^'"]*$/) || [])[1];
    if (!quote) return null;
    const rest = scanLine.slice(m.index + m[0].length);
    const end = rest.indexOf(quote);
    // No closing quote on the line, or the literal is not the whole right-hand side (`'a' + 'b'`,
    // `.concat(`, `% x`, `.format(`, `'a' 'b'`, a `\` continuation, `|| 'b'`, an operand on a later line):
    // the first literal is then not the whole value.
    if (end < 0 || !literalIsWholeValue(rest.slice(end + 1), lines || [], i)) return null;
    const value = m[0].slice(m[0].lastIndexOf(quote) + 1) + rest.slice(0, end);
    const before = (scanLine.slice(0, m.index).match(/[\w$]*$/) || [''])[0];
    return { identifier: before + m[0].match(/^[\w$]*/)[0], value };
  }

  _tokenSlotHoldsProse(scanLine, m, lines, i) {
    const slot = this._wholeQuotedSlotValue(scanLine, m, lines, i);
    return slot !== null && this._isProseTokenValue(slot.identifier, slot.value);
  }

  /**
   * `create_api_key: "create an API key"` (Sazvy, apps/api verified-email.ts): a UI-copy map whose
   * KEY names an API key and whose value is an English sentence. The evidence is the value's own
   * shape, never the slot's name: the whole quoted value is a sentence of ordinary message words
   * (src/core/message-vocabulary.js: every token positively known, function words in a quarter), so
   * any digit, symbol, unlisted word or interior capital keeps it a candidate key. A slot that
   * names a passphrase (password, secret, seed...) never takes it.
   */
  _apiKeySlotHoldsProse(scanLine, m, lines, i) {
    const slot = this._wholeQuotedSlotValue(scanLine, m, lines, i);
    if (slot === null) return false;
    const words = String(slot.identifier).replace(/([a-z0-9])([A-Z])/g, '$1 $2').split(/[^A-Za-z0-9]+/).filter(Boolean).map((w) => w.toLowerCase());
    if (words.some((w) => PASSPHRASE_SLOT_WORDS.has(w))) return false;
    if (!this._isCopySlot(words, lines, i, scanLine.slice(0, m.index))) return false;
    return isMessageText(slot.value, this._readNames);
  }

  /**
   * Is the slot shaped like UI copy: its key leads with an action verb or ends with a copy
   * suffix, or the object holding it is named like a copy map? A bare `apiKey` / `api_key` /
   * `x_api_key` slot never is, whatever its value (`apiKey = "let me in"` is a passphrase).
   */
  _isCopySlot(words, lines, i, sameLinePrefix) {
    if (words.length > 1 && (COPY_SLOT_LEAD_WORDS.has(words[0]) || COPY_SLOT_TRAIL_WORDS.has(words[words.length - 1]))) return true;
    // `const API_KEY_COPY = { apiKey: "..." }`: the map opens earlier on this very line.
    const inline = MAP_OPEN_RE.exec(String(sameLinePrefix).replace(/\{[^{}]*$/, '{'));
    if (inline !== null && isCopyMapName(inline[1]) && /\{[^{}]*$/.test(sameLinePrefix)) return true;
    let depth = 0;
    for (let k = i - 1; k >= 0 && k >= i - 200; k--) {
      const line = lines[k];
      for (let c = line.length - 1; c >= 0; c--) {
        if (line[c] === '}') depth += 1;
        else if (line[c] === '{') depth -= 1;
      }
      if (depth < 0) {
        const open = MAP_OPEN_RE.exec(line);
        return open !== null && isCopyMapName(open[1]);
      }
    }
    return false;
  }

  /**
   * `InvalidProviderToken: "APNS_KEY_ID / APNS_TEAM_ID do not match the .p8 key, or the key was revoked"`
   * (Sazvy, alecrae.com PR 9980): an error-message map whose KEY ends in `Token` and whose value is
   * a sentence for a person. The test is inverted: the value is prose only when EVERY token of it
   * is positively known to be an ordinary message word (src/core/message-vocabulary.js), so any
   * digit, symbol, underscore, dot, non-ASCII letter, unlisted word or interior capital makes it a
   * candidate credential, reported as before. All of these are also needed:
   *   - the slot names a message (leads with Invalid/Expired/Missing/Bad/Unknown..., or holds
   *     error/message/description/label/title/hint/reason...) and holds no passphrase word
   *     (password, secret(s), cred(s), pw, passcode, phrase, seed, mnemonic, recovery, wallet);
   *   - at least three words, with function words (the, is, to, your, please...) in a quarter.
   * Stated limits: a secret that is itself a sentence of the vocabulary's own words, under a
   * message-named slot, is judged prose; messages in other languages, with product names or with
   * unusual words keep being reported (a false alarm is the accepted cost). Closed exceptions: a
   * lone symbol, an interpolation slot (`{name}`, `%s`), a file extension from a short
   * list (`.p8`), and an ALL_CAPS name the same file reads from the environment.
   * @param {string} identifier the assigned name, e.g. `InvalidProviderToken`
   * @param {string} value the full quoted value
   * @returns {boolean}
   */
  _isProseTokenValue(identifier, value) {
    const slot = String(identifier).replace(/([a-z0-9])([A-Z])/g, '$1 $2').split(/[^A-Za-z0-9]+/).filter(Boolean).map((w) => w.toLowerCase());
    if (slot.some((w) => PASSPHRASE_SLOT_WORDS.has(w))) return false;
    if (!(MESSAGE_LEAD_WORDS.has(slot[0]) || slot.some((w) => MESSAGE_ANY_WORDS.has(w)))) return false;
    return isMessageText(value, this._readNames);
  }

  _looksLikeProse(match, scanLine, m, lines, lineIdx) {
    const q = match.match(/['"]([^'"]*)$/);
    if (!q) return false;
    const value = q[1];
    const words = value.trim().split(/\s+/).filter(Boolean);
    if (words.length < 4) return false;
    // Any contiguous 12+ char run that mixes letters with digits or base64
    // padding is key-shaped — never treat that as prose. Checked per-run so
    // a sentence that merely happens to contain a digit elsewhere is safe.
    const runs = value.match(/[A-Za-z0-9+/=_-]{12,}/g) || [];
    if (runs.some((r) => /[A-Za-z]/.test(r) && /[0-9+/=]/.test(r))) return false;
    // Every word must be plain language: letters, digits, and ordinary
    // sentence punctuation. Underscores, braces, brackets and backslashes
    // signal code, so a value containing them is not treated as prose.
    if (!words.every((w) => /^[A-Za-z0-9''""«»,.;:!?()\-—–/&%]+$/.test(w))) return false;
    // Prose is exempt only where words are expected: a description field, or
    // a sentence about a credential. `password: "correct horse battery
    // staple"` is a passphrase, i.e. a credential (shared rule, one home).
    // Called with the match alone (no line context) it only answers whether the
    // value is prose-shaped; the slot gate applies where the line is known.
    if (!scanLine || !m) return true;
    const before = scanLine && m ? (scanLine.slice(0, m.index).match(/[\w$]*$/) || [''])[0] : '';
    return slotAllowsProse(before + match.match(/^[\w$]*/)[0], value)
      || (Array.isArray(lines) && isDescriptionMapEntry(lines, lineIdx));
  }

  /**
   * file -> Set(line) that `security:secret` reports, when this run is a named
   * suite containing both modules (every suite holding `security` also holds
   * `secrets`). A bare `--module secrets` run, a `smart` selection or a
   * unit-test call has no such guarantee, and nothing is deferred there.
   * Detection is security.js's own rule run once more over the tree: its
   * result is only read, never reported from here.
   *
   * @returns {Map<string, Set<number>>}
   */
  _linesSecurityReports(projectRoot, config) {
    const owned = new Map();
    const opts = (config && config._runnerOptions) || {};
    const suite = opts.suite;
    if (!suite || suite === 'smart' || typeof config.getSuite !== 'function') return owned;
    // Never defer to `security` when it is skipped, disabled, softened below error, or budget-constrained.
    if (Array.isArray(opts.skipModules) && opts.skipModules.includes('security')) return owned;
    if (Array.isArray(config._plannedModules) && !config._plannedModules.includes('security')) return owned;
    if (typeof config.isModuleEnabled === 'function' && !config.isModuleEnabled('security')) return owned;
    const secCfg = typeof config.getModuleConfig === 'function' ? (config.getModuleConfig('security') || {}) : {};
    if (secCfg.enabled === false) return owned;
    if (secCfg.severity && secCfg.severity !== 'error') return owned;
    if (Array.isArray(config._budgetDeferredModules) && config._budgetDeferredModules.includes('security')) return owned;
    if (typeof opts.budgetMs === 'number' && opts.budgetMs === 0) return owned;
    try {
      const members = config.getSuite(suite);
      if (!Array.isArray(members) || !members.includes('security') || !members.includes('secrets')) return owned;
      const SecurityModule = require('./security');
      const checks = [];
      const sink = { checks, addCheck(name, passed, meta) { checks.push({ name, passed, ...(meta || {}) }); } };
      const secMod = new SecurityModule();
      if (this._incrementalContext) secMod._incrementalContext = this._incrementalContext;
      if (this._scanPathFilter) secMod._scanPathFilter = this._scanPathFilter;
      if (this._scanLimits) secMod._scanLimits = this._scanLimits;
      secMod._scanForSecrets(projectRoot, sink);
      for (const c of checks) {
        if (c.passed || !String(c.name).startsWith('security:secret:') || !c.file || !c.line) continue;
        const key = String(c.file).replace(/\\/g, '/');
        if (!owned.has(key)) owned.set(key, new Set());
        owned.get(key).add(c.line);
      }
    } catch {
      return new Map();
    }
    return owned;
  }

  /**
   * The one per-file detector: every credential the pattern table, the
   * stand-in and masking filters and the context rules find in `content`.
   * Called by `run` on the working tree and by the history pass (secrets:history)
   * on lines a past commit removed: one detector set, never two (Doctrine 4).
   *
   * @param {string} content - the text to read (a sparse file: unknown lines may be empty)
   * @param {string} file - path, for its extension
   * @param {string} relUnix - repository-relative path, forward slashes
   * @param {string} relPath - repository-relative path as reported
   * @param {object} result - sink for the commented-fallback info check
   * @returns {{ found: object[], documentedLines: number[] }}
   */
  _findInContent(content, file, relUnix, relPath, result) {
    const lines = content.split(/\r?\n/);
    const found = [];
    const documentedLines = [];
    this._readNames = envNamesReadIn(content);
    // Block-comment / docstring / regex-literal context, from the shared
    // stripper — only for the languages it parses (DOC_CONTEXT_EXTENSIONS).
    const ext = path.extname(file).toLowerCase();
    const masked = DOC_CONTEXT_EXTENSIONS.has(ext) ? this._maskedLines(content, relUnix) : null;
    const python = ext === '.py';
    const dotenvFile = /(?:^|[\\/])\.env(?:\.[\w.-]+)?$|\.env$/i.test(relUnix);

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      // `// secrets-ok` on this line or the previous line suppresses — and
      // so does `gitleaks:allow` (AlecRae generate-oidc-signing-key.ts:24:
      // `"-----BEGIN PRIVATE KEY-----", // gitleaks:allow — PEM scaffold`), gluecron:allow-secret — scanner fixture, not a key
      // the same marker gitleaks itself honours inline. One line owns both
      // spellings rather than teaching the PEM rule its own private one.
      const prevLine = i > 0 ? lines[i - 1] : '';
      if (honoured('secrets-ok', /\bsecrets-ok\b/.test(line) || /\bsecrets-ok\b/.test(prevLine))
        || honoured('gitleaks:allow', /\bgitleaks:allow\b/i.test(line) || /\bgitleaks:allow\b/i.test(prevLine))) continue;

      // A full-line comment can never assign a live credential — the code
      // beside it does not run. Judged here, BEFORE the env-fallback check
      // below, because that check used to run before this line's own
      // comment test further down: a commented-out
      // `//   const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD ?? 'layova-admin';`
      // (Gluecron src/lib/intelligence.ts:543-544, #682) still blocked the
      // gate on dead code. `/*` joins `//` / `*` / `#` here so an inline
      // block comment opening a line is caught the same way.
      const trimmed = line.trimStart();
      const isFullLineComment = trimmed.startsWith('//') || trimmed.startsWith('*')
        || trimmed.startsWith('#') || trimmed.startsWith('/*');

      // Comparison operands are removed, not used to skip the whole line.
      // `if (password === 'REJECTED_VALUE')` really is a sentinel and must
      // stay quiet — but a blanket skip on `===` also hid every credential
      // that merely SHARES a line with a comparison, e.g.
      //   const K = process.env.NODE_ENV === 'production' ? 'sk_live_…' : …
      // which is a live key the module has an explicit pattern for.
      // Strip the operands; whatever literal is left is still a literal.
      let scanLine = this._stripComparisonLiterals(line).replace(ERROR_EXPANSION_RE, '${$1}');

      // A vendor-DOCUMENTED example credential (exact value, see
      // PUBLISHED_EXAMPLE_CREDENTIALS) authenticates nothing anywhere: it is
      // recorded at info and taken off the line before the patterns run.
      const documented = isFullLineComment ? [] : documentedExamplesIn(line);
      if (documented.length) {
        documentedLines.push(i + 1);
        scanLine = withoutDocumentedExamples(scanLine, documented);
      }

      // Env-var lines are handled on their own terms and never reach the
      // generic patterns below. A bare read (`password = process.env.PW`)
      // holds no secret and must not fire. But a LITERAL FALLBACK
      // (`process.env.ADMIN_PASSWORD ?? 'layova-admin'`) is a real shipped
      // credential: it is what authenticates every request in any
      // environment where the var is unset — which is precisely the
      // environment nobody checked. This branch used to be a blanket
      // `continue`, so that entire class was unreachable by design.
      if (/process\.env\b/.test(line)) {
        const fallback = this._envFallbackSecret(line);
        if (fallback && isFullLineComment) {
          // Dead code, not a live default — on the record (Doctrine §6),
          // never blocking. "a commented default password is still worth
          // removing" is the whole message; it never rises to an error.
          result.addCheck(`secrets:commented-fallback:${relPath}:${i + 1}`, false, {
            severity: 'info',
            file: relPath,
            line: i + 1,
            message: 'A commented-out default secret/password fallback is still worth removing, even though the code beside it never runs',
            details: [{ type: 'Fallback Secret', line: i + 1, preview: safePreview(line, null, 'Fallback Secret') }],
          });
        } else if (fallback) {
          found.push({
            type: 'Fallback Secret',
            line: i + 1,
            preview: safePreview(line, null, 'Fallback Secret'),
            shape: 'literal fallback',
          });
        }
        // Neutralise the env READ and carry on into the generic patterns
        // rather than skipping the line. `password = process.env.PW` becomes
        // `password = 0` and correctly matches nothing — but a real
        // credential elsewhere on the line is still seen, e.g.
        //   headers: { authorization: 'sk_live_…', region: process.env.AWS_REGION }
        // (that example deliberately avoids the literal Anthropic auth
        // header — tests/helpers/ai-module-names.js derives "is this an AI
        // module" by grepping module source for it, and a comment carrying
        // it would classify secrets as AI, which would make the
        // deterministic every-push tier SKIP secret detection entirely.)
        // An early `continue` here would have rebuilt the exact blanket skip
        // this commit exists to remove.
        scanLine = scanLine.replace(
          /process\.env(?:\.[A-Za-z_$][\w$]*|\[\s*(['"])[^'"]*\1\s*\])?/g,
          '0',
        );
      }

      // Skip comment lines
      if (isFullLineComment) continue;

      // An UNQUOTED multi-word value in a dotenv file: `ADMIN_PASSWORD=orbit
      // cactus lantern velvet`. Every pattern below needs a quote, so a
      // passphrase written the way dotenv writes values was invisible.
      if (dotenvFile && !isFullLineComment) {
        const un = UNQUOTED_DOTENV_SECRET_RE.exec(line);
        if (un && isProseLike(un[2]) && !PLACEHOLDER_VALUE_RE.test(un[2]) && !proseIsExemptForSlot(un[1], un[2])) {
          found.push({
            type: 'Password/Secret',
            line: i + 1,
            preview: safePreview(line, un[0], 'Password/Secret'),
            shape: secretShape(un[2]),
            live: true,
          });
        }
      }

      for (const pattern of this.patterns) {
        // Iterate every match on the line so an earlier placeholder/reference
        // match (e.g. `{ a: "$TOK", b: "real_live_secret_99" }`) never blinds a
        // later real credential matching the same pattern on the same line.
        pattern.regex.lastIndex = 0;
        let m;
        while ((m = pattern.regex.exec(scanLine)) !== null) {
          if (m[0].length === 0) {
            if (!pattern.regex.global) break;
            pattern.regex.lastIndex += 1;
            continue;
          }
          const val = m[0].toLowerCase();
          // `your[_-]?(?:\w+[_-])?` so the extremely common
          // `your_api_key_here` / `your-github-token` shapes are covered,
          // not just the bare `your_key`.
          // `example` is bounded so it only suppresses a standalone
          // stand-in word (`example_secret`, `"example"`). Left
          // unbounded it swallows any high-entropy value that merely
          // contains the substring — including AWS's canonical
          // AKIAIOSFODNN7EXAMPLE — and a secrets module must fail
          // toward detection, never toward silence.
          if (isFillerValue(pattern.type === 'Database URL' ? urlWithoutCredentialValues(m[0]) : val)) {
            if (!pattern.regex.global) break;
            continue;
          }
          if (TEMPLATE_SLOT_VALUE_RE.test(m[0]) || BCRYPT_HASH_VALUE_RE.test(m[0])) {
            if (!pattern.regex.global) break;
            continue;
          }
          // A masked display value — `secret: "whsec_••••••••"` — shows
          // bullets/asterisks standing in for the real bytes. See
          // MASKED_VALUE_RE.
          if (MASKED_VALUE_RE.test(m[0])) {
            if (!pattern.regex.global) break;
            continue;
          }
          // A structural header (a PEM marker) matches on its own, so an
          // ellipsis beside it never reaches the value check above. On a
          // line showing a redacted example the header is a description
          // of a format, not a credential.
          if (pattern.illustrationIfElided && /\.{3,}|\u2026/.test(line)) {
            if (!pattern.regex.global) break;
            continue;
          }
          // Skip prose values. `CRON_SECRET: 'the scan queue is never
          // drained'` is a docs/description map keyed by env-var NAME —
          // the name matches the rule, the value is an English sentence.
          // Credentials are contiguous high-entropy strings; sentences
          // are not. See _looksLikeProse for the exact test.
          if (this._looksLikeProse(m[0], scanLine, m, lines, i)) {
            if (!pattern.regex.global) break;
            continue;
          }
          // Skip values that READ a secret rather than contain one.
          // See _looksLikeReference for the exact test.
          if (this._looksLikeReference(m[0])) {
            if (!pattern.regex.global) break;
            continue;
          }
          // A connection string with no credential in it, or a
          // template one. See _databaseUrlIsPlaceholder. The JSX-text
          // check re-finds the column on the RAW line (scanLine may have
          // been rewritten by the comparison/env-read neutralisers),
          // mirroring _inRegexLiteral just below.
          if (pattern.type === 'Database URL'
            && this._databaseUrlIsPlaceholder(m[0], this._isJsxDisplayText(line, line.indexOf(m[0]), ext), line)) {
            if (!pattern.regex.global) break;
            continue;
          }
          // A URL spelled from adjacent string LITERALS (`"postgres://u:" + "pw-" + "x9" + "@h"`)
          // is cut by the pattern at the first quote; judge the URL the pieces spell.
          if (pattern.type === 'Database URL' && this._spelledUrlIsPlaceholder(line, m)) {
            if (!pattern.regex.global) break;
            continue;
          }
          // `DYNAMIC_TOKEN = 'DYNAMIC_TOKEN'`, `'jwtSecret' in options`.
          if (this._isSelfReferentialValue(scanLine, m)) {
            if (!pattern.regex.global) break;
            continue;
          }
          // Stripe `pk_live_…`, an Algolia DocSearch key in its block.
          if (this._isPublicByDesign(lines, i, m[0], masked, Math.max(0, line.indexOf(m[0])))) {
            if (!pattern.regex.global) break;
            continue;
          }
          if (IDENTIFIER_KEYED_TYPES.has(pattern.type)) {
            // A name-keyed match is only as good as its value and its
            // context. `token = "make.bat"`, `reset_url_token =
            // "set-password"`, a `>>>` doctest, a `secret: 'passphrase'`
            // inside a TSDoc example — none is a credential. Vendor-shaped
            // matches never reach here: an AKIA key in a comment is still
            // a key.
            if (this._isLabelValue(m[0], scanLine, m)) { if (!pattern.regex.global) break; continue; }
            if (pattern.type === 'Token' && this._tokenSlotHoldsProse(scanLine, m, lines, i)) { if (!pattern.regex.global) break; continue; }
            if (pattern.type === 'API Key' && this._apiKeySlotHoldsProse(scanLine, m, lines, i)) { if (!pattern.regex.global) break; continue; }
            // A table mapping slots to the env-var names they live under.
            if (isEnvNameTableEntry(lines, i, this._readNames)) { if (!pattern.regex.global) break; continue; }
            if (this._valueQuoteClosesString(scanLine, m)) { if (!pattern.regex.global) break; continue; }
            // A `.json` data file only: the value's quote is shell or prose
            // text inside a long JSON string (a ledger note naming a
            // command). Agent files (settings, transcripts) never take it:
            // a token pasted into an allow-rule is exactly what they hold.
            if (ext === '.json' && !isSecretScanPath(relUnix) && !jsonKeyIsCredential(line) && this._valueInsideProseString(scanLine, m)) { if (!pattern.regex.global) break; continue; }
            if (this._isOAuthEnumValue(scanLine, m)) { if (!pattern.regex.global) break; continue; }
            if (DOCTEST_LINE_RE.test(line)) { if (!pattern.regex.global) break; continue; }
            if (masked && this._inDocContext(lines, masked, i, python)) { if (!pattern.regex.global) break; continue; }
          } else if (masked) {
            // `/AKIA[0-9A-Z]{16}/` — the source of a regex literal is a
            // description of a key's shape, not a key. `scanLine` may
            // have been rewritten (comparison operands, env reads), so
            // the column is re-found on the raw line; unknown → not a
            // regex, reported (fail toward detection).
            if (this._inRegexLiteral(lines, masked, i, line.indexOf(m[0]))) { if (!pattern.regex.global) break; continue; }
          }
          found.push({
            type: pattern.type,
            line: i + 1,
            preview: safePreview(line, m[0], pattern.type),
            shape: secretShape(m[0]),
            // Decides the tier in a test tree or prose; irrelevant in src/.
            live: this._couldBeLive(pattern, m[0], lines, i),
            liveCredential: this._isLiveCredential(pattern, m[0], lines, i),
          });
          break;
        }
        pattern.regex.lastIndex = 0;
      }
    }

    // AST-backed reconstructed/obfuscated vendor credential pass (split concat,
    // const folding, template splice, array join, static base64 decoding).
    const vendorPatterns = this.patterns.filter((p) => VENDOR_SHAPED_TYPES.has(p.type));
    const astHits = findAstReconstructedSecrets(file, content, {
      parseIndex: this._parseIndex || null,
      vendorPatterns,
    });
    if (astHits.length > 0) {
      const foundLines = new Set(found.map((f) => f.line));
      for (const hit of astHits) {
        if (foundLines.has(hit.line)) continue;
        const lineText = lines[hit.line - 1] || '';
        const prevText = hit.line > 1 ? (lines[hit.line - 2] || '') : '';
        if (honoured('secrets-ok', /\bsecrets-ok\b/.test(lineText) || /\bsecrets-ok\b/.test(prevText))
          || honoured('gitleaks:allow', /\bgitleaks:allow\b/i.test(lineText) || /\bgitleaks:allow\b/i.test(prevText))) continue;
        if (documentedExamplesIn(hit.match).length > 0) {
          documentedLines.push(hit.line);
          continue;
        }
        if (isFillerValue(hit.match.toLowerCase()) || MASKED_VALUE_RE.test(hit.match) || /\.{3,}|\u2026/.test(hit.match)) continue;
        const pat = vendorPatterns.find((p) => p.type === hit.type) || { type: hit.type };
        foundLines.add(hit.line);
        found.push({
          type: `${hit.type} (${hit.via})`,
          line: hit.line,
          preview: safePreview(lineText, hit.match, hit.type),
          shape: secretShape(hit.match),
          live: this._couldBeLive(pat, hit.match, lines, hit.line - 1),
          liveCredential: this._isLiveCredential(pat, hit.match, lines, hit.line - 1),
        });
      }
    }

    return { found, documentedLines };
  }

  async run(result, config) {
    this._cfg = config; // read by `_absence` (tree coverage, src/core/tree-coverage.js)
    const projectRoot = config.projectRoot;
    this._parseIndex = config.parseIndex || new ParseIndex(projectRoot);
    const sourceExtensions = SOURCE_EXTENSIONS;

    const files = this._collectFiles(projectRoot, sourceExtensions, [], { agentFiles: true });
    const securityOwns = this._linesSecurityReports(projectRoot, config);
    let totalSecrets = 0;
    // Key files this scan has already judged — reported as private key
    // material, or recognised as public. The .gitignore hygiene check below
    // must not escalate to a second blocking finding for the same file.
    const vouched = new Set();

    for (const file of files) {
      const relPath = repoRelative(projectRoot, file);

      // Skip test fixtures, example and mock files — by SEGMENT and by
      // basename token, not substring (doctrine §5): `includes('mock')`
      // also skipped `src/mockingbird.ts`, `includes('example')` skipped
      // `counterexample-search/` (2026-09-05).
      if (FIXTURE_PATH_RE.test(relPath.replace(/\\/g, '/'))) continue;

      // Skip GateTest's own detector module source files (they contain literal
      // pattern strings for the rules they implement). Never skip `src/modules/`
      // in customer repositories (NestJS, Angular, modular Node/TS).
      const relUnix = relPath.replace(/\\/g, '/');
      if (isOwnGateTestRepo(projectRoot) && /(?:^|\/)src[\\/]modules[\\/]/.test(relUnix)) continue;

      if (KEY_FILE_EXTENSIONS.has(path.extname(file).toLowerCase())) {
        const kind = this._classifyKeyFile(file);
        if (kind === 'public') { vouched.add(relUnix); continue; }
        if (kind !== 'private') continue;
        if (this._isGitIgnored(projectRoot, relUnix)) continue;
        vouched.add(relUnix);
        totalSecrets += 1;
        result.addCheck(`secrets:${relPath}`, false, {
          severity: this._isTestPath(relUnix) ? 'warning' : 'error',
          file: relPath,
          line: 1,
          message: 'Private key material is committed in this file',
          ...(this._isTestPath(relUnix) ? {} : { liveCredential: true }),
          details: [{ type: 'Private Key', line: 1, preview: path.basename(file) }],
          suggestion: 'Remove the key from the repository, rotate it, and add the file pattern to .gitignore',
        });
        continue;
      }

      const content = fs.readFileSync(file, 'utf-8');
      const { found, documentedLines } = this._findInContent(content, file, relUnix, relPath, result);

      // ONE DETECTOR PER LINE: a line `security:secret` reports in this same
      // run is reported there, per line (the diff-only comment attributes a
      // finding by its own line; this module names the file's first match).
      const ownedHere = securityOwns.get(relUnix);
      if (ownedHere) {
        for (let k = found.length - 1; k >= 0; k--) if (ownedHere.has(found[k].line)) found.splice(k, 1);
      }

      if (documentedLines.length > 0) {
        result.addCheck(`secrets:documented-example:${relPath}`, false, {
          severity: 'info',
          file: relPath,
          line: documentedLines[0],
          message: `${documentedLines.length} documented example value(s) — credentials a vendor publishes for its docs; they authenticate nothing`,
          details: documentedLines.map((line) => ({ type: 'Documented Example Value', line })),
        });
      }

      if (found.length > 0) {
        totalSecrets += found.length;
        // One definition of "test path" for the whole engine (base-module
        // TEST_PATH_RE). The private copy this replaced did not know
        // `js_tests/` or `runtime-tests/`, so django's QUnit fixtures blocked.
        const isTest = this._isTestPath(relUnix);

        // PROSE vs CONFIG vs CODE.
        //
        // Documentation is read for credentials (a key pasted into a README is
        // leaked), but documentation is also the one place a generic
        // `password: "myPassword"` is expected rather than alarming. Measured
        // on axios @81df7a5: nine findings across its HTTP Basic auth docs in
        // four languages, all of them the library explaining itself.
        //
        // So in prose, only a VENDOR-SHAPED credential is confident enough to
        // block. Those are unmistakable by their value alone — nobody writes
        // `AKIA…` or a PEM header to illustrate a concept. Generic
        // identifier-keyed patterns keep default scoring, which applies the
        // doc-file discount and leaves them visible but non-blocking.
        //
        // Config formats are deliberately NOT prose. A credential in a
        // `.yaml`, `.toml`, `.ini` or `.env` is real, and that boundary is
        // the one someone will be tempted to move later.
        const isProse = /\.(?:md|mdx|markdown|txt|rst|adoc)$/i.test(relUnix);
        // A vendor-shaped value that is not a published example, not visibly
        // synthetic, and (for a PEM) has key material behind it — see
        // PUBLISHED_EXAMPLE_CREDENTIALS. Everything else in a test tree or
        // in prose is an illustration: reported at info so it stays on the
        // record without becoming a Code Scanning alert on every pull
        // request (the SARIF reporter drops info; 53 test files and two docs
        // were alerts on 2026-09-13). The tiers, in order:
        //   src/                       error   (nothing here applies)
        //   test tree, could be live   warning ("a test file does not make an AWS key fake")
        //   test tree, fixture         info
        //   prose, could be live       error at confidence 1 (lifted out of the doc discount)
        //   prose, illustration        info
        const live = found.some((f) => f.live);
        const details = found.map(({ live: _live, liveCredential: _lc, shape: _shape, ...f }) => f);
        // Craig 2026-11-30: a provider-shaped live credential outside a test tree always blocks (standingDecision).
        const liveCredential = !isTest && found.some((f) => f.liveCredential);
        // Pattern name, line, first four characters and length of each match,
        // never a value: what the owner needs to triage (stored as `evidence`).
        const evidence = found.slice(0, 5)
          .map((f) => `${f.type} at line ${f.line}: ${f.shape}`)
          .join('; ') + (found.length > 5 ? `; and ${found.length - 5} more` : '');
        let severity = 'error';
        let message = `${found.length} potential secret(s) found (${[...new Set(found.map((f) => f.type))].slice(0, 4).join(', ')})`;
        let suggestion = 'Move secrets to environment variables and add file to .gitignore';
        if (isTest && !live) {
          severity = 'info';
          message = `${found.length} credential-shaped fixture(s) in a test file — on record, not a leak`;
          suggestion = 'Nothing to change unless one of these is a real credential — then it does not belong in a test either: read it from an env var.';
        } else if (isTest) {
          severity = 'warning';
        } else if (isProse && !live) {
          severity = 'info';
          message = `${found.length} credential-shaped example(s) in documentation — on record, not a leak`;
          suggestion = 'Nothing to change unless one of these is a real credential — then rotate it and replace it with a placeholder such as `<your-api-key>`.';
        }

        result.addCheck(`secrets:${relPath}`, false, {
          severity,
          file: relPath,
          // One finding per file, but it names a line: the first match is
          // where an inline annotation or a surgical fix goes; every match
          // keeps its own line in `details` (#842 DR-b).
          line: found[0].line,
          message,
          evidence,
          details,
          // An explicit confidence wins over the signal-based score, so this
          // lifts a vendor-shaped credential back out of the doc discount.
          ...(isProse && live ? { confidence: 1 } : {}),
          ...(liveCredential ? { liveCredential: true } : {}),
          suggestion,
        });
      }
    }

    // Check for .env files committed to git
    this._checkEnvFiles(projectRoot, result);

    // Check .gitignore for secret file patterns
    this._checkGitignore(projectRoot, result, vouched);

    // GT-S.7: credentials that were committed and later deleted (not in `quick`).
    this._checkHistory(projectRoot, result, config, totalSecrets);

    if (totalSecrets === 0) {
      // `evidence`: a coverage figure, so a not-checked note from the history
      // pass never files this module, which did read the tree, as not checked.
      result.addCheck('secrets-scan', true, { message: `Scanned ${files.length} files, no secrets found`, evidence: true });
    }
  }

  /** `secrets:history` (GT-S.7): see src/core/secret-history.js `checkHistory`; the detector it calls is `_findInContent`. */
  _checkHistory(projectRoot, result, config, treeSecrets = 0) {
    const ownRepo = isOwnGateTestRepo(projectRoot);
    checkHistory(this, projectRoot, result, config, treeSecrets, {
      sourceExtensions: SOURCE_EXTENSIONS,
      wantsPath: (rel) => !FIXTURE_PATH_RE.test(rel) && !(ownRepo && /(?:^|\/)src\/modules\//.test(rel)),
    });
  }

  _checkEnvFiles(projectRoot, result) {
    const dangerousFiles = ['.env', '.env.local', '.env.production', 'credentials.json',
      'service-account.json', 'key.pem', 'id_rsa', '.npmrc'];

    // `.npmrc` is the one file on this list that is routinely and correctly
    // committed: it carries registry config, and `ignore-scripts=true` in a
    // tracked .npmrc is a supply-chain BEST practice. expressjs/express,
    // fastify, got and zod all ship one and all four were reported at
    // CRITICAL for it. Only an .npmrc carrying an actual credential is a
    // finding — which is what security.js:_checkNpmrc already tests for.
    // The same principle now covers every file on the list: the filename is
    // a prior, the content is the evidence — see _trackedFileVerdict.
    for (const filename of dangerousFiles) {
      const filePath = path.join(projectRoot, filename);
      if (fs.existsSync(filePath)) {
        const verdict = this._trackedFileVerdict(filename, filePath);
        if (!verdict) continue;
        // Is it tracked by git? Three answers, not two:
        //   exit 0            → tracked: report the verdict.
        //   exit 1, git ran   → git answered "not tracked": nothing to report.
        //   anything else     → git could NOT answer (timed out under load,
        //                       not a checkout: exit 128, binary missing:
        //                       spawnError) — fail toward detection and say
        //                       why. Found 2026-09-13: under a loaded test run
        //                       the 5 s probe timed out and a tracked .npmrc
        //                       holding an _authToken was reported as clean.
        // No `2>/dev/null`: _exec already pipes stderr, and under cmd.exe the
        // redirect names a real file (`C:\dev\null` on any box with a C:\dev
        // folder) that concurrent probes then fight over — "being used by
        // another process", exit 1, read as "not tracked" (2026-09-14: the
        // .env / .npmrc controls flaked exactly this way under the full suite).
        const probe = this._execFile('git', ['ls-files', '--error-unmatch', '--', filename], {
          cwd: projectRoot,
          timeout: 5000,
        });
        const answeredNotTracked = probe.exitCode === 1 && !probe.timedOut && !probe.spawnError;
        if (answeredNotTracked) continue;
        const unconfirmed = probe.exitCode !== 0;
        const why = probe.timedOut ? 'git timed out' : probe.spawnError ? `git could not run (${probe.spawnError})` : `git exit ${probe.exitCode}`;
        result.addCheck(`secrets:tracked-${filename}`, false, {
          file: filename,
          severity: verdict.severity,
          message: unconfirmed
            ? `${verdict.message} — git could not confirm whether it is tracked (${why}); reported so a committed credential cannot hide behind a git failure`
            : verdict.message,
          suggestion: `Add "${filename}" to .gitignore and remove from git tracking`,
        });
      }
    }
  }

  /**
   * What a TRACKED sensitive-looking file actually holds decides its severity
   * (ported from #418, 2026-09-02):
   *
   *   - key material (`key.pem`, `id_rsa`)                 -> error, always
   *   - `.npmrc` with `_authToken` / `_auth` / `_password`  -> error
   *   - `.npmrc` with only config keys                      -> null (no finding)
   *   - `.env*` with a real-looking value                   -> error
   *   - `.env*` with only blanks / placeholders / refs      -> warning (hygiene)
   *   - `credentials.json` etc. with a credential key       -> error, else warning
   *
   * @returns {{severity: string, message: string}|null}
   */
  _trackedFileVerdict(filename, filePath) {
    let content = '';
    try {
      content = fs.readFileSync(filePath, 'utf-8');
    } catch (err) {
      return { severity: 'warning', message: `${filename} is tracked by git but could not be read (${err.message}) — verify it holds no credential` };
    }
    const lines = content.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#') && !l.startsWith(';'));
    const tracked = `${filename} is tracked by git`;

    if (/^(?:key\.pem|id_rsa)$/.test(filename)) {
      return { severity: 'error', message: `${tracked} — private key material must never be committed` };
    }
    if (filename === '.npmrc') {
      if (lines.some((l) => /(?:_authToken|_auth|_password|:username|:email)\s*=/i.test(l))) {
        return { severity: 'error', message: `${tracked} and carries a registry credential` };
      }
      return null; // config-only .npmrc is the recommended way to pin npm behaviour
    }
    if (filename.startsWith('.env')) {
      const live = lines.some((l) => {
        const m = l.match(/^(?:export\s+)?[A-Za-z_][A-Za-z0-9_]*\s*=\s*(.*)$/);
        if (!m) return false;
        const v = m[1].replace(/^['"]|['"]$/g, '').trim();
        if (v.length < 8) return false;
        if (/^\$\{?[A-Za-z_]/.test(v)) return false;           // ${VAR} / $VAR reference
        return !isFillerValue(v);
      });
      return live
        ? { severity: 'error', message: `${tracked} and holds at least one real-looking value` }
        : { severity: 'warning', message: `${tracked} — it holds only blanks or placeholders today; a real value will be committed the first time someone fills it in` };
    }
    if (/"(?:private_key|client_secret|secret|token|password|api_key)"\s*:\s*"[^"]{8,}"/i.test(content)) {
      return { severity: 'error', message: `${tracked} and contains a credential-shaped value` };
    }
    return { severity: 'warning', message: `${tracked} — this filename usually holds credentials; verify it is meant to be public` };
  }

  /**
   * Does a file the given .gitignore pattern would have covered actually
   * exist in the tree? Decides whether a missing pattern is a live exposure
   * (error) or a hygiene advisory (warning).
   *
   * Deliberately narrow: handles the three patterns this module requires
   * (`.env`, `*.pem`, `*.key`) rather than implementing gitignore globbing.
   * `.env` matches `.env` and any `.env.*`, mirroring how the pattern behaves
   * in practice. Bounded walk — skips vendor/build dirs and stops at depth 6
   * so a huge monorepo cannot make the secrets module the slow one.
   *
   * A file the content scan has already VOUCHED for does not count: a
   * private key it reported is already blocking under its own path (nest's
   * `integration/microservices/src/tcp-tls/privkey.pem`), and a certificate
   * bundle it recognised as public is not an exposure at all (apollo-server's
   * root `.cacert.pem`). Either way the missing pattern is hygiene. An opaque
   * `.pem` the scan could not classify still escalates — the module fails
   * toward detection.
   *
   * @param {string} projectRoot
   * @param {string} pattern - one of `.env`, `*.pem`, `*.key`
   * @param {Set<string>} [vouched] - forward-slash relative paths already judged
   * @returns {boolean}
   */
  _matchingFileExists(projectRoot, pattern, vouched = new Set()) {
    // Test fixtures / examples / testdata are COMMITTED ON PURPOSE (flask's
    // tests/test_apps/.env, gin's testdata/certificate/*.pem) — their
    // presence is not evidence that a real secret is about to leak, so they
    // do not make the missing-pattern advisory a blocking error.
    const SKIP = new Set([...WALK_EXCLUDES,
      'test', 'tests', '__tests__', 'spec', 'specs', 'fixtures', 'fixture', 'testdata', 'test_apps', 'examples', 'example', 'docs', 'benchmarks', 'known-bad', 'reliability-corpus']);
    const matches = (name) => (
      pattern === '.env'
        ? (name === '.env' || name.startsWith('.env.'))
        : name.endsWith(pattern.slice(1))
    );

    const walk = (dir, depth) => {
      if (depth > 6) return false;
      let entries;
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return false; // unreadable dir is not evidence of a secret
      }
      for (const entry of entries) {
        if (entry.isDirectory()) {
          if (SKIP.has(entry.name)) continue;
          if (walk(path.join(dir, entry.name), depth + 1)) return true;
        } else if (matches(entry.name) && !/\.(example|sample|template|dist)$/.test(entry.name)) {
          const rel = repoRelative(projectRoot, path.join(dir, entry.name));
          if (vouched.has(rel)) continue;
          // A `.env` with no assignment is documentation, not a leak
          // (CleanArchitecture ClientApp-React/.env: two comment lines).
          if (pattern === '.env' && !envFileHasAssignment(path.join(dir, entry.name))) continue;
          return true;
        }
      }
      return false;
    };

    return walk(projectRoot, 0);
  }

  _checkGitignore(projectRoot, result, vouched = new Set()) {
    // Repo-level fact: the repo root's .gitignore, not a scanned subdir's (#19547).
    const gitignorePath = path.join(findRepoRoot(projectRoot), '.gitignore');
    if (!fs.existsSync(gitignorePath)) {
      this._absence(result, this._cfg, 'secrets:gitignore-exists', {
        // Warning, not error: missing setup files are hygiene advisories.
        // Actually-committed secrets still block (the scanner checks the
        // real file contents); a brand-new repo's first scan shouldn't be
        // BLOCKED over a file it hasn't created yet (first-run audit
        // 2026-07-23 — same rationale as lint:eslint-config and
        // security:gitignore-missing).
        severity: 'warning',
        message: 'No .gitignore file found',
        suggestion: 'Create a .gitignore that excludes .env, credentials, and key files',
        autoFix: () => {
          try {
            const template = 'node_modules/\n.env\n.env.*\n*.pem\n*.key\ncredentials.json\n.DS_Store\n';
            fs.writeFileSync(gitignorePath, template, 'utf-8');
            return { fixed: true, description: 'Created .gitignore with standard secret exclusions', filesChanged: ['.gitignore'] };
          } catch { return { fixed: false }; }
        },
      }, 'gitignore');
      return;
    }

    const content = fs.readFileSync(gitignorePath, 'utf-8');
    const requiredPatterns = ['.env', '*.pem', '*.key'];

    // The pattern is judged by what the .gitignore IGNORES (a probe path of
    // that shape), not by whether its text appears anywhere in the file:
    // `!.env.example`, `.envrc` and `# .env` all contain `.env`.
    const PROBE = { '.env': '.env', '*.pem': 'key.pem', '*.key': 'key.key' };
    for (const pat of requiredPatterns) {
      if (!gitignoreCovers(content, PROBE[pat])) {
        const gitignore = gitignorePath;
        const patToAdd = pat;
        // Only an ERROR when the risk is live — i.e. a file this pattern
        // would have covered actually exists in the tree. Otherwise it is a
        // hygiene advisory about a file the repo does not have.
        //
        // Why (neutral-repo audit 2026-08-12): scanning expressjs/express —
        // which contains no .env, .pem or .key file anywhere — produced three
        // of these at full confidence and they were 3 of the 5 findings that
        // BLOCKED the gate. Every blocking line on a healthy repo was noise,
        // which is precisely how a gate teaches its customer to bypass it.
        //
        // Same rationale as the missing-.gitignore branch above, which was
        // already downgraded on 2026-07-23: it is incoherent for "no
        // .gitignore at all" to warn while "an existing .gitignore missing
        // one line" blocks.
        const atRisk = this._matchingFileExists(projectRoot, pat, vouched);
        result.addCheck(`secrets:gitignore-${pat}`, false, {
          severity: atRisk ? 'error' : 'warning',
          message: atRisk
            ? `.gitignore missing pattern: ${pat} — and a matching file exists in the tree`
            : `.gitignore missing pattern: ${pat}`,
          suggestion: `Add "${pat}" to .gitignore`,
          autoFix: () => {
            try {
              fs.appendFileSync(gitignore, `\n${patToAdd}\n`);
              return { fixed: true, description: `Added "${patToAdd}" to .gitignore`, filesChanged: ['.gitignore'] };
            } catch { return { fixed: false }; }
          },
        });
      }
    }
  }
}

module.exports = SecretsModule;
// The one list of credentials a vendor PUBLISHED as the example to write in
// docs. security.js's own AWS rule needs the same answer: this module's
// pattern table carries `AKIAIOSFODNN7EXAMPLE` on purpose, and security.js
// reported it as "Potential AWS Access Key" in src/modules/secrets.js:166,
// which blocked the full suite on this repository (2026-09-14).
module.exports.PUBLISHED_EXAMPLE_CREDENTIALS = PUBLISHED_EXAMPLE_CREDENTIALS;
module.exports.VENDOR_SHAPED_TYPES = VENDOR_SHAPED_TYPES;
// One answer to "is this value live-looking" for security.js's `security:secret` too (same list, two rules).
module.exports.isLiveCredentialValue = (value, lines, i) => isRealLookingValue(value) && liveCredentialKind(value, { lines, i }) !== null;
module.exports.pemKeyMaterialFollows = pemKeyMaterialFollows;
module.exports.buildSecretPatterns = buildSecretPatterns;
module.exports.redactSecrets = redactSecrets;
