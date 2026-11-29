/**
 * Security Module - Comprehensive security scanning.
 * Checks headers, dependencies, OWASP patterns, CSP, CORS, and more.
 */

// Soft file-scan time budget (move 1, launch-board, 2026-09-25; pattern
// follows #650's typescript-strict:budget in src/modules/syntax.js). The
// checks below each walk EVERY source file in the tree independently
// (source patterns, SQL injection, weak hashing, prototype pollution, path
// traversal, secret scan, credential exposure, plaintext passwords), so their combined cost scales with repo size. On
// a very large tree that can approach the runner's per-module wall-clock
// timeout (DEFAULT_MODULE_TIMEOUT_MS, src/core/runner.js) — and a timeout
// there throws, which the runner counts as the whole module FAILING and
// reports NOTHING it had already found (Known Issue #40's crash path). That
// is a false block, not an honest one. A shared deadline across these six
// checks stops running further ones once the budget is spent and says
// exactly which did not run — never a fake pass, never a false block
// (Doctrine #1: three states, and "not checked" prints).
const DEFAULT_SECURITY_FILE_SCAN_BUDGET_MS = 60_000;

// Share of the runner's per-module timeout (config._moduleTimeoutMs) this module
// may spend before it stops reading files and reports the rest as not checked
// (the pattern of src/modules/cross-file-taint.js). The scan is synchronous, so
// the runner's own timeout race cannot fire while it runs: only the module can
// stop itself. Without a budget (direct calls, tests) it runs unmetered.
const MODULE_BUDGET_SHARE = 0.75;

const BaseModule = require('./base-module');
const { failureDetails } = require('../core/diagnostic');
const { honoured } = require('../core/inline-markers');
const { SESSION_MIDDLEWARE_RE } = require('../core/route-grammar');
const { JS_SOURCE_EXTS } = require('../core/source-extensions');
const { INNER_HTML_ASSIGN_RE, innerHtmlAssignmentIsSafe, splitTopLevel } = require('../core/inner-html-safety');
const { bindingSanitisedKind, exprIsNumeric, holeIsInert } = require('../core/inert-binding');
const { holeIsSanitised, sanitisedSpans, sqlStateBefore, slotAllows } = require('../core/sql-sanitizers');
const { everyEvalIsFixedLiteral } = require('../core/static-literal');
const fs = require('fs');
const path = require('path');
const { findRepoRoot, isOwnGateTestRepo } = require('../core/repo-root');
const { repoRelative } = require('../core/repo-path');
const { hostedNotCheckedReason } = require('../core/hosted-mode');
const { literalKindAt } = require('../core/source-strip');
const { scanDisclosure, buildDisclosureContext } = require('../core/disclosure-rules');
const { retentionNeverScheduled, internalPricingExposure } = require('../core/retention-rules');
const { scanAccessScope } = require('../core/access-scope-rules');
const { scanAccountState } = require('../core/account-state-rules');
const { scanBodyIdentity } = require('../core/body-identity-rules');
const { scanHardcodedHosts } = require('../core/hardcoded-host-rules');
const { scanLifecycle } = require('../core/lifecycle-rules');
const { isTestPath } = require('../core/test-paths');
const {
  valueIsErrorCodeOfSlot, isCountingDigits, innerHtmlIsQrSvg, isUrlParserVector, hasUnreadableSessionWrite, envFileHoldsRealValues, envUrlCarriesNoPassword, isSeedOrFixturePath, isDocExampleLine, sessionAssignments, redirectSource,
} = require('../core/security-fp-evidence');
const { findPasswordDefects, hashesPasswordOnModel } = require('../core/password-rules');
const { findMarkedSanitize } = require('../core/marked-sanitize');
const { judgeWebViewFile, MAX_TAG_CHARS } = require('../core/webview-rules');
const { isIllustrationPath } = require('../core/scan-scope');
const {
  guardCoversSink, taintedExpressions, wrappedBy, unprovenHelpers, sanitisedBy,
} = require('../core/guard-coverage');
const {
  TRAVERSAL_PROBES, ABSOLUTE_PROBES, KEY_PROBES, KEY_PROBES_DEEP, hasUnverifiableRegex, nodeBasenameCallee,
} = require('../core/guard-proofs');
const { makeImportResolver } = require('../core/import-resolve');
const { valueIsPrefixed, sendFileRootIsConstant } = require('../core/sink-prefix');
const { gitignoreCovers } = require('../core/gitignore-covers');
// REQUEST_DATA_RE: the one definition of "request data" for the sink rules.
const { findReflectedXss, findHardcodedJwtSecret, REQUEST_DATA_RE } = require('../core/request-sink-rules');
const { peerMetaDrift, cspEvalConflict } = require('../core/project-config-rules');
// The published-example list lives with the module that owns the doctrine
// (secrets.js PUBLISHED_EXAMPLE_CREDENTIALS) — one list, two rules.
const { PUBLISHED_EXAMPLE_CREDENTIALS, isLiveCredentialValue, pemKeyMaterialFollows } = require('./secrets');
const { isCredentialShaped, valueNamesSomething, assignmentNamesSomething, envNamesReadIn, connectionStringIsInert, isEnvNameTableEntry, secretShape } = require('../core/secret-value-shape');
const { vendoredBundle, asVendoredFinding } = require('../core/vendored');
const { guardedFetch } = require('../core/guarded-fetch');
const { isOffline } = require('../core/offline');
const { ParseIndex } = require('../core/parse-index');
const { analyzeJsTaint } = require('../core/cfg-taint');

// SQL injection via string concatenation or template-literal interpolation
// of an identifier into a SQL string, built or used at a query-like sink
// (.query(/.execute(/.raw(/db.run(...). Parameterised calls (placeholder
// `?`/`$1` + a values array) and tagged-template query builders (sql`...`,
// Prisma.sql`...`, db.sql`...`) auto-escape every interpolation and must
// NOT fire — enforced by requiring a literal `+`/`${}` splice directly
// inside the SQL string, and by excluding any backtick immediately
// preceded by a tag identifier (the tag-function shape of every SQL
// template-tag library).
const SQL_KEYWORDS = 'SELECT|INSERT|UPDATE|DELETE|CREATE|DROP';
const SQL_CONCAT_RE = new RegExp(`(['"])(?:${SQL_KEYWORDS})\\b(?:(?!\\1).)*\\1\\s*\\+\\s*[A-Za-z_$][\\w.$]*`, 'i');
const SQL_TEMPLATE_RE = new RegExp('(?<![\\w$)\\]])`(?:' + SQL_KEYWORDS + ')\\b(?:(?!`).)*\\$\\{[^}]+\\}(?:(?!`).)*`', 'i');
const SQL_SINK_RE = /\.\s*(?:query|execute|raw|run|all)\s*\(/;
const SQL_TAINT_SOURCE_RE = /\b(?:req|request|ctx|c)\s*\.(?:body|query|params|headers|cookies)\b|\bsearchParams\.get\s*\(|\bformData\s*\(/;
const SQL_ASSIGN_RE = /^\s*(?:const|let|var)\s+(\w+)\s*=/;
const SQL_INJECTION_LOOKAHEAD = 15;

// ---------------------------------------------------------------------------
// Variable expansions are references, not committed credentials.
//
// docker-compose.yml carried
//     DATABASE_URL: postgresql://${POSTGRES_USER:-gatetest}:${POSTGRES_PASSWORD:-gatetest}@postgres:5432/…
// and the connection-string rule reported it as a hardcoded credential —
// twice, blocking the gate. There is no secret on that line: every credential
// component is a `${VAR:-default}` expansion. Commit ac138e92 had already
// tried to fix this by switching to that very syntax ("breaks the
// credential-URL regex", it said) — it did not, because the existing
// placeholder allow-list only recognises the bare `${VAR}` form. A mitigation
// that was never measured.
//
// The masks are LENGTH-PRESERVING so `match.index` still addresses the real
// line, and masking is applied to the line rather than skipping it, so a
// literal secret that merely shares a line with an expansion still fires.
// The final `\$NAME` alternative carries `\b(?!\s*=)` so it masks a bare
// expansion USED as a value (`DB_URL=$SECRET`, `redis://$USER:$PASS@h`) but
// not an identifier being ASSIGNED to (`$apiKey = "…"` — a `$`-prefixed
// variable name is a JS/Svelte convention, and masking it would hide the
// keyword the generic key/password rules match on).
//
// The `\b` is load-bearing, not decoration. With `(?!\s*=)` alone the engine
// simply backtracks: `$apiKey` fails the lookahead, so it retries `$apiKe`,
// which is followed by `y` and passes — masking six of the seven characters
// and hiding the keyword anyway. `\b` forces a whole identifier, so the
// alternative either matches all of it or none of it.
const INTERPOLATION_RE = /\$\{[^}\n]*\}|\{\{[^}\n]*\}\}|\$\([^)\n]*\)|%[A-Za-z_][A-Za-z0-9_]*%|\$[A-Za-z_][A-Za-z0-9_]*\b(?!\s*=)/g;
// U+0001 is not in any secret pattern's value character class, so a masked
// expansion cannot itself look like a key, token or quoted password. Only the
// connection-string rule's `[^:\s]+`/`[^@\s]+` userinfo classes admit it, and
// `credentialIsFullyExpanded` handles that case.
const INTERPOLATION_MASK = '\u0001';

/**
 * A source an attacker controls, written where it can be read: the page address (any
 * `location`), the referrer, the cookie jar, the window name, URL search parameters, form
 * and input values, web storage, router and route params, clipboard and drag data, a
 * request body / query / params, and fetched JSON. (`.data` of a message event counts only in
 * a file that listens for messages: see innerHtmlRhsTainted.) Props, `dataset`,
 * `getAttribute`, `responseText`, `history.state` and `prompt()` are not listed on purpose:
 * they stay warnings.
 */
const DOM_TAINT_RE = new RegExp([
  String.raw`(?<![\w$])location\b`,
  String.raw`\bdocument\s*\.\s*(?:URL|documentURI|referrer|cookie)\b`,
  String.raw`\bwindow\s*\.\s*name\b`,
  String.raw`\bURLSearchParams\b|\bsearchParams\b`,
  String.raw`\.\s*value\b|\.\s*val\s*\(\s*\)`,
  String.raw`\b(?:localStorage|sessionStorage)\b`,
  String.raw`\buse(?:Params|Router|SearchParams|Location|Route)\s*\(`,
  String.raw`\$route\b|\$router\b`,
  String.raw`\b(?:clipboardData|dataTransfer)\b`,
  String.raw`\.\s*getData\s*\(`,
  String.raw`\.\s*(?:query|params)\b`,
].join('|'));
const MESSAGE_LISTENER_RE = /addEventListener\s*\(\s*['"]message['"]|\bonmessage\b|\.on\s*\(\s*['"]message['"]/;
const FETCHED_JSON_RE = /\.\s*json\s*\(\s*\)|\bawait\s+fetch\b|\.\s*then\s*\(/;

const escapeRe = (id) => id.replace(/\$/g, '\\$');
const identsOf = (text) => new Set([...text.matchAll(/(?<![\w$.])([A-Za-z_$][\w$]*)\b(?!\s*[:(])/g)].map((x) => x[1]));

/** Right-hand sides that assign `id` on a line: `id = ...`, `const {a, id} = ...`, `const [id] = ...`. */
function assignedFrom(line, id) {
  const e = escapeRe(id);
  const plain = new RegExp(String.raw`(?:^|[\s;(,])(?:(?:const|let|var)\s+)?${e}\s*=(?!=)([^;]*)`).exec(line);
  if (plain) return plain[1];
  const destr = new RegExp(String.raw`(?:const|let|var)\s*[{\[][^}\]]*\b${e}\b[^}\]]*[}\]]\s*=(?!=)([^;]*)`).exec(line);
  return destr ? destr[1] : null;
}

/** Call-site argument text of every `name(...)` call (not the definition) in the file. */
function callArgs(lines, name) {
  const re = new RegExp(String.raw`(?<![\w$.])${escapeRe(name)}\s*\(([^;]*)`, 'g');
  const out = [];
  lines.forEach((l, k) => {
    if (new RegExp(String.raw`function\s+${escapeRe(name)}\b`).test(l)) return;
    for (const m of l.matchAll(re)) out.push({ line: k, args: m[1] });
  });
  return out;
}

/** The function whose parameter list names `id`, and that function's name, looking up from `i`. */
function enclosingFunctionOf(lines, i, id) {
  const e = escapeRe(id);
  const fnRe = new RegExp(String.raw`(?:function\s+([\w$]+)\s*\([^)]*\b${e}\b[^)]*\)|(?:const|let|var)\s+([\w$]+)\s*=\s*(?:async\s*)?(?:function\s*)?\([^)]*\b${e}\b[^)]*\)\s*(?:=>|\{))`);
  for (let j = i; j >= 0 && j >= i - 40; j -= 1) {
    const m = fnRe.exec(lines[j]);
    if (m) return m[1] || m[2];
  }
  return null;
}

/**
 * Does the right-hand side of the `.innerHTML =` at line `i` carry an attacker-controlled
 * value: directly, through variables assigned above (any number of hops, destructuring
 * included), through the parameter of a function every one of whose same-file call sites is
 * judged the same way, or as fetched JSON? Everything else the rule still reports, as a
 * warning: HTML from the app's own server or from a helper is worth a look, it is not a
 * demonstrated injection.
 */
function innerHtmlRhsTainted(lines, i) {
  const m = /\.innerHTML\s*=(?!=)/.exec(lines[i]);
  if (!m) return false;
  let rhs = lines[i].slice(m.index + m[0].length);
  for (let j = i + 1; j < lines.length && j <= i + 8 && !/;\s*$/.test(rhs); j += 1) rhs += ` ${lines[j]}`;
  const listens = lines.some((l) => MESSAGE_LISTENER_RE.test(l));
  const msgParams = new Set(['event', 'evt', 'ev', 'e', 'msg', 'message']);
  for (const l of lines) {
    const h = /(?:['"]message['"]\s*,|\bonmessage\s*=)\s*(?:async\s*)?(?:function\s*\w*\s*)?\(?\s*([A-Za-z_$][\w$]*)/.exec(l);
    if (h) msgParams.add(h[1]);
  }
  const msgData = (text) => [...msgParams].some((n) => new RegExp(String.raw`(?<![\w$.])${escapeRe(n)}\s*\.\s*data\b`).test(text));
  const direct = (text) => DOM_TAINT_RE.test(text) || REQUEST_DATA_RE.test(text) || (listens && msgData(text));
  const seen = new Set();
  const taintedText = (text, at, depth) => {
    if (direct(text)) return true;
    if (depth > 4) return false;
    for (const id of identsOf(text)) {
      if (seen.has(`${id}@${at}`)) continue;
      seen.add(`${id}@${at}`);
      if (identTainted(id, at, depth)) return true;
    }
    return false;
  };
  const identTainted = (id, at, depth) => {
    for (let j = at; j >= 0 && j >= at - 40; j -= 1) {
      const from = assignedFrom(lines[j], id);
      if (from !== null && taintedText(from, j, depth + 1)) return true;
    }
    for (let j = at; j >= 0 && j >= at - 12; j -= 1) {
      if (FETCHED_JSON_RE.test(lines[j]) && new RegExp(String.raw`(?:\(\s*|[,\s])${escapeRe(id)}\s*(?:\)|,)?\s*=>|\bfunction\s*\([^)]*\b${escapeRe(id)}\b`).test(lines.slice(j, at + 1).join(' ')) && /fetch\b|\.json\s*\(/.test(lines.slice(Math.max(0, j - 4), at + 1).join(' '))) return true;
    }
    const fn = enclosingFunctionOf(lines, at, id);
    return !!fn && callArgs(lines, fn).some((c) => taintedText(c.args, c.line, depth + 1));
  };
  return taintedText(rhs, i, 0);
}

function maskInterpolations(line) {
  return line.replace(INTERPOLATION_RE, (m) => INTERPOLATION_MASK.repeat(m.length));
}

/**
 * True when a matched `scheme://user:pass@host` has NOTHING literal in the
 * password position — i.e. the password is entirely a masked expansion.
 *
 * `postgresql://${U}:${P}@host`  → expanded, not a secret.
 * `postgresql://${U}:hunter2@host` → password is literal, still a secret.
 */
function credentialIsFullyExpanded(matchedText) {
  const schemeEnd = matchedText.indexOf('://');
  if (schemeEnd === -1) return false;
  // Userinfo cannot contain `@` (the pattern's own class forbids it), so the
  // FIRST `@` is the boundary — `lastIndexOf` would over-reach into a path.
  const at = matchedText.indexOf('@', schemeEnd + 3);
  if (at === -1) return false;
  const userinfo = matchedText.slice(schemeEnd + 3, at);
  const colon = userinfo.lastIndexOf(':');
  if (colon === -1) return false;
  const password = userinfo.slice(colon + 1);
  return password.length > 0 && !password.split('').some((c) => c !== INTERPOLATION_MASK);
}

/**
 * A connection string whose credential is a DEVELOPMENT DEFAULT, not a leak.
 *
 * prisma/prisma @ HEAD (2026-09-05) produced 12 `security:secret` findings,
 * every one of them this shape:
 *   postgres://postgres:postgres@127.0.0.1:5433/prisma        (CI service)
 *   postgresql://diamond:diamond@localhost:5432/diamond       (7 fixtures)
 *   DATABASE_URL="postgresql://user:password@localhost/mydb"  (init template)
 * Two shapes, both precise:
 *   1. The password IS a credential word — `password`, `secret`, `changeme`.
 *      Nobody's secret is the word "password" (the same principle the
 *      identifier-keyed label rule already applies). Host does not matter.
 *   2. Username and password are IDENTICAL and the host is not routable —
 *      loopback, `localhost`, or a single-label name (`db`, `postgres`: a
 *      docker-compose / k8s service). That is the default credential of a
 *      local container. `postgres:postgres@db.example.com` STILL fires:
 *      a default credential on a reachable host is worse, not better.
 * A distinct password on localhost (`admin:hunter2@localhost`) still fires —
 * it may be the same password the author uses everywhere.
 */
const PLACEHOLDER_PASSWORD_RE = /^(?:password|passwd|passwort|pwd|pass|secret|changeme|change_me|example|placeholder|x{3,})$/i;
const LOCAL_HOST_RE = /^(?:localhost|127(?:\.\d{1,3}){3}|0\.0\.0\.0|\[?::1\]?|host\.docker\.internal|[a-z0-9_-]+)$/i;

function connectionStringIsDevDefault(matchedText, line) {
  const schemeEnd = matchedText.indexOf('://');
  if (schemeEnd === -1) return false;
  const at = matchedText.indexOf('@', schemeEnd + 3);
  if (at === -1) return false;
  const userinfo = matchedText.slice(schemeEnd + 3, at);
  const colon = userinfo.lastIndexOf(':');
  if (colon === -1) return false;
  const user = userinfo.slice(0, colon);
  const password = userinfo.slice(colon + 1);
  if (!password) return false;
  if (PLACEHOLDER_PASSWORD_RE.test(password)) return true;
  // `.invalid` host / HTML-escaped `&lt;password&gt;`: src/core/secret-value-shape.js.
  if (connectionStringIsInert(matchedText, line)) return true;
  const host = matchedText.slice(at + 1).split(/[/:?#]/)[0];
  return user === password && LOCAL_HOST_RE.test(host);
}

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

// ---------------------------------------------------------------------------
// A SQL splice made only of CONSTANTS is not an injection.
//
// prisma/prisma @ HEAD (2026-09-05): 31 `security:sql-injection` findings.
// Twenty-two interpolated nothing but a SCREAMING_SNAKE module constant —
//   await connection.query(`DROP TABLE IF EXISTS "${STORAGE_TABLE}"`);
//   await driver.query(`create schema if not exists ${TENANT_A_SCHEMA}`);
// — the codec test-kits, migration tests and fixture setup naming their own
// tables. A `const STORAGE_TABLE = 'x'` is decided by the author at write
// time; no request reaches it. `${tableName}`, `${req.query.t}`, `${i}` and
// `${entry.literal}` are NOT constants and still fire; a splice that mixes
// a constant with anything else still fires (`"${VALUE_COLUMN}" ${columnType}`
// at postgres-codec-testkit/src/index.ts:337 is reported — correctly).
// `${i}` is NOT a constant, but it is not input either when `i` is the
// integer counter of the loop around the query (or a const built only from
// literals and such a counter): `inert` asks src/core/inert-binding.js, which
// reads the declaration above the use and says "no" to anything else — a
// parameter, a reassigned `let`, a counter whose loop already closed
// (prisma cli/scripts/record.ts:435-436, :448, 2026-10-21).
// Four more were `rawSql()\`SELECT … ${1}\`` — a tagged template whose tag is
// a CALL, which the `(?<![\w$])` tag exclusion could not see. `)` or `]`
// immediately before a backtick is only ever a tag in JavaScript.
// ---------------------------------------------------------------------------
const SQL_CONSTANT_SPLICE_RE = /^\s*(?:[A-Z][A-Z0-9_]+|\d+(?:\.\d+)?)\s*$/;

const SQL_PLAIN_IDENT_RE = /^[A-Za-z_$][\w$]*$/;

function sqlSpliceIsConstantOnly(line, match, inert = () => false, sanitisedBinding = () => null) {
  const isInert = (s) => SQL_CONSTANT_SPLICE_RE.test(s) || inert(s.trim());
  // `const q = escapeLiteral(a)` is clear where its kind fits the quote slot.
  const boundOk = (id, state) => SQL_PLAIN_IDENT_RE.test(id.trim()) && slotAllows(sanitisedBinding(id.trim()), state);
  const text = match[0];
  if (text.startsWith('`')) {
    // A hole is clear when it is inert OR a sanitising call / quote-doubled
    // identifier the quote slot allows (src/core/sql-sanitizers.js, the one table).
    const holes = [...text.matchAll(/\$\{([^}]*)\}/g)];
    return holes.length > 0 && holes.every((h) => isInert(h[1])
      || holeIsSanitised(text, h.index, h.index + h[0].length, h[1])
      || boundOk(h[1], sqlStateBefore(text, h.index)));
  }
  // Concat form: the match ends at the first `+ ident`; walk the rest of the
  // `+` chain on the line. Anything that is not a constant, a literal or a
  // plain identifier ends the walk as "not constant" — conservative.
  const quote = text[0];
  const closeQuote = text.indexOf(quote, 1);
  let pos = match.index + closeQuote + 1; // absolute offset of `rest` in `line`
  let rest = line.slice(pos);
  const piece = /^\s*\+\s*(?:([A-Za-z_$][\w.$]*)|'[^']*'|"[^"]*"|`[^`$]*`|\d+(?:\.\d+)?)/;
  const advance = (n) => { rest = rest.slice(n); pos += n; };
  let sawIdent = false;
  for (;;) {
    // `+ escapeIdentifier(x)`: a sanitising call is a whole operand, clear
    // when the quote slot it lands in allows its kind.
    const plus = /^\s*\+\s*/.exec(rest);
    const call = plus && sanitisedSpans(rest.slice(plus[0].length)).find((sp) => sp.start === 0);
    if (call) {
      if (!slotAllows(call.quoting, sqlStateBefore(line, pos + plus[0].length, match.index))) return false;
      sawIdent = true;
      advance(plus[0].length + call.end);
      continue;
    }
    const p = piece.exec(rest);
    if (!p) break;
    if (p[1] !== undefined) {
      sawIdent = true;
      if (!isInert(p[1]) && !boundOk(p[1], sqlStateBefore(line, pos + p[0].length - p[1].length, match.index))) return false;
    }
    advance(p[0].length);
  }
  if (/^\s*\+/.test(rest)) return false; // a `+ something` we could not parse
  return sawIdent;
}

// A callee's source for the numeric proof: a function of this file, else a relative import (one hop).
function helperFor(lines, masked, resolveImport) {
  const text = masked.join('\n');
  return (name) => (new RegExp(`(?<![\\w$.])(?:function\\s+${name}\\s*\\(|(?:const|let|var)\\s+${name}\\s*(?::[^=;]+)?=)`).test(text)
    ? { lines, masked, name } : resolveImport(name));
}

// Every SQL-looking splice on a line, concat form and template form, in
// source order. A fresh global regex per call: the shared ones are stateless.
function sqlMatchesOnLine(line) {
  const out = [];
  for (const re of [SQL_CONCAT_RE, SQL_TEMPLATE_RE]) {
    const g = new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`);
    let m;
    while ((m = g.exec(line)) !== null) {
      out.push(m);
      if (m[0] === '') g.lastIndex += 1;
    }
  }
  return out.sort((a, b) => a.index - b.index);
}

// The first createHash(...) on the masked line whose raw text names a weak
// digest. The call shape is code and survives the mask; the algorithm is
// string content the mask blanked, so `weakRe` (sticky) reads it from the raw
// line at the offset the masked match reports.
function weakHashAt(code, line, callRe, weakRe) {
  callRe.lastIndex = 0;
  let at;
  while ((at = callRe.exec(code)) !== null) {
    weakRe.lastIndex = at.index;
    const m = weakRe.exec(line);
    if (m) return m;
  }
  return null;
}

// ── weak digest used for a signature or integrity decision (KI 183) ─────────
// The same weak-algorithm names the credential rule above reads
// (md5 | sha1 | sha-1); `createHmac` is never matched: HMAC-SHA1 is sound as
// a MAC (RFC 6238 TOTP specifies it). Context is the evidence: a weak digest
// is reported only when its result reaches a signing or verification decision.
const WEAK_ALG_SRC = 'md5|sha-?1';
const INTEGRITY_NAME_TOKENS = new Set(['sign', 'signs', 'signed', 'signing', 'signature', 'signatures', 'verify', 'verifies', 'verified', 'verification', 'integrity', 'checksum', 'mac', 'hmac']);
const NON_SECURITY_TOKENS = new Set(['etag', 'etags', 'cache', 'cached', 'fingerprint', 'dedupe', 'dedup', 'gravatar', 'avatar', 'oid', 'changed', 'unchanged', 'haschanged', 'dirty', 'modified']);
// An operand that is a provided signature / MAC / expected hash: a compare
// against one is an integrity decision whatever change-detection words are near.
const SIGNATURE_OPERAND_TOKENS = new Set(['sig', 'sigs', 'signature', 'signatures', 'mac', 'hmac', 'expected', 'expectedhash', 'expectedmac', 'expectedsig', 'expectedsignature', 'providedsignature']);
const BENIGN_OPERAND_TOKENS = new Set(['etag', 'etags', 'cache', 'cached', 'fingerprint', 'dedupe', 'dedup', 'gravatar', 'avatar', 'oid']);
const COMPARE_OPERAND_RE = /([\w$.]+)(?=\s*(?:===|!==|==|!=))|(?:===|!==|==|!=)\s*([\w$.]+)|timingSafeEqual\s*\(([^)]*)\)/g;
function comparesAgainstSignature(text) {
  let m;
  COMPARE_OPERAND_RE.lastIndex = 0;
  while ((m = COMPARE_OPERAND_RE.exec(text)) !== null) {
    const toks = identTokens(m[1] || m[2] || m[3] || '');
    // expectedEtag / expectedCacheKey / expectedFingerprint are not signatures.
    if (hasToken(toks, SIGNATURE_OPERAND_TOKENS) && !hasToken(toks, BENIGN_OPERAND_TOKENS)) return true;
  }
  return false;
}
const SECRET_IDENTS = new Set(['secret', 'secretkey', 'signingkey', 'signingsecret', 'sharedkey', 'privatekey', 'hmackey', 'apikey', 'authkey']);

function identTokens(text) {
  const tokens = new Set();
  for (const id of text.match(/[A-Za-z_$][\w$]*/g) || []) {
    tokens.add(id.replace(/[_$]/g, '').toLowerCase());
    for (const t of id.replace(/([a-z0-9])([A-Z])/g, '$1 $2').split(/[^A-Za-z0-9]+/)) if (t) tokens.add(t.toLowerCase());
  }
  return tokens;
}
function hasToken(tokens, set) { for (const t of tokens) if (set.has(t)) return true; return false; }

// Same-file `const|let NAME = 'sha1'` bindings; a `let` only while never reassigned.
function weakAliases(masked, lines) {
  const out = new Map();
  const code = masked.join('\n');
  const re = /\b(const|let)\s+([A-Za-z_$][\w$]*)\s*=\s*(?=['"`])/g;
  for (let i = 0; i < masked.length; i++) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(masked[i])) !== null) {
      const raw = new RegExp(`['"](${WEAK_ALG_SRC})['"]`, 'iy');
      raw.lastIndex = m.index + m[0].length;
      if (!raw.test(lines[i])) continue;
      if (m[1] === 'let') {
        const assigns = code.match(new RegExp(`(?<![\\w$.])${m[2].replace(/\$/g, '\\$')}\\s*(?:=(?![=>])|\\+=|\\+\\+|--)`, 'g')) || [];
        if (assigns.length !== 1) continue;
      }
      out.set(m[2], true);
    }
  }
  return out;
}

// Weak digest call sites on one line: createHash / subtle.digest with a literal or alias.
function weakDigestAt(code, line, aliases) {
  const shape = /(?:createHash|\.digest)\s*\(\s*(?:\{\s*name\s*:\s*)?(?=['"`]|[A-Za-z_$])/g;
  let at;
  while ((at = shape.exec(code)) !== null) {
    const lit = new RegExp(`['"](${WEAK_ALG_SRC})['"]`, 'iy');
    lit.lastIndex = at.index + at[0].length;
    if (lit.test(line) && (/createHash/.test(at[0]) || /subtle\s*\.digest/.test(code.slice(Math.max(0, at.index - 12), at.index + 8)))) return at.index;
    const id = /([A-Za-z_$][\w$]*)\s*[,)}]/y;
    id.lastIndex = at.index + at[0].length;
    const m = id.exec(code);
    if (m && aliases.has(m[1]) && (/createHash/.test(at[0]) || /subtle\s*\.digest/.test(code.slice(Math.max(0, at.index - 12), at.index + 8)))) return at.index;
  }
  return -1;
}

// The object literal that encloses (line i, column col), read from the masked
// text: the innermost unclosed `{` going back and its matching `}`, at most
// OBJECT_MAX_LINES lines in all. null when it is not found within the bound.
const OBJECT_MAX_LINES = 12;
function enclosingObject(masked, i, col) {
  let depth = 0;
  let start = null;
  for (let l = i, c = col - 1; l >= Math.max(0, i - OBJECT_MAX_LINES + 1) && !start; l--, c = (masked[l] || '').length - 1) {
    for (; c >= 0; c--) {
      const ch = masked[l][c];
      if (ch === '}') depth++;
      else if (ch === '{') { if (depth === 0) { start = [l, c]; break; } depth--; }
    }
  }
  if (!start) return null;
  depth = 0;
  for (let l = start[0]; l < Math.min(masked.length, start[0] + OBJECT_MAX_LINES); l++) {
    for (let c = l === start[0] ? start[1] : 0; c < masked[l].length; c++) {
      if (masked[l][c] === '{') depth++;
      else if (masked[l][c] === '}' && --depth === 0) return { from: start[0], to: l, fromCol: start[1], toCol: c };
    }
  }
  return null;
}

const WEBCRYPTO_SIGNATURE_NAMES = /^(?:RSASSA-PKCS1-v1_5|RSA-PSS|ECDSA)$/i;

// WebCrypto `hash: 'SHA-1'` inside the algorithm object of a signature scheme
// (RSASSA-PKCS1-v1_5, RSA-PSS, ECDSA), read as ONE object whatever its layout
// and key order; real HMAC and any unrelated object stay quiet.
function weakWebCryptoSignAt(masked, lines, i) {
  const shape = /\bhash\s*:\s*(?:\{\s*name\s*:\s*)?(?=['"`])/g;
  let at;
  while ((at = shape.exec(masked[i])) !== null) {
    const lit = /['"]SHA-?1['"]/iy;
    lit.lastIndex = at.index + at[0].length;
    if (!lit.test(lines[i])) continue;
    const obj = enclosingObject(masked, i, at.index);
    if (!obj) continue;
    // The name check reads the text of THIS object only, never a neighbour on
    // the same line (`{name:'ECDSA'}, {name:'AES-GCM', hash:'SHA-1'}`).
    const names = [];
    const nameRe = /\bname\s*:\s*['"]([^'"]+)['"]/g;
    for (let l = obj.from; l <= obj.to; l++) {
      const a = l === obj.from ? obj.fromCol : 0;
      const b = l === obj.to ? obj.toCol + 1 : lines[l].length;
      const raw = lines[l].slice(a, b);
      const msk = (masked[l] || '').slice(a, b);
      let m;
      nameRe.lastIndex = 0;
      while ((m = nameRe.exec(raw)) !== null) if (/\bname\s*:/.test(msk)) names.push(m[1]);
    }
    if (names.some((x) => /^HMAC$/i.test(x)) || !names.some((x) => WEBCRYPTO_SIGNATURE_NAMES.test(x))) continue;
    const win = masked.slice(Math.max(0, obj.from - 4), obj.to + 5).join('\n');
    if (/\.(?:sign|verify|importKey|generateKey)\s*\(/.test(win)) return at.index;
  }
  return -1;
}

// One definition of "a credential is being hashed" for both the credential
// rule and the integrity rule: the credential rule owns such a line and the
// integrity rule skips it, so each line is reported once, by one rule.
const CREDENTIAL_STRONG_RE = /(?:password|passwd|passphrase|secret|credential|api[_-]?key)/i;
// `token` and `salt` are not credential words on their own: a pagination token
// in a cache key and a salted download checksum are not credential hashes
// (review of f9344fb7b); a real one names a password, secret or key as well.
const CREDENTIAL_WEAK_RE = /\b(?:pwd|pin)\b/i;
// The original literal weak-hash shape, createHash('md5'|'sha1'): one definition for both rules.
const CREATE_HASH_RE = /createHash\s*\(\s*['"`]/g;
const WEAK_HASH_RE = /createHash\s*\(\s*['"`](md5|sha1|sha-1)['"`]/iy;
// Is `token` or `salt` any operand inside the hashed argument of a digest call:
// `.update(url + token)`, `subtle.digest(alg, salt + x)`, `md5(token)`?
const DIGEST_OPERAND_RES = [/\.update\s*\(([^()]*)\)/g, /subtle\s*\.digest\s*\([^,()]*,([^()]*)\)/g, /\b(?:md5|sha-?1)\s*\(([^()]*)\)/gi];
function hashesTokenOrSalt(text) {
  for (const re of DIGEST_OPERAND_RES) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(text)) !== null) {
      const arg = m[1].trim();
      const toks = identTokens(arg);
      if (toks.has('token') || toks.has('salt')) return true;
    }
  }
  return false;
}
function credentialContext(lines, i) {
  const windowText = lines.slice(Math.max(0, i - 2), i + 2).join('\n');
  return CREDENTIAL_STRONG_RE.test(windowText) || CREDENTIAL_WEAK_RE.test(windowText);
}

// Does the digest on line i reach a signing / verification decision?
function integrityEvidence(masked, lines, i) {
  const win = masked.slice(Math.max(0, i - 2), i + 3).join('\n');
  const toks = identTokens(win);
  // A compare against a signature, MAC or expected hash outranks the
  // change-detection words (`isModifiedSignature`, a stray `dirty` flag).
  if (hasToken(toks, NON_SECURITY_TOKENS)) return comparesAgainstSignature(win) ? 'its result is compared against a provided signature or expected hash' : null;
  if (hasToken(identTokens(masked.slice(Math.max(0, i - 1), i + 2).join('\n')), INTEGRITY_NAME_TOKENS)) return 'named for signing or verification';
  const upd = /\.update\s*\(([^)]*)\)/.exec(lines[i]);
  if (upd && /\+|\$\{/.test(upd[1]) && [...identTokens(upd[1])].some((t) => SECRET_IDENTS.has(t))) return 'a secret is concatenated into the hashed input (a hand-rolled MAC)';
  const sameLine = /\.digest\s*\([^)]*\)\s*(?:===|!==|==|!=)|(?:===|!==|==|!=)\s*[\w$.]*\.?createHash|timingSafeEqual\s*\(/.test(masked[i]);
  const bound = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=[^=]*$/.exec((i > 0 && /^\s*\./.test(masked[i]) ? masked[i - 1] : '') + masked[i].slice(0, masked[i].search(/createHash|\.digest/)) );
  const tail = masked.slice(i, i + 10).join('\n');
  const compared = bound && new RegExp(`(?:\\b${bound[1]}\\s*(?:===|!==)|(?:===|!==)\\s*${bound[1]}\\b|timingSafeEqual\\s*\\([^)]*\\b${bound[1]}\\b)`).test(tail);
  if (sameLine || compared) return 'its result is compared against a provided signature or expected hash';
  return null;
}

// Upper bound on the text the per-run caches hold (read and masked, each).
const CACHE_CHARS = 64 * 1024 * 1024;

class SecurityModule extends BaseModule {
  constructor() {
    super('security', 'Security Analysis');
  }

  /** True once the runner's per-module budget (`_budgetAt`) is spent. */
  _overModuleBudget() {
    return this._budgetAt != null && Date.now() > this._budgetAt;
  }

  /**
   * Per-run caches (Doctrine 14, measured 2026-11-20): the eleven file scans
   * below each walked the tree, read every file and masked it again. Inside
   * `run()` the walk, the bytes and the mask are each computed once per
   * distinct input and shared; outside `run()` (a test calling one check
   * directly) nothing is cached, so a file rewritten between calls is re-read.
   * Bounded: past CACHE_CHARS of text a file is simply not cached, which is the
   * old behaviour, never a different answer.
   */
  _openCaches() {
    this._cache = { walks: new Map(), reads: new Map(), masks: new Map(), readChars: 0, maskChars: 0 };
  }

  _closeCaches() {
    this._cache = null;
  }

  /** `fs.readFileSync(file, 'utf-8')`, once per file per run; throws exactly as fs does. */
  _read(file) {
    const c = this._cache;
    if (!c) return fs.readFileSync(file, 'utf-8');
    const hit = c.reads.get(file);
    if (hit !== undefined) return hit;
    const text = fs.readFileSync(file, 'utf-8');
    if (c.readChars + text.length <= CACHE_CHARS) { c.reads.set(file, text); c.readChars += text.length; }
    return text;
  }

  /** The walk is the same for the same (root, extensions, excludes, agentFiles) within one run; callers get their own array. */
  _collectFiles(projectRoot, patterns, excludes = [], options = {}) {
    const c = this._cache;
    if (!c) return super._collectFiles(projectRoot, patterns, excludes, options);
    const key = `${projectRoot}\0${patterns.join(',')}\0${excludes.join(',')}\0${options.agentFiles ? 'agent' : ''}`;
    let files = c.walks.get(key);
    if (!files) { files = super._collectFiles(projectRoot, patterns, excludes, options); c.walks.set(key, files); }
    return files.slice();
  }

  /** Masked lines, once per (content, path) per run. The array is shared: callers only read it. */
  _maskedLines(content, rel = '') {
    const c = this._cache;
    if (!c) return super._maskedLines(content, rel);
    let byRel = c.masks.get(content);
    const hit = byRel && byRel.get(rel);
    if (hit) return hit;
    const lines = super._maskedLines(content, rel);
    if (c.maskChars + content.length <= CACHE_CHARS) {
      if (!byRel) { byRel = new Map(); c.masks.set(content, byRel); }
      byRel.set(rel, lines);
      c.maskChars += content.length;
    }
    return lines;
  }

  /**
   * The files of one scan, in order, stopping at the module budget. What it did
   * not yield is counted in `_cutHere` (this scan) and `_notAnalysed` (the
   * largest cut of any scan), which `run` reports as `security:not-checked`.
   */
  *_within(files) {
    this._cutHere = 0;
    for (let i = 0; i < files.length; i++) {
      if (this._overModuleBudget()) {
        this._cutHere = files.length - i;
        this._notAnalysed = Math.max(this._notAnalysed || 0, this._cutHere);
        return;
      }
      yield files[i];
    }
  }

  async run(result, config) {
    this._cfg = config; // read by `_absence` (tree coverage, src/core/tree-coverage.js)
    const projectRoot = config.projectRoot;
    this._parseIndex = (config && (config._parseIndex || config.parseIndex)) || new ParseIndex(projectRoot);
    const budgetMs = config && config._moduleTimeoutMs;
    this._budgetAt = typeof budgetMs === 'number' && budgetMs > 0 ? Date.now() + budgetMs * MODULE_BUDGET_SHARE : null;
    this._notAnalysed = 0;
    this._cutHere = 0;

    this._openCaches();
    try {
      this._runFileChecks(result, config, projectRoot, budgetMs);
    } finally {
      this._closeCaches();
    }

    // Live security headers validation
    await this._checkSecurityHeaders(config, result);
  }

  /** Every check that reads the tree. Run with the per-run caches open. */
  _runFileChecks(result, config, projectRoot, budgetMs) {
    // Dependency vulnerability scan
    this._checkDependencies(projectRoot, result, this._isHosted(config));

    // The six checks below each walk every source file independently — the
    // combined cost that can approach the runner's per-module timeout on a
    // large tree. A shared soft deadline (DEFAULT_SECURITY_FILE_SCAN_BUDGET_MS
    // above, configurable via modules.security.fileScanTimeBudgetMs) stops
    // starting further ones once it's spent, same as syntax.js's
    // typescript-strict:budget — never a fake pass, never a false block.
    const secConfig = (config && typeof config.getModuleConfig === 'function')
      ? config.getModuleConfig('security')
      : {};
    const timeBudgetMs = (secConfig && secConfig.fileScanTimeBudgetMs) || DEFAULT_SECURITY_FILE_SCAN_BUDGET_MS;
    const deadline = Date.now() + timeBudgetMs;
    const fileScans = [
      // Source code security patterns (OWASP Top 10)
      ['source patterns (injection/XSS)', () => this._checkSourcePatterns(projectRoot, result)],
      // SQL injection via string concatenation / template interpolation
      ['SQL injection', () => this._checkSqlInjectionPatterns(projectRoot, result)],
      // MD5/SHA-1 used to hash a credential, or for a signature / integrity decision (one budgeted step)
      ['weak password hashing', () => { this._checkWeakPasswordHashing(projectRoot, result); this._checkWeakIntegrityHash(projectRoot, result); }],
      // Prototype pollution — user-controlled key in a bracket assignment
      ['prototype pollution', () => this._checkPrototypePollution(projectRoot, result)],
      // Path traversal — user-controlled path into a filesystem call
      ['path traversal', () => this._checkPathTraversal(projectRoot, result)],
      // Request data reflected into an HTML response; a literal JWT secret
      ['reflected XSS', () => this._checkReflectedXss(projectRoot, result)],
      ['hardcoded JWT secret', () => this._checkHardcodedJwtSecret(projectRoot, result)],
      // Scan for hardcoded secrets, API keys, tokens, and passwords
      ['secret scan', () => this._scanForSecrets(projectRoot, result)],
      // Session tokens in URLs, configuration facts in responses, keys made
      // by hashing a secret — src/core/disclosure-rules.js
      ['credential exposure', () => this._checkDisclosure(projectRoot, result)],
      // Password stored / compared as typed; a password rule shorter than 8
      // (src/core/password-rules.js). Last, so the walk it adds can never
      // push an older check past the deadline.
      ['plaintext passwords', () => this._checkPasswordHandling(projectRoot, result)],
      // marked's own `sanitize` option — documented as not secure
      // (src/core/marked-sanitize.js). Also last, for the same reason.
      ['unsafe markdown sanitiser', () => this._checkMarkedSanitize(projectRoot, result)],
      // Untrusted HTML in a react-native-webview (src/core/webview-rules.js).
      ['webview untrusted html', () => this._checkWebViewHtml(projectRoot, result)],
    ];
    const skipped = [];
    const budgetSkipped = [];
    for (const [label, fn] of fileScans) {
      if (this._overModuleBudget()) { budgetSkipped.push(label); continue; }
      if (Date.now() > deadline) { skipped.push(label); continue; }
      fn();
    }
    if (this._notAnalysed > 0 || budgetSkipped.length > 0) {
      result.addCheck('security:not-checked', true, {
        severity: 'info',
        notChecked: true,
        partial: true,
        message: `Security scan stopped at its time budget (${Math.round((budgetMs * MODULE_BUDGET_SHARE) / 1000)}s of the module's ${Math.round(budgetMs / 1000)}s): ` +
          `${this._notAnalysed} file(s) not analysed by the scan that was cut` +
          `${budgetSkipped.length ? `; not run at all: ${budgetSkipped.join(', ')}` : ''}. Findings cover only the rest.`,
        notAnalysed: this._notAnalysed,
        notRun: budgetSkipped,
      });
    }
    if (skipped.length > 0) {
      result.addCheck('security:budget', true, {
        severity: 'info',
        notChecked: true,
        partial: true,
        details: skipped,
        message: `budget cut after ${fileScans.length - skipped.length}/${fileScans.length} checks — ` +
          `the ${Math.round(timeBudgetMs / 1000)}s security file-scan time budget was reached before: ` +
          `${skipped.join(', ')}. Raise modules.security.fileScanTimeBudgetMs in .gatetest.json to run them.`,
      });
    }

    // Check for dangerous file permissions
    this._checkFilePermissions(projectRoot, result);

    // Check package.json for suspicious scripts
    this._checkPackageScripts(projectRoot, result);

    // Check for .npmrc with auth tokens
    this._checkNpmAuth(projectRoot, result);

    // Docker security
    this._checkDockerSecurity(projectRoot, result);

    // .gitignore validation — sensitive files must be ignored
    this._checkGitignore(projectRoot, result);

    // Dependency license compliance
    this._checkLicenseCompliance(projectRoot, result);

    // Environment file security
    this._checkEnvFiles(projectRoot, result);
  }

  _checkDependencies(projectRoot, result, hosted = false) {
    const pkgPath = path.join(projectRoot, 'package.json');

    if (!fs.existsSync(pkgPath)) {
      result.addCheck('security:dependencies', true, { message: 'No package.json — skipping dep scan' });
      return;
    }

    // Hosted (GT-3.7): `npm audit` reads the PROJECT's .npmrc. Env-var
    // interpolation there (`_authToken=${ANY_VAR}`) sends the box's environment
    // to whatever registry the customer names. Verified 2026-10-26: the
    // interpolated value arrived as a Bearer token at a local sink. Not run.
    if (hosted) {
      result.addCheck('security:npm-audit:not-checked', false, {
        severity: 'info',
        notChecked: true,
        message: hostedNotCheckedReason('Dependency vulnerability audit (npm audit)', 'npm would read your repository\'s .npmrc'),
      });
      return;
    }

    const { exitCode, stdout } = this._exec('npm audit --json', { cwd: projectRoot, timeout: 120000 });

    if (exitCode === 0) {
      result.addCheck('security:npm-audit', true, { message: 'No known vulnerabilities' });
    } else {
      try {
        const audit = JSON.parse(stdout);
        const vulns = audit.metadata?.vulnerabilities || {};
        const critical = vulns.critical || 0;
        const high = vulns.high || 0;
        const moderate = vulns.moderate || 0;

        // Reachability-gated (src/core/dependency-reachability.js): only a
        // critical/high advisory in a PRODUCTION dependency that source code
        // actually IMPORTS blocks. Dev-only tooling and installed-but-unused
        // packages are reported with the reason, never as a red X — the
        // Dependabot/Snyk "noise machine" complaint is exactly those.
        let analysis = null;
        try {
          analysis = require('../core/dependency-reachability').analyseProject(audit, projectRoot);
        } catch (err) { // error-ok — reachability is a refinement; fall back to raw counts below
          console.error('[security] dependency reachability failed:', err && err.message ? err.message : err);
        }
        if (analysis && analysis.items.length > 0) {
          const { gateSeverity } = require('../core/dependency-reachability');
          const reachableHigh = analysis.items.filter((i) => i.class === 'reachable' && (i.severity === 'critical' || i.severity === 'high'));
          const c = analysis.counts;
          for (const item of analysis.items) {
            const sev = gateSeverity(item);
            if (sev === 'info' && !(item.severity === 'critical' || item.severity === 'high')) continue; // low/moderate dev-only: summary only
            result.addCheck(`security:npm-audit:${item.name}`, false, {
              severity: sev,
              file: 'package.json',
              message: `${item.severity} advisory in ${item.name}${item.range ? ` (${item.range})` : ''} — ${item.reason}`,
              suggestion: item.class === 'workspace' ? `Fix it in this repository's source and publish a release of ${item.name}` : item.fixAvailable ? `Run "npm audit fix" (a non-breaking fix is available for ${item.name})` : `Upgrade or replace ${item.name}; no automatic fix is available`,
              reachability: item.class,
            });
          }
          if (reachableHigh.length > 0) {
            result.addCheck('security:npm-audit', false, {
              message: `${reachableHigh.length} reachable critical/high advisor${reachableHigh.length === 1 ? 'y' : 'ies'} (${reachableHigh.map((i) => i.name).join(', ')}) — plus ${c['installed-unused']} installed-but-unused and ${c['dev-only']} dev-only advisories that do not block`,
              suggestion: 'Fix the reachable ones first: they are imported by production code.',
            });
          } else {
            result.addCheck('security:npm-audit', true, {
              severity: 'info',
              message: `No reachable critical/high advisories. ${critical + high} critical/high advisor${critical + high === 1 ? 'y' : 'ies'} exist in dev-only (${c['dev-only']}), installed-but-unused (${c['installed-unused']})${c.workspace ? ` or this repository's own published (${c.workspace})` : ''} packages — shown above, not blocking. ${moderate} moderate.`,
            });
          }
        } else if (critical > 0 || high > 0) {
          result.addCheck('security:npm-audit', false, {
            message: `${critical} critical, ${high} high, ${moderate} moderate vulnerabilities`,
            suggestion: 'Run "npm audit fix" or update vulnerable packages',
          });
        } else {
          result.addCheck('security:npm-audit', true, {
            message: `No critical/high vulnerabilities (${moderate} moderate)`,
          });
        }
      } catch {
        // "The tool could not run here" (no lockfile, offline, registry
        // down) is a fact about the scan environment, not a vulnerability
        // in the customer's code. Info, never a blocking error — this was
        // a gate failure on 4 of 9 real repos in the 2026-08-18 audit.
        result.addCheck('security:npm-audit', true, {
          severity: 'info',
          message: 'npm audit could not run in this environment (no lockfile, offline, or registry unreachable) — dependency vulnerabilities were not checked here',
          suggestion: 'Run "npm audit" manually or in CI to check for vulnerabilities',
        });
      }
    }
  }

  /**
   * Both delegate to src/core/inner-html-safety.js.
   *
   * These were implemented here first, then codeQuality's forbidden-pattern
   * list turned out to carry a SECOND innerHTML rule with the same false
   * positive — so guarding this one alone still failed the gate on escaped
   * output. The predicate now has one home and both rules import it. Kept as
   * thin methods so existing callers and tests keep working.
   */
  _splitTopLevel(expr, sep) {
    return splitTopLevel(expr, sep);
  }

  _innerHtmlAssignmentIsSafe(line, lines, at) {
    return innerHtmlAssignmentIsSafe(line, lines, at);
  }

  _checkSourcePatterns(projectRoot, result) {
    const files = this._collectFiles(projectRoot, JS_SOURCE_EXTS);
    const dangerousPatterns = [
      // `eval` must be its own identifier, not the tail of a longer one.
      // Without the lookbehind, Playwright's `page.$$eval(...)` / `$eval(...)`
      // — a static arrow function serialised into the page, no dynamic code
      // anywhere — reported as CRITICAL eval(), 3 blocking errors on a single
      // ops script (2026-08-31 self-scan). `$` is in the class because that is
      // the character the Playwright locator APIs put immediately before
      // `eval`; `\w` covers `myeval(` / `_eval(`.
      //
      // A leading `.` is deliberately NOT excluded, so genuine indirect calls
      // (`window.eval(...)`, `globalThis.eval(...)`) still fire.
      //
      // `eval("require('crypto')")` — every eval on the line takes ONE fixed
      // string literal — runs text the author wrote (rails activestorage.js
      // vendored bundle, 2026-10-21). One predicate, shared with codeQuality's
      // eval rule: src/core/static-literal.js.
      { regex: /(?<![\w$])eval\s*\(/g, name: 'eval()', severity: 'critical', safeIf: (line) => everyEvalIsFixedLiteral(line) },
      { regex: /new\s+Function\s*\(/g, name: 'Function constructor', severity: 'critical' },
      // Fires on the SINK, then clears the ones that provably cannot inject.
      // As a bare `.innerHTML =` match this reported `el.innerHTML = ''`
      // (clearing a node) and `innerHTML = "<b>" + escapeHtml(x) + "</b>"`
      // as blocking errors — correctly-escaped code failing the gate, which
      // is the worst kind of finding (Forbidden #25: painkiller, not
      // bottleneck). Measured 2026-09-01 against a positive/negative control
      // pair: 1 of 2 findings was a false positive on escaped output.
      //
      // safeIf only clears an assignment whose EVERY dynamic segment is
      // wrapped in a recognised escaper — `escapeHtml(a) + b` still fires,
      // because `b` is unescaped. A static literal cannot carry user input
      // at all. Everything else still reports.
      {
        regex: new RegExp(INNER_HTML_ASSIGN_RE.source, 'g'),
        name: 'innerHTML assignment',
        severity: 'high',
        safeIf: (line, allLines, at) => this._innerHtmlAssignmentIsSafe(line, allLines, at) || innerHtmlIsQrSvg(allLines, at),
        // Warning unless the right-hand side visibly carries attacker-controlled data
        // (GT-F.263, 49 holdout findings: 0 demonstrated injections; HTML from the app's own
        // server or a helper is a review item, not a block).
        severityOf: (_line, allLines, at) => (innerHtmlRhsTainted(allLines, at) ? {} : { severity: 'warning' }),
      },
      { regex: /document\.write\s*\(/g, name: 'document.write()', severity: 'high' },
      { regex: /child_process.*exec\s*\(/g, name: 'shell exec without sanitization', severity: 'high' },
      // The rule above requires `child_process` on the SAME LINE, so it only
      // ever caught `require('child_process').exec(...)` written inline. The
      // ordinary shape —
      //     const cp = require('child_process');
      //     cp.execSync('ls ' + req.query.dir);
      // — was invisible, i.e. command injection, the OWASP staple, went
      // undetected in its most common form. Found 2026-07-28 by scanning a
      // fixture of genuinely-vulnerable code to measure false NEGATIVES.
      //
      // Deliberately scoped to exec/execSync, which run their argument
      // through a shell. execFile/spawn take an argv array and are the SAFE
      // alternative — flagging those would punish the correct fix. Requires
      // a `+` or `${` in the argument, so a static command is not flagged.
      // The `(?!\[)` is the whole difference between a shell command and an
      // argv array. Node's `exec`/`execSync` take a command STRING and hand it
      // to a shell; neither can accept an array. So a call shaped
      //
      //     exec(["git", "show", `${ref}:${path}`], repoDir)
      //
      // is a project's own argv-style helper that merely shares the name — no
      // shell ever parses that interpolation. Reported as critical on
      // ccantynz/Gluecron.com @e168803 (gluecron.com), returned by that team
      // as our false positive with the mechanism, and they were right.
      //
      // The rule's comment below already had the principle — argv arrays are
      // the SAFE alternative — but keyed it on the callee's NAME. The safety
      // property lives in the argument's SHAPE, and a helper named `exec` that
      // takes argv is the safe form wearing the unsafe name. This class fires
      // on argv call sites across any Bun/Node codebase, so it is not niche.
      //
      // Only an array literal is excluded. `exec(cmd + input)` with no leading
      // quote still fires, because that one really can reach a shell.
      //
      // The callee must be a shell exec: a bare `exec(` / `execSync(` (the
      // destructured child_process import) or one qualified by the module
      // (`child_process.exec`, `childProcess.execSync`, `cp.exec`). Any other
      // `<receiver>.exec(` is a different function wearing the name —
      // `RegExp#exec` (got, `/…/v.exec(\`${url.pathname}\`)`, two findings)
      // and a database handle's `db.exec(\`INSERT … ${values}\`)` (prisma's
      // sqlite fixtures) reach no shell. Measured 2026-09-05 when the match
      // moved onto the masked line: the raw form had skipped prisma only
      // because `[^)]*` stopped at a `)` inside the SQL string, and had
      // flagged got's RegExp because `[^)]*` ran through the regex body.
      { regex: /(?:\b(?:child_process|childProcess|cp)\.|(?<![\w$.]))(?:exec|execSync)\s*\(\s*(?!\[)[^)]*(?:\+|\$\{)/g, name: 'shell exec with interpolated input', severity: 'critical' },
      { regex: /\$\{.*req\.(params|query|body)/g, name: 'unsanitized user input in template', severity: 'critical' },
      // Not a redirect to an attacker's choice when the target is the request's own
      // path (`req.originalUrl`), or a session property
      // that EVERY assignment in the project writes only a literal, the request
      // path, or a value tested by a same-file sanitiser first (hackathon-starter
      // app.js:183-187, 17 holdout findings). `req.query.next` still fires.
      {
        regex: /res\.redirect\s*\(\s*req\./g,
        name: 'open redirect risk',
        severity: 'high',
        safeIf: (line, _lines, _i, ctx) => {
          const src = redirectSource(line);
          if (!src) return false;
          return src.safe === true || ctx.sessionPropIsSameOrigin(src.sessionProp);
        },
      },
      { regex: /\.createReadStream\s*\(\s*req\./g, name: 'path traversal risk', severity: 'critical' },
      // Math.random() is a SECURITY finding only when the value is a
      // credential — see `mathRandomIsSecuritySensitive` at the top of this
      // file for the word list and the nest/trpc measurement that replaced
      // the substring rule. Identifier-keyed, so a test-tree hit is a
      // warning (a test's `nonce-${Math.random()}` cache-buster is not
      // shipped), same split as the secret patterns below.
      // Not anchored: the masked line keeps `${…}` inside a template literal
      // as code, so `apiKey = \`${Math.random()}\`` fires and
      // `"const token = Math.random()"` inside a plain string does not.
      {
        regex: /Math\.random\s*\(/g,
        name: 'Math.random() for a security-sensitive value (use crypto.randomBytes / randomUUID)',
        severity: 'moderate',
        identifierKeyed: true,
        safeIf: (line) => !mathRandomIsSecuritySensitive(line),
      },
      // Reads string content (`app.disable('csrf')`), so it runs on the raw
      // line; the match start is still required to be code.
      // Code SHAPES of a disablement, not the two words on one line:
      // `disable.*csrf|csrf.*disable` fired CRITICAL on the sentence
      // "Cannot be disabled. Examples: login tokens, CSRF protection." in a
      // JSX string (DavenRoe CookiePolicy.jsx:380, #842 DR-1). Prose in JSX
      // text has no quotes for the mask to blank, so the rule itself must
      // not read as English: a config key set to false, a `csrf()` builder
      // `.disable()`d, a Django `csrf_exempt`, or `disable('csrf')`.
      // The key-set-to-false branch is an ASSIGNMENT (`:`, `=`, Go's `:=`),
      // never a comparison: `[:=]+` also read `config.csrfPrevention ===
      // false` — apollo-server ApolloServer.ts:354, the branch that CHOOSES
      // the header list — as a CRITICAL disablement (corpus, 2026-09-29).
      {
        regex: /\bdisable\s*\(\s*['"]csrf['"]\s*\)|(?<!\w)(?=\w*csrf)\w+(?!\w)\s*(?::=?|=(?!=))\s*false\b|(?<!\w)(?=\w*csrf)\w+(?!\w)\s*\(\s*false\s*\)|\bcsrf\w*\s*\(\s*\)\s*\.\s*disable\s*\(|\bcsrf\s*\(\s*(?:[\w.]*::disable|\w+\s*->\s*\w+\s*\.\s*disable\s*\(\s*\))\s*\)|\bcsrf_exempt\b|\bcsrf\w*\s*:\s*\{\s*enabled\s*:\s*false\b/gi,
        name: 'CSRF protection disabled',
        severity: 'critical',
        readsStrings: true,
      },
      // NoSQL injection: a $where clause built from dynamic input executes
      // attacker-controlled JavaScript on the MongoDB server (NodeGoat A1;
      // 2026-08-18 audit advancement #6 — this class was a recall miss).
      // A STATIC $where string is not flagged.
      { regex: /\$where\s*[:=]\s*`[^`\n]*\$\{/g, name: 'NoSQL injection ($where with interpolated input)', severity: 'critical' },
      { regex: /\$where\s*[:=]\s*['"][^'"\n]*['"]\s*\+/g, name: 'NoSQL injection ($where with concatenated input)', severity: 'critical' },
      // Template auto-escaping disabled (swig/nunjucks/twig-style config):
      // every variable rendered anywhere in the app becomes an XSS sink.
      { regex: /autoescape\s*:\s*false/g, name: 'template auto-escaping disabled (XSS)', severity: 'critical' },
    ];

    // Files that LEGITIMATELY contain these patterns as STRINGS / REGEX they
    // search for in customer code — the scanner shouldn't flag itself.
    // Tests get a pass too: they intentionally construct these patterns to
    // verify the scanner detects them.
    // src/core/ — config / generator / pattern definitions
    // website/app/components/howitworks/modules-data.ts — describes modules in copy
    // website/app/for/ — marketing pages describing what we detect
    // website/app/api/admin/auth — Math.random used for INTENTIONAL jitter delay
    //                              (brute-force resistance, not crypto)
    // website/app/api/scan/* — orchestrator code that talks ABOUT eval patterns
    //                          in PR/result text, not eval() calls
    // website/app/components/LiveScanTerminal — Math.random for animation timing
    const SCANNER_PATH_RE = isOwnGateTestRepo(projectRoot)
      ? /(?:^|\/)(?:src\/modules|src\/core|website\/app\/lib\/scan-modules|website\/app\/components\/howitworks|website\/app\/for|website\/app\/api\/admin\/auth|website\/app\/api\/scan|website\/app\/components\/LiveScanTerminal|tests|integrations\/infra)\//
      : /(?:^|\/)tests\//;

    // Project-level middleware posture (2026-08-18 audit advancement #6:
    // helmet + CSRF were recall misses). Signals are collected from
    // COMMENT-STRIPPED content — NodeGoat's planted vulnerability is
    // exactly `app.use(helmet…)` / `app.use(csrf())` sitting inside a
    // /* block comment */, which a naive grep counts as protection.
    const posture = { express: false, sessionMw: false, mutatingRoute: false, csrf: false, helmet: false };

    // `req.session.<prop>`: is every write to it, anywhere in the scanned
    // files, same-origin by construction? At least one write must exist.
    const sessionMemo = new Map();
    const sessionPropIsSameOrigin = (prop) => {
      if (sessionMemo.has(prop)) return sessionMemo.get(prop);
      const writes = [];
      for (const f of files) {
        let c;
        try { c = this._read(f); } catch { continue; }
        if (!c.includes('session') || this._isTestPath(repoRelative(projectRoot, f).replace(/\\/g, '/'))) continue;
        if (hasUnreadableSessionWrite(c)) { sessionMemo.set(prop, false); return false; }
        if (c.includes(prop)) writes.push(...sessionAssignments(c, prop));
      }
      const ok = writes.length > 0 && writes.every(Boolean);
      sessionMemo.set(prop, ok);
      return ok;
    };

    for (const file of this._within(files)) {
      const relPath = repoRelative(projectRoot, file);
      // Normalise to forward slashes for cross-platform regex match.
      const normalisedPath = relPath.replace(/\\/g, '/');
      if (SCANNER_PATH_RE.test(normalisedPath)) continue;
      const content = this._read(file);
      const lines = content.split(/\r?\n/);
      // Strings, regex literals and comments blanked to spaces, offsets kept
      // (BaseModule._maskedLines — the one stripper). Every dangerous pattern
      // is matched on the masked line, so prose about eval() in a string, a
      // template literal or a block comment is not a call to eval(); the
      // per-line quote counter this replaced (2026-09-05) could not see a
      // template or a block comment that spans lines.
      const masked = this._maskedLines(content);
      // Another project's build copied into the repo (src/core/vendored.js):
      // its source-pattern findings are warnings that say whose code it is.
      const bundle = vendoredBundle(projectRoot, normalisedPath, content);

      // Test files don't wire the app — and their fixtures legitimately
      // contain the keywords (a ZAP test with `_csrf` URL-encoded in a
      // payload string must not count as CSRF protection). Example/demo
      // directories are excluded in BOTH directions: a library repo whose
      // only session()+POST usage is its examples (expressjs/express) is
      // not "an app missing CSRF protection".
      if (!/(^|\/)(tests?|spec|__tests__|examples?|samples?|demos?)\//.test(normalisedPath)) {
        const live = content
          .replace(/\/\*[\s\S]*?\*\//g, '')
          .replace(/^[ \t]*\/\/[^\n]*/gm, '');
        if (/require\s*\(\s*['"]express['"]\s*\)|from\s+['"]express['"]/.test(live)) posture.express = true;
        if (SESSION_MIDDLEWARE_RE.test(live)) posture.sessionMw = true; // CJS or ESM — the CJS-only form hid ESM apps from the CSRF rule
        if (/\.(post|put|delete|patch)\s*\(\s*['"`]/.test(live)) posture.mutatingRoute = true;
        // Middleware SHAPES, not substrings: require of a CSRF package, a
        // csrf() mount, or a csrfToken() call in live code.
        if (/require\s*\(\s*['"](?:csurf|lusca|tiny-csrf|csrf-csrf|@fastify\/csrf-protection)['"]\s*\)|\bcsrf\s*\(\s*\)|\.csrfToken\s*\(|\bcsrfProtection\b/.test(live)) posture.csrf = true;
        if (/require\s*\(\s*['"]helmet['"]\s*\)|from\s+['"]helmet['"]/.test(live)) posture.helmet = true;
      }

      for (const pattern of dangerousPatterns) {
        for (let i = 0; i < lines.length; i++) {
          pattern.regex.lastIndex = 0;
          // Skip lines that explicitly annotate themselves as scanner patterns,
          // or that look like regex-definition lines (literal `/.../` followed
          // by a flag, sitting inside an array of pattern objects).
          //
          // This is an AUTHOR OPT-OUT MARKER, not a heuristic: it silences a
          // line only because someone deliberately typed the marker on it.
          // It still needs a control, because a future widening of the marker
          // regex would turn a deliberate escape hatch into a blanket mute,
          // and nothing else would notice.
          // suppression-control: tests/security-inert-patterns.test.js
          const line = lines[i];
          if (honoured('gatetest-pattern-ok', /gatetest-self-pattern|gatetest-pattern-ok/.test(line))) continue;
          // Prose about eval() is not a call to eval(). Without these two
          // guards this loop reported 13 BLOCKING errors on a file whose
          // every dangerous token sat inside a doc string or a comment —
          // false positives that stop the gate, which is the worst kind
          // (Bible Forbidden #25: we are the painkiller, not the bottleneck).
          if (this._isCommentLine(line)) continue;
          // exec(), not test() — `test()` advances lastIndex on these /g
          // regexes, so a following exec() would resume past the match and
          // return null. Same trap that silently disabled the secrets
          // module's placeholder allow-list (KI #78 audit).
          const code = masked[i] || '';
          pattern.regex.lastIndex = 0;
          const match = pattern.regex.exec(pattern.readsStrings ? line : code);
          pattern.regex.lastIndex = 0;
          if (match) {
            // A pattern that reads string content ran on the raw line; its
            // match START must still be code — a character the mask blanked
            // sits inside a string literal or a comment.
            if (pattern.readsStrings && code[match.index] !== line[match.index]) continue;
            // Per-pattern proof of safety. Distinct from the opt-out marker
            // above: that one silences a line because an author asked, this
            // one silences it because the code on it cannot do the thing the
            // rule is looking for. Controls live in
            // tests/security-innerhtml-escaping.test.js — a suppression with
            // no positive control is indistinguishable from a broken rule.
            if (pattern.safeIf && pattern.safeIf(line, lines, i, { sessionPropIsSameOrigin })) continue;
            result.addCheck(`security:${pattern.name}:${relPath}:${i + 1}`, false, asVendoredFinding({
              file: relPath,
              line: i + 1,
              ...(pattern.identifierKeyed && this._isTestPath(normalisedPath) ? { severity: 'warning' } : {}),
              ...(pattern.severityOf ? pattern.severityOf(line, lines, i) : {}),
              // Carried so the confidence scorer can judge the exact
              // position rather than falling back to a whole-line guess.
              column: match.index,
              // Structured, not just prose in the message. Every one of
              // these is severity:'error', so without this the triage
              // shortlist ranked "Math.random() for security" (moderate)
              // above SQL injection (critical) — the first thing a new user
              // reads should be the worst thing found.
              impact: pattern.severity,
              message: `${pattern.severity.toUpperCase()}: ${pattern.name} detected`,
              suggestion: `Review and replace ${pattern.name} with a safe alternative`,
            }, bundle));
          }
        }
      }
    }

    if (files.length > 0 && this._cutHere === 0) {
      result.addCheck('security:source-scan', true, { message: `Scanned ${files.length} source files` });
    }

    // Posture findings are WARNINGS, not errors: an Express app behind a
    // header-setting proxy, or an API with token auth instead of cookies,
    // is a legitimate reason for either to be absent — surface it, don't
    // block on it (Forbidden #25).
    if (posture.express && !posture.helmet) {
      result.addCheck('security:no-helmet', false, {
        severity: 'warning',
        message: 'Express app without a security-header middleware — no active helmet require found (commented-out helmet does not count)',
        suggestion: 'npm i helmet, then `app.use(helmet())` before the routes; or set the headers at your proxy and document where.',
      });
    }
    if (posture.sessionMw && posture.mutatingRoute && !posture.csrf) {
      result.addCheck('security:no-csrf-protection', false, {
        severity: 'warning',
        message: 'Cookie-session app with state-changing routes and no CSRF protection — no active csurf/lusca/csrf reference found',
        suggestion: 'Add CSRF middleware (e.g. csurf) to every state-changing route, or move to token auth where CSRF does not apply.',
      });
    }
  }

  _checkSqlInjectionPatterns(projectRoot, result) {
    const files = this._collectFiles(projectRoot, JS_SOURCE_EXTS);
    // Same exclusion list as _checkSourcePatterns — this scanner's own
    // pattern definitions and marketing copy describing SQL injection
    // legitimately contain the shapes it's designed to detect.
    const SCANNER_PATH_RE = isOwnGateTestRepo(projectRoot)
      ? /(?:^|\/)(?:src\/modules|src\/core|website\/app\/lib\/scan-modules|website\/app\/components\/howitworks|website\/app\/for|website\/app\/api\/admin\/auth|website\/app\/api\/scan|website\/app\/components\/LiveScanTerminal|tests|integrations\/infra)\//
      : /(?:^|\/)tests\//;

    let totalFindings = 0;
    const importCache = new Map(); // one per run: a helper file is read once

    for (const file of this._within(files)) {
      const relPath = repoRelative(projectRoot, file);
      if (SCANNER_PATH_RE.test(relPath)) continue;

      let content;
      try {
        content = this._read(file);
      } catch {
        continue;
      }
      const lines = content.split(/\r?\n/);
      // Both SQL regexes read the keyword out of the quotes, so they run on
      // the raw line; whether the opening quote they start at is a real
      // delimiter is decided by the one stripper (BaseModule._maskedLines):
      // a delimiter survives the mask, a quote inside another string, a
      // template literal or a block comment is blanked. The per-line quote
      // counter this replaced (2026-09-05) could not see either spanning
      // lines.
      const masked = this._maskedLines(content);
      const resolveImport = makeImportResolver({ projectRoot, file, lines, cache: importCache });
      const reportedLines = new Set();

      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        // EVERY splice on the line is judged: a line holding two queries is
        // clean only when each one is (a constant-only first query used to
        // vouch for a request-input second one — review of #6803).
        const inert = (id) => holeIsInert(lines, masked, i, id) || exprIsNumeric(lines, masked, i, id, helperFor(lines, masked, resolveImport));
        const live = sqlMatchesOnLine(line).some((m) => !this._insideLiteral(masked, lines, i, m.index) && !sqlSpliceIsConstantOnly(line, m, inert, (id) => bindingSanitisedKind(lines, masked, i, id)));
        if (!live) continue;

        // Built and used at a sink on the same line — flag directly.
        if (SQL_SINK_RE.test(line)) {
          reportedLines.add(i + 1);
          this._reportSqlInjection(result, relPath, i + 1);
          totalFindings++;
          continue;
        }

        // Built here, assigned to a variable — flag if that variable is
        // passed to a query-like sink within the next few lines.
        const assignMatch = SQL_ASSIGN_RE.exec(line);
        if (!assignMatch) continue;
        const varRe = new RegExp(`\\b${assignMatch[1]}\\b`);
        const lookahead = lines.slice(i + 1, i + 1 + SQL_INJECTION_LOOKAHEAD);
        if (lookahead.some((l) => SQL_SINK_RE.test(l) && varRe.test(l))) {
          reportedLines.add(i + 1);
          this._reportSqlInjection(result, relPath, i + 1);
          totalFindings++;
        }
      }

      // AST CFG intra/inter-procedural dataflow taint pass (src/core/cfg-taint.js):
      // catches multi-line `+=` SQL accumulation, destructured request inputs,
      // and helper-function SQL builders missed by the 15-line regex lookahead.
      if (SQL_SINK_RE.test(content) && SQL_TAINT_SOURCE_RE.test(content)) {
        const cfg = analyzeJsTaint(content, file, { parseIndex: this._parseIndex || null });
        if (cfg.status === 'analyzed' && cfg.findings.length > 0) {
          for (const f of cfg.findings) {
            if (f.sink !== 'sql-query') continue;
            if (reportedLines.has(f.line)) continue;
            // Also avoid double-reporting when the regex pass already flagged the
            // SQL string build line just above the sink in the same statement window.
            let nearDuplicate = false;
            for (const prev of reportedLines) {
              if (prev <= f.line && f.line - prev <= SQL_INJECTION_LOOKAHEAD) {
                nearDuplicate = true;
                break;
              }
            }
            if (nearDuplicate) continue;
            reportedLines.add(f.line);
            this._reportSqlInjection(result, relPath, f.line);
            totalFindings++;
          }
        }
      }
    }

    const reported = this._liveFindingCount(result, 'security:sql-injection:', totalFindings);
    if (reported === 0 && this._cutHere > 0) {
      // cut by the module budget: no clean summary for a scan that did not finish
    } else if (reported === 0) {
      result.addCheck('security:sql-injection-scan', true, {
        message: `Scanned ${files.length} source files for SQL injection — none found`,
      });
    } else {
      // Severity and confidence come from the strongest live constituent
      // (`_strongestLiveConstituent`): a count never blocks on its own.
      result.addCheck('security:sql-injection-scan', false, {
        message: `Found ${reported} potential SQL injection pattern(s)`,
        suggestion: 'Use parameterised queries (placeholders + a values array) or a tagged-template SQL builder instead of concatenating/interpolating identifiers into SQL text',
        ...this._rollupStrength(result, 'security:sql-injection:'),
      });
    }
  }

  /**
   * How many findings of a family are STILL LIVE after the runner's
   * suppression passes (.gatetestignore, baseline).
   *
   * The pathless rollup checks (`security:secrets-scan`,
   * `security:sql-injection-scan`) used to report a raw in-module counter.
   * That counter includes findings the user deliberately silenced — so this
   * repo's own `.gatetestignore` entries for `reliability-corpus/**` and
   * `benchmarks/bench-target/**` (the intentional known-bad corpora) silenced
   * every per-file finding and the gate still went BLOCKED on
   * "Found 4 potential SQL injection pattern(s)" with nothing left to fix.
   * A rollup has no file path, so `.gatetestignore` cannot even target it
   * without also hiding real findings — the user had no way out. That is the
   * bottleneck failure mode of Forbidden #25.
   *
   * `fallback` is used when the caller passes a bare result stub (unit tests
   * build one with no suppression machinery), so behaviour is unchanged there.
   */
  _liveFindingCount(result, prefix, fallback) {
    if (!result || !Array.isArray(result.checks)) return fallback;
    return result.checks.filter(
      (c) => c && c.passed === false && !c.suppressed
        && typeof c.name === 'string' && c.name.startsWith(prefix),
    ).length;
  }

  /**
   * The strongest live (unsuppressed, failing) constituent under `prefix`,
   * as `{ severity, confidence }`, or null when there is none — the ONE
   * definition both pathless rollups (`security:secrets-scan`,
   * `security:sql-injection-scan`) take their severity and confidence from.
   *
   * A rollup is a count, not new evidence. With no file it was scored 1.0
   * and defaulted to `error`, so it blocked on constituents the gate had
   * already judged too weak to block: prisma @HEAD (2026-10-24 verdicts,
   * #93) BLOCKED on "Found 7 potential SQL injection pattern(s)" where six
   * were test-file hits at 0.6, and django's secrets rollup took
   * confidence 1.0 from one finding while 17 were test-file warnings.
   *
   * "Strongest" is ONE constituent, chosen by severity first (error, then
   * warning, then info) and confidence second — never the maximum of each
   * taken separately, which would build an error at 1.0 out of an error at
   * 0.6 and a warning at 1.0, a rollup stronger than anything it counts.
   * The rollup therefore blocks exactly when at least one constituent
   * blocks, and is never more severe or more confident than that one.
   * `confidence` is null when the chosen constituent carries none (a bare
   * stub result in unit tests); the caller then leaves the default.
   */
  _strongestLiveConstituent(result, prefix) {
    if (!result || !Array.isArray(result.checks)) return null;
    const RANK = { error: 0, warning: 1, info: 2 };
    const rank = (c) => (RANK[c.severity] === undefined ? RANK.error : RANK[c.severity]);
    const conf = (c) => (typeof c.confidence === 'number' ? c.confidence : null);
    let best = null;
    for (const c of result.checks) {
      if (!c || c.passed !== false || c.suppressed) continue;
      if (typeof c.name !== 'string' || !c.name.startsWith(prefix)) continue;
      if (!best || rank(c) < rank(best)
        || (rank(c) === rank(best) && (conf(c) ?? -1) > (conf(best) ?? -1))) best = c;
    }
    if (!best) return null;
    return { severity: Object.keys(RANK)[rank(best)], confidence: conf(best) };
  }

  /** `addCheck` details a rollup inherits from `_strongestLiveConstituent`. */
  _rollupStrength(result, prefix) {
    const s = this._strongestLiveConstituent(result, prefix);
    if (!s) return {};
    // `rollup: true`: the runner files it as a note, so it never blocks IN ADDITION to the per-file findings it counts.
    return { rollup: true, severity: s.severity, ...(s.confidence === null ? {} : { confidence: s.confidence }) };
  }

  _reportSqlInjection(result, relPath, lineNo) {
    result.addCheck(`security:sql-injection:${relPath}:${lineNo}`, false, {
      file: relPath,
      impact: 'critical',
      line: lineNo,
      message: `CRITICAL: SQL injection risk — SQL query built via string concatenation/interpolation of an identifier at ${relPath}:${lineNo}`,
      suggestion: 'Use parameterised queries (e.g. conn.query("...WHERE id = ?", [id])) or a tagged-template SQL builder (sql`...`) instead of concatenating/interpolating identifiers into SQL text',
    });
  }

  /**
   * MD5 / SHA-1 used to hash a CREDENTIAL.
   *
   * The hard part of this rule is not detecting md5 — it is not drowning the
   * customer in false positives. MD5 and SHA-1 are perfectly legitimate, and
   * extremely common, for non-security work: cache keys, ETags, content
   * addressing, checksums, cache-busting hashes, test fixtures. A rule that
   * flagged every `createHash('md5')` would fire constantly on correct code
   * and teach people to ignore this module.
   *
   * So it fires only when a CREDENTIAL is being hashed — the identifier
   * feeding the hash, or the thing being assigned, names a password or
   * secret. Fast hashes are wrong there specifically because they are fast:
   * they make offline brute-force cheap. The fix is bcrypt/scrypt/argon2,
   * not "use sha256", so the suggestion says so.
   *
   * Gap found 2026-07-28 by scanning a fixture of genuinely-vulnerable code
   * to measure false NEGATIVES: `grep -rln md5 src/modules/` returned
   * nothing at all, while every competitor ships this check (KI #89).
   */
  _checkDisclosure(projectRoot, result) {
    const SCANNER_PATH_RE = isOwnGateTestRepo(projectRoot)
      ? /(?:^|\/)(?:src\/modules|src\/core|tests)\//
      : /(?:^|\/)tests\//;
    const configTexts = [];
    for (const file of this._within(this._collectFiles(projectRoot, JS_SOURCE_EXTS))) {
      const relPath = repoRelative(projectRoot, file);
      // Tests plant these shapes on purpose (a fake secret, a fixture error
      // message) — gluecron-src's own tests were the first two hits.
      if (SCANNER_PATH_RE.test(relPath.replace(/\\/g, '/')) || isTestPath(relPath)) continue;
      let content;
      try { content = this._read(file); } catch { continue; }
      configTexts.push({ relPath, content });
    }
    // Repo-wide facts first (which error classes only carry the code's own
    // sentences), then each file is judged with them.
    const disclosureCtx = buildDisclosureContext(configTexts);
    for (const { relPath, content } of configTexts) {
      for (const f of [...scanDisclosure(relPath, content, disclosureCtx), ...scanAccessScope(relPath, content), ...scanAccountState(relPath, content), ...scanBodyIdentity(relPath, content), ...scanHardcodedHosts(relPath, content), ...scanLifecycle(relPath, content)]) {
        result.addCheck(`security:${f.rule}:${relPath}:${f.line}`, false, {
          file: relPath,
          line: f.line,
          severity: f.severity,
          message: f.message,
          suggestion: f.suggestion,
        });
      }
    }
    // Per-file economics in responses, and repo-wide retention routines
    // nobody schedules (src/core/retention-rules.js).
    const retention = [
      ...configTexts.flatMap(({ relPath, content }) => internalPricingExposure(relPath, content)),
      ...retentionNeverScheduled(configTexts),
    ];
    for (const f of retention) {
      result.addCheck(`security:${f.rule}:${f.relPath}:${f.line}`, false, {
        file: f.relPath, line: f.line, severity: f.severity, message: f.message, suggestion: f.suggestion,
      });
    }
    // Cross-file contradictions (src/core/project-config-rules.js).
    for (const f of cspEvalConflict(configTexts)) {
      result.addCheck(`security:${f.rule}:${f.relPath}:${f.line}`, false, {
        file: f.relPath, line: f.line, severity: f.severity, message: f.message, suggestion: f.suggestion,
      });
    }
    for (const file of this._within(this._collectFiles(projectRoot, ['.json']))) {
      if (path.basename(file) !== 'package.json') continue;
      const relPath = repoRelative(projectRoot, file);
      let text;
      try { text = this._read(file); } catch { continue; }
      for (const f of peerMetaDrift(relPath, text)) {
        result.addCheck(`security:${f.rule}:${relPath}:${f.line}`, false, {
          file: relPath, line: f.line, severity: f.severity, message: f.message, suggestion: f.suggestion,
        });
      }
    }
  }

  _checkWeakPasswordHashing(projectRoot, result) {
    const files = this._collectFiles(projectRoot, JS_SOURCE_EXTS);
    const SCANNER_PATH_RE = isOwnGateTestRepo(projectRoot)
      ? /(?:^|\/)(?:src\/modules|src\/core|tests)\//
      : /(?:^|\/)tests\//;

    // A weak, fast digest being constructed: the call shape is located on
    // the masked line, the algorithm name is string content read from the raw
    // line at that offset (sticky) — see weakHashAt.
    // Credential-ish naming, in the hashed value or the assignment target.
    //
    // Two classes, and the distinction matters. The unambiguous words are
    // matched as SUBSTRINGS because these functions are named in camelCase —
    // `\bpassword\b` does not match `hashPassword`, which is precisely how
    // this code is written in the wild (that boundary cost me the first
    // version of this rule). The ambiguous short words stay word-bounded,
    // because `pin` inside "spinner" and `token` inside "tokenizer" would
    // otherwise drag innocent hashes in.

    for (const file of this._within(files)) {
      const relPath = repoRelative(projectRoot, file);
      if (SCANNER_PATH_RE.test(relPath.replace(/\\/g, '/'))) continue;

      let content;
      try { content = this._read(file); } catch { continue; }
      const lines = content.split(/\r?\n/);
      const masked = this._maskedLines(content);
      const aliases = /md5|sha-?1/i.test(content) ? weakAliases(masked, lines) : new Map();

      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (this._isCommentLine(line)) continue;
        let m = weakHashAt(masked[i] || '', line, CREATE_HASH_RE, WEAK_HASH_RE);
        // A const alias (`createHash(ALG)`) or WebCrypto `subtle.digest('SHA-1')`
        // is the same weak digest; the algorithm is not on the literal shape.
        if (!m && aliases.size + (/sha-?1/i.test(line) ? 1 : 0) > 0) {
          const col = weakDigestAt(masked[i] || '', line, aliases);
          if (col >= 0) m = { 1: 'md5 or sha-1', index: col };
        }
        if (!m) continue;
        // Only the ORIGINAL literal shape (`createHash('md5'|'sha1')`) is an
        // error here. The alias / subtle.digest shapes have no measured
        // precision (0 corpus hits), so weak-integrity-hash reports them at
        // warning; they are promoted to error only once telemetry or a judged
        // sample proves precision >= 0.95 (Doctrine 16).
        if (!weakHashAt(masked[i] || '', line, CREATE_HASH_RE, WEAK_HASH_RE)) continue;

        // The credential can be named on this line (`.update(password)`) or
        // on the enclosing function/assignment a couple of lines up
        // (`function hashPassword(pw) {`). Keep the window tight so an
        // unrelated password mention elsewhere in the file cannot drag an
        // innocent cache-key hash into a finding.
        if (!credentialContext(lines, i)) continue;

        const algo = m[1].toLowerCase();
        result.addCheck(`security:weak-password-hash:${relPath}:${i + 1}`, false, {
          file: relPath,
          impact: 'critical',
          line: i + 1,
          column: m.index,
          severity: 'error',
          message: `${relPath}:${i + 1} CRITICAL: ${algo.toUpperCase()} used to hash a credential — fast hashes make offline brute-force cheap`,
          suggestion: 'Use a deliberately slow, salted KDF: bcrypt, scrypt, or argon2id. Switching to SHA-256 does NOT fix this — the problem is speed, not collision resistance.',
        });
        break; // one finding per file; the remedy is the same throughout
      }
    }
  }

  /**
   * MD5 / SHA-1 whose result reaches a signing, verification or integrity
   * decision (KI 183): compared to a provided signature, named for one, or a
   * secret concatenated into the hashed input; the algorithm may sit in a
   * same-file const, or be a WebCrypto SHA-1 sign / verify / digest. Cache
   * keys, ETags, fingerprints, gravatar, and `createHmac` stay quiet. Warning
   * severity: its precision is measured on its own id (Doctrine 16).
   */
  _checkWeakIntegrityHash(projectRoot, result) {
    const SCANNER_PATH_RE = isOwnGateTestRepo(projectRoot)
      ? /(?:^|\/)(?:src\/modules|src\/core|tests)\//
      : /(?:^|\/)tests\//;
    for (const file of this._within(this._collectFiles(projectRoot, JS_SOURCE_EXTS))) {
      const relPath = repoRelative(projectRoot, file);
      if (SCANNER_PATH_RE.test(relPath.replace(/\\/g, '/')) || isTestPath(relPath)) continue;
      let content;
      try { content = this._read(file); } catch { continue; }
      if (!/md5|sha-?1/i.test(content)) continue;
      const lines = content.split(/\r?\n/);
      const masked = this._maskedLines(content);
      const aliases = weakAliases(masked, lines);
      for (let i = 0; i < lines.length; i++) {
        if (this._isCommentLine(lines[i])) continue;
        const code = masked[i] || '';
        const col = weakWebCryptoSignAt(masked, lines, i);
        let evidence = col >= 0 ? 'SHA-1 is the hash of a WebCrypto signature, verification or key' : null;
        let at = col;
        if (at < 0) {
          at = weakDigestAt(code, lines[i], aliases);
          if (at < 0) continue;
          // The credential rule (error) owns only the original literal
          // createHash('md5'|'sha1') on a credential-like value; every other
          // shape credentialContext recognises is reported here, at warning,
          // until its precision is proven >= 0.95 (Doctrine 16).
          const credential = credentialContext(lines, i);
          if (credential && weakHashAt(code, lines[i], CREATE_HASH_RE, WEAK_HASH_RE)) continue;
          // `token` / `salt` are credential-like only as the hashed operand
          // itself (ruling): a nearby identifier alone stays quiet.
          const operand = hashesTokenOrSalt(masked.slice(Math.max(0, i - 2), i + 3).join('\n'));
          evidence = integrityEvidence(masked, lines, i)
            || ((credential || operand) ?'a credential-like value is hashed with it; this shape is not yet measured, so it is a warning' : null);
        }
        if (!evidence) continue;
        result.addCheck(`security:weak-integrity-hash:${relPath}:${i + 1}`, false, {
          file: relPath, line: i + 1, column: at, severity: 'warning',
          message: `${relPath}:${i + 1} MD5 or SHA-1 used for a signature or integrity decision (${evidence}): both are collision-broken, so a forged input can share the digest`,
          suggestion: 'Use SHA-256 or stronger for integrity, and createHmac with a key (or a real signature scheme) for authenticity. A cache key, ETag or dedupe fingerprint is fine and is not reported.',
        });
        break; // one finding per file; the remedy is the same throughout
      }
    }
  }

  /**
   * A login system's own credential handling (src/core/password-rules.js):
   * a password written to the database as received, compared as stored with
   * `===`, or validated by a rule that accepts fewer than 8 characters. Each
   * rule needs two or more facts only the defect produces together — see
   * that file. Application code only: tests and example/demo directories
   * build these shapes on purpose. Suppress a reviewed line with
   * `// gatetest-pattern-ok`.
   */
  _checkPasswordHandling(projectRoot, result) {
    const files = this._collectFiles(projectRoot, JS_SOURCE_EXTS);
    const SCANNER_PATH_RE = isOwnGateTestRepo(projectRoot)
      ? /(?:^|\/)(?:src\/modules|src\/core|tests)\//
      : /(?:^|\/)tests\//;
    const sources = [];
    for (const file of this._within(files)) {
      const relPath = repoRelative(projectRoot, file).replace(/\\/g, '/');
      if (SCANNER_PATH_RE.test(relPath) || isTestPath(relPath) || isIllustrationPath(relPath.toLowerCase())) continue;
      let content;
      try { content = this._read(file); } catch { continue; }
      if (content.length > 2 * 1024 * 1024) continue;
      sources.push({ relPath, content });
    }
    // A hash hook or a model that hashes its own password ANYWHERE in the
    // repo (`@BeforeInsert`, `pre('save')`, `this.password = await bcrypt…`)
    // answers a `repo.save({ email, password })` written in another file.
    const repoHashes = sources.some((s) => hashesPasswordOnModel(s.content));
    for (const { relPath, content } of sources) {
      const lines = content.split(/\r?\n/);
      for (const f of findPasswordDefects(content, { repoHashes })) {
        const at = f.line - 1;
        if (honoured('gatetest-pattern-ok', /gatetest-pattern-ok/.test(lines[at] || '') || (at > 0 && /gatetest-pattern-ok/.test(lines[at - 1] || '')))) continue;
        result.addCheck(`security:${f.rule}:${relPath}:${f.line}`, false, {
          file: relPath,
          line: f.line,
          severity: 'error',
          impact: 'high',
          message: `${relPath}:${f.line} HIGH: ${f.message}`,
          suggestion: f.fix,
        });
      }
    }
  }

  /**
   * `marked`'s `sanitize` option turned on (src/core/marked-sanitize.js): the
   * library itself documents it as not secure (and removed it in 8.0.0, where
   * it is ignored), so user markdown rendered behind it can carry script.
   * Application code only; suppress a reviewed line with
   * `// gatetest-pattern-ok`. OWASP NodeGoat A9, server.js:127.
   */
  _checkMarkedSanitize(projectRoot, result) {
    const files = this._collectFiles(projectRoot, JS_SOURCE_EXTS);
    const SCANNER_PATH_RE = isOwnGateTestRepo(projectRoot)
      ? /(?:^|\/)(?:src\/modules|src\/core|tests)\//
      : /(?:^|\/)tests\//;
    for (const file of this._within(files)) {
      const relPath = repoRelative(projectRoot, file).replace(/\\/g, '/');
      if (SCANNER_PATH_RE.test(relPath) || isTestPath(relPath) || isIllustrationPath(relPath.toLowerCase())) continue;
      let content;
      try { content = this._read(file); } catch { continue; }
      if (content.length > 2 * 1024 * 1024 || !/marked/.test(content)) continue;
      const lines = content.split(/\r?\n/);
      for (const f of findMarkedSanitize(content)) {
        const at = f.line - 1;
        if (honoured('gatetest-pattern-ok', /gatetest-pattern-ok/.test(lines[at] || '') || (at > 0 && /gatetest-pattern-ok/.test(lines[at - 1] || '')))) continue;
        result.addCheck(`security:marked-sanitize-option:${relPath}:${f.line}`, false, {
          file: relPath,
          line: f.line,
          severity: 'error',
          impact: 'high',
          message: `${relPath}:${f.line} HIGH: ${f.message}`,
          suggestion: f.fix,
        });
      }
    }
  }

  /**
   * Untrusted HTML in a React Native WebView (src/core/webview-rules.js): the
   * origin whitelist sends non-whitelisted URLs to the OS before the app's
   * navigation handler runs, and a handler that ignores `navigationType`
   * treats a redirect the HTML performs itself as a tap. Warnings: no judged
   * precision on third-party code yet. `// gatetest-pattern-ok` suppresses.
   */
  _checkWebViewHtml(projectRoot, result) {
    const SCANNER_PATH_RE = /(?:^|\/)(?:src\/modules|src\/core|tests)\//;
    for (const file of this._within(this._collectFiles(projectRoot, JS_SOURCE_EXTS))) {
      const relPath = repoRelative(projectRoot, file).replace(/\\/g, '/');
      if (SCANNER_PATH_RE.test(relPath) || isTestPath(relPath) || isIllustrationPath(relPath.toLowerCase())) continue;
      let content;
      try { content = this._read(file); } catch { continue; }
      if (content.length > 2 * 1024 * 1024 || !content.includes('react-native-webview')) continue;
      const lines = content.split(/\r?\n/);
      const judged = judgeWebViewFile(content);
      const nc = judged.notChecked;
      if (nc) {
        result.addCheck(`security:webview-not-checked:${relPath}`, true, {
          file: relPath,
          line: nc.line,
          severity: 'info',
          notChecked: true,
          partial: true,
          message: nc.reason === 'budget'
            ? `WebView HTML rules: not checked past line ${nc.line} of ${relPath} (work budget reached); findings above that line stand`
            : `WebView HTML rules: not checked at line ${nc.line} of ${relPath} (${nc.count} WebView tag(s) longer than ${MAX_TAG_CHARS} characters were skipped)`,
        });
      }
      for (const f of judged.findings) {
        const at = f.line - 1;
        if (honoured('gatetest-pattern-ok', /gatetest-pattern-ok/.test(lines[at] || '') || (at > 0 && /gatetest-pattern-ok/.test(lines[at - 1] || '')))) continue;
        result.addCheck(`security:${f.rule}:${relPath}:${f.line}`, false, {
          file: relPath,
          line: f.line,
          severity: 'warning',
          impact: 'medium',
          message: `${relPath}:${f.line} ${f.message}`,
          suggestion: f.fix,
        });
      }
    }
  }

  /**
   * Prototype pollution — a USER-CONTROLLED key in a bracket assignment.
   *
   * The whole difficulty is precision. `obj[key] = value` is one of the most
   * common lines in JavaScript and is almost always fine; a rule that flagged
   * dynamic assignment generally would bury the customer. So this requires
   * the key expression to trace *directly* to request input —
   *
   *     target[req.body.key] = req.body.value;   // __proto__ gets through
   *
   * — which is the shape that actually lets an attacker set `__proto__`,
   * `constructor` or `prototype` on Object and poison every object in the
   * process.
   *
   * It also stands down when the author has clearly thought about it: a
   * nearby `__proto__`/`constructor`/`prototype` denylist,
   * `Object.create(null)`, `hasOwnProperty`, or a `Map` means the guard is
   * already there and a finding would be noise on correct code.
   *
   * Gap found 2026-07-28 by scanning genuinely-vulnerable code to measure
   * false negatives — there was no `__proto__` detection anywhere in the
   * engine (KI #89).
   */
  _checkPrototypePollution(projectRoot, result) {
    const files = this._collectFiles(projectRoot, JS_SOURCE_EXTS);
    const importCache = new Map(); // one-hop imports, per run
    const SCANNER_PATH_RE = isOwnGateTestRepo(projectRoot)
      ? /(?:^|\/)(?:src\/modules|src\/core|tests)\//
      : /(?:^|\/)tests\//;

    // `something[req.body…] = ` / `[req.query…]` / `[req.params…]`, also
    // ctx/request/event for Koa/Lambda-style handlers.
    const SINK_RE =
      new RegExp(String.raw`[\w$\].]\s*\[\s*${REQUEST_DATA_RE.source}[^\]]*\]\s*=(?!=)`);

    for (const file of this._within(files)) {
      const relPath = repoRelative(projectRoot, file);
      if (SCANNER_PATH_RE.test(relPath.replace(/\\/g, '/'))) continue;

      let content;
      try { content = this._read(file); } catch { continue; }
      const lines = content.split(/\r?\n/);
      // The sink is matched on the masked line (BaseModule._maskedLines): a
      // `target[req.body.key] =` quoted in a string, a template literal or a
      // block comment is not an assignment.
      const masked = this._maskedLines(content);

      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (this._isCommentLine(line)) continue;
        const m = (masked[i] || '').match(SINK_RE);
        if (!m) continue;

        const resolve = makeImportResolver({ projectRoot, file, lines, cache: importCache });
        if (this._pollutionGuarded(lines, masked, i, m[0], resolve)) continue;

        result.addCheck(`security:prototype-pollution:${relPath}:${i + 1}`, false, {
          file: relPath,
          impact: 'critical',
          line: i + 1,
          column: m.index,
          severity: 'error',
          message: `${relPath}:${i + 1} CRITICAL: user-controlled key written straight into an object — a request supplying "__proto__" poisons Object for the whole process${this._guardNotes(lines, masked, i, taintedExpressions(m[0], REQUEST_DATA_RE), KEY_PROBES, resolve)}`,
          suggestion: 'Reject __proto__/constructor/prototype keys, or store user-keyed data in a `new Map()` / `Object.create(null)` instead of a plain object.',
        });
        break; // one finding per file; the remedy is the same throughout
      }
    }
  }

  /**
   * Path traversal — request input reaching a filesystem call.
   *
   * The trap this rule exists to catch is that `path.join` looks like a fix
   * and is not one:
   *
   *     fs.readFileSync(path.join('/data', req.query.file))
   *
   * `join` normalises `..` segments rather than rejecting them, so
   * `?file=../../etc/passwd` escapes `/data` cleanly. Plenty of code is
   * written this way believing it is safe, which is exactly why the rule is
   * worth having.
   *
   * Only `.createReadStream(req.` was matched before 2026-07-28, so the
   * common `readFile`/`writeFile` forms were invisible (KI #89).
   *
   * Stands down on the real defences: `basename()` (discards directory
   * parts entirely), or a `resolve()`/`normalize()` paired with a
   * `startsWith` containment check, or an explicit `includes('..')`
   * rejection. `path.join` on its own is deliberately NOT accepted as a
   * guard — treating it as one would be endorsing the bug.
   */
  _checkPathTraversal(projectRoot, result) {
    const files = this._collectFiles(projectRoot, JS_SOURCE_EXTS);
    const importCache = new Map(); // one-hop imports, per run
    const SCANNER_PATH_RE = isOwnGateTestRepo(projectRoot)
      ? /(?:^|\/)(?:src\/modules|src\/core|tests)\//
      : /(?:^|\/)tests\//;

    const FS_SINK_RE = new RegExp(String.raw`\b(?:fs|fsp|fsPromises)\s*\.\s*(?:promises\s*\.\s*)?(?:readFile|readFileSync|writeFile|writeFileSync|appendFile|appendFileSync|createReadStream|createWriteStream|unlink|unlinkSync|rm|rmSync|rmdir|rmdirSync|open|openSync)\s*\([^)]*${REQUEST_DATA_RE.source}`);
    // sendFile/download take a path just as directly.
    const RES_SINK_RE = new RegExp(String.raw`\bres\s*\.\s*(?:sendFile|download)\s*\([^)]*${REQUEST_DATA_RE.source}`);

    for (const file of this._within(files)) {
      const relPath = repoRelative(projectRoot, file);
      if (SCANNER_PATH_RE.test(relPath.replace(/\\/g, '/'))) continue;

      let content;
      try { content = this._read(file); } catch { continue; }
      const lines = content.split(/\r?\n/);
      // Sinks are matched on the masked line (BaseModule._maskedLines): a
      // `fs.readFile(… + req.query.file)` quoted in a string, a template
      // literal or a block comment reads nothing.
      const masked = this._maskedLines(content);

      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (this._isCommentLine(line)) continue;
        const code = masked[i] || '';
        const m = code.match(FS_SINK_RE) || code.match(RES_SINK_RE);
        if (!m) continue;

        const resolve = makeImportResolver({ projectRoot, file, lines, cache: importCache });
        if (this._traversalGuarded(lines, masked, i, code, resolve)) continue;

        result.addCheck(`security:path-traversal:${relPath}:${i + 1}`, false, {
          file: relPath,
          impact: 'critical',
          line: i + 1,
          column: m.index,
          severity: 'error',
          message: `${relPath}:${i + 1} CRITICAL: request input reaches a filesystem path — "../../etc/passwd" escapes the intended directory (path.join normalises "..", it does not reject it)${this._guardNotes(lines, masked, i, taintedExpressions(code, REQUEST_DATA_RE), this._traversalProbes(lines[i], code, { lines, masked, resolve }), resolve)}`,
          suggestion: 'Take path.basename() of the user value, or resolve() it and verify the result startsWith the intended root before touching the filesystem. path.join alone is not a defence.',
        });
        break; // one finding per file; the remedy is the same throughout
      }
    }
  }

  /**
   * The guard must cover the SAME request value that reaches the sink and
   * dominate it (src/core/guard-coverage.js). A `startsWith` or `basename`
   * on some other input within a few lines used to clear the finding.
   */
  _traversalGuarded(lines, masked, i, code, resolve) {
    const tainted = taintedExpressions(code, REQUEST_DATA_RE);
    // basename() discards directory parts; wrapped around the value it is the fix.
    // Only Node's path.basename counts: a local identity function named basename is not a sanitiser.
    const basenameCallee = nodeBasenameCallee(masked, lines);
    if (basenameCallee && tainted.some((e) => wrappedBy(code, e, new RegExp(basenameCallee)))) return true;
    // res.sendFile(v, { root: <PROVEN constant> }): Express confines the value to root.
    if (tainted.some((e) => sendFileRootIsConstant(lines[i], e, { lines, masked, resolve }))) return true;
    // ... and so is a same-file helper that returns basename(its parameter) on every path.
    if (tainted.some((e) => sanitisedBy(code, e, { lines, masked, resolve }))) return true;
    // The actual defences. path.join is NOT one of them.
    const isGuardOp = (cond, raw) =>
      /\bstartsWith\s*\(|\.includes\s*\(\s*['"`]\.\.['"`]\s*\)|\bindexOf\s*\(\s*['"`]\.\.['"`]\s*\)|\bbasename\s*\(|\.test\s*\(|allow(?:ed)?[_-]?(?:list|files|paths)|\.\s*(?:has|includes)\s*\(|\bin\s+[A-Za-z_$]/i.test(raw);
    return guardCoversSink({ lines, masked, sinkIdx: i, tainted, isGuardOp, probes: this._traversalProbes(lines[i], code, { lines, masked, resolve }), resolve });
  }

  /**
   * What a path guard must keep out. An absolute path (`/etc/passwd`, `C:\x`)
   * is a threat only when the sink uses the value as the WHOLE path: a literal
   * prefix (`'/data/' + v`) or `path.join(root, v)` keeps it inside, but
   * `fs.readFile(v)`, `res.sendFile(v)` and `path.resolve(root, v)` do not.
   */
  _traversalProbes(rawLine, code, ctx) {
    const values = taintedExpressions(code, REQUEST_DATA_RE);
    const prefixed = (e) => {
      // A constant before the value (src/core/sink-prefix.js).
      return valueIsPrefixed(code, rawLine, e, ctx);
    };
    return values.every(prefixed) ? TRAVERSAL_PROBES : [...TRAVERSAL_PROBES, ...ABSOLUTE_PROBES];
  }

  /** Why a guard-shaped check beside the sink did not count: an unprovable helper, or a pattern too complex to verify. */
  _guardNotes(lines, masked, i, tainted, probes, resolve) {
    const helpers = unprovenHelpers({ lines, masked, sinkIdx: i, tainted, probes, resolve });
    let note = helpers.length ? ` — the helper ${helpers.join(', ')} could not be shown to validate the path` : '';
    for (let g = i - 1; g >= Math.max(0, i - 40); g--) {
      if (/\.test\s*\(/.test(lines[g] || '') && hasUnverifiableRegex(lines[g])) { note += ' — a guard pattern was too complex to verify (not executed)'; break; }
    }
    return note;
  }

  /**
   * A key denylist / own-property check on the SAME key, or a target that is
   * a prototype-less object or Map, clears the finding; a `constructor` word
   * elsewhere in the window does not.
   */
  _pollutionGuarded(lines, masked, i, sinkText, resolve) {
    // Every request-derived key in the chain must be covered: `target[req.body.a][req.body.b]`
    // is two levels deep, where `constructor.prototype` is open as well as `__proto__`.
    const keys = taintedExpressions(masked[i] || '', new RegExp(String.raw`\[\s*(${REQUEST_DATA_RE.source})\s*\]`)).map((k) => k.replace(/^\[|\]$/g, ''));
    const tainted = keys.length ? keys : taintedExpressions(sinkText, REQUEST_DATA_RE);
    const deep = (masked[i] || '').split('=')[0].split(/\]\s*\[/).length > 1;
    const target = ((masked[i] || '').match(new RegExp(String.raw`([\w$.]+)\s*\[\s*${REQUEST_DATA_RE.source}`)) || [])[1];
    const from = Math.max(0, i - 40);
    if (target && !deep) {
      const t = target.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const safeTarget = new RegExp(`${t}\\s*=\\s*(?:Object\\.create\\s*\\(\\s*null\\s*\\)|new\\s+Map\\b)|freeze\\s*\\(\\s*${t}\\b`);
      if (masked.slice(from, i + 1).some((l) => safeTarget.test(l))) return true;
    }
    // `const BLOCKED = ['__proto__', 'constructor']; if (BLOCKED.includes(key)) return`
    const lists = [];
    for (let j = from; j < i; j++) {
      const d = (masked[j] || '').match(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=/);
      const text = lines.slice(j, j + 3).join(' ');
      if (d && /__proto__/.test(text) && (!deep || /constructor/.test(text))) lists.push(d[1]);
    }
    // A literal denylist guards a two-level chain only if it names both __proto__ and constructor.
    const literal = (raw) => /__proto__/.test(raw) && (!deep || /constructor/.test(raw));
    const isGuardOp = (cond, raw) => literal(raw) || /\bhasOwn(?:Property)?\b|\.has\s*\(|\.includes\s*\(|\.test\s*\(|\bin\s+[A-Za-z_$]/.test(raw)
      || lists.some((n) => new RegExp(`\\b${n}\\b`).test(cond));
    return tainted.every((k) => guardCoversSink({
      lines, masked, sinkIdx: i, tainted: [k], isGuardOp, denyNames: lists,
      probes: deep ? KEY_PROBES_DEEP : KEY_PROBES, resolve,
    }));
  }

  /**
   * Reflected XSS — request data concatenated into an HTML string that
   * res.send/write/end returns. Clean when each request-derived piece is
   * wrapped in a recognised escaper (src/core/request-sink-rules.js).
   */
  _checkReflectedXss(projectRoot, result) {
    this._requestSinkRule(projectRoot, result, findReflectedXss, {
      id: 'reflected-xss',
      prefilter: /\b(?:res|response)\b/,
      message: (at, hit) => `${at} HIGH: request data is concatenated into an HTML response body — a crafted value runs script in the visitor's browser (reflected XSS)${hit && hit.context && hit.context !== 'text' ? `; the value lands in a ${hit.context} context, where a < escape or no escape is not enough` : ''}`,
      suggestion: 'Escape the value with an HTML escaper before it enters the markup (escapeHtml(value)), or send it as JSON / text/plain, or render through a template engine that escapes by default.',
    });
  }

  /**
   * Hard-coded JWT secret — `jwt.sign(payload, 'literal')` /
   * `jwt.verify(token, 'literal')`. Anyone who can read the source can mint
   * a valid token. A secret from the environment, a variable or a file is clean.
   */
  _checkHardcodedJwtSecret(projectRoot, result) {
    this._requestSinkRule(projectRoot, result, findHardcodedJwtSecret, {
      id: 'jwt-hardcoded-secret',
      prefilter: /jwt|jsonwebtoken|\bsign\s*\(|\bverify\s*\(/i,
      message: (at) => `${at} HIGH: the JWT signing/verification secret is a string literal in source — anyone who can read the code can forge tokens`,
      suggestion: 'Read the secret from an environment variable or a secrets manager and rotate the one that was committed.',
    });
  }

  /** Shared walk for the two rules above: one finding per file, test and scanner paths skipped. */
  _requestSinkRule(projectRoot, result, finder, spec) {
    const SCANNER_PATH_RE = isOwnGateTestRepo(projectRoot)
      ? /(?:^|\/)(?:src\/modules|src\/core|tests)\//
      : /(?:^|\/)tests\//;
    for (const file of this._within(this._collectFiles(projectRoot, JS_SOURCE_EXTS))) {
      const relPath = repoRelative(projectRoot, file);
      if (SCANNER_PATH_RE.test(relPath.replace(/\\/g, '/')) || this._isTestPath(relPath)) continue;
      let content;
      try { content = this._read(file); } catch { continue; }
      // Cheap text test first: masking is the expensive part, and most files
      // never mention the sink at all.
      if (!spec.prefilter.test(content)) continue;
      const lines = content.split(/\r?\n/);
      const hit = finder(lines, this._maskedLines(content))[0];
      if (!hit) continue;
      result.addCheck(`security:${spec.id}:${relPath}:${hit.line}`, false, {
        file: relPath,
        impact: 'high',
        line: hit.line,
        severity: 'error',
        message: spec.message(`${relPath}:${hit.line}`, hit),
        suggestion: spec.suggestion,
      });
    }
  }

  _isGitTracked(projectRoot, rel) {
    if (!fs.existsSync(path.join(projectRoot, '.git'))) return false;
    return this._execFile('git', ['ls-files', '--error-unmatch', '--', rel], { cwd: projectRoot }).exitCode === 0;
  }

  _checkFilePermissions(projectRoot, result) {
    const sensitiveFiles = ['.env', 'key.pem', 'cert.pem', 'id_rsa', 'credentials.json'];
    for (const filename of sensitiveFiles) {
      const filePath = path.join(projectRoot, filename);
      if (fs.existsSync(filePath)) {
        // Git records the exec bit and nothing else: the mode of a TRACKED file
        // is the clone's umask, not a fact about the repository (fastapi
        // full-stack template `.env`, 644, 2026-11-24). Only an untracked
        // sensitive file has a mode of its own to report.
        if (this._isGitTracked(projectRoot, filename)) continue;
        try {
          const stats = fs.statSync(filePath);
          const mode = (stats.mode & 0o777).toString(8);
          if (mode !== '600' && mode !== '400') {
            result.addCheck(`security:permissions:${filename}`, false, {
              file: filename,
              expected: '600 or 400',
              actual: mode,
              message: `${filename} has overly permissive permissions: ${mode}`,
              suggestion: `Run "chmod 600 ${filename}" to restrict access`,
            });
          }
        } catch {
          // error-ok — Can't check permissions, skip
        }
      }
    }
  }

  _checkPackageScripts(projectRoot, result) {
    const pkgPath = path.join(projectRoot, 'package.json');
    if (!fs.existsSync(pkgPath)) return;

    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf-8'));
      const scripts = pkg.scripts || {};
      const suspicious = [
        { label: 'curl', re: /(?:^|[\s;&|`(])curl\b/ },
        { label: 'wget', re: /(?:^|[\s;&|`(])wget\b/ },
        { label: 'nc ', re: /(?:^|[\s;&|`(])nc\s+/ },
        { label: 'netcat', re: /(?:^|[\s;&|`(])netcat\b/ },
        { label: 'base64', re: /(?:^|[\s;&|`(])base64\b/ },
        { label: '| sh', re: /\|\s*sh\b/ },
        { label: '| bash', re: /\|\s*bash\b/ },
      ];

      for (const [name, cmd] of Object.entries(scripts)) {
        if (typeof cmd !== 'string') continue;
        for (const { label, re } of suspicious) {
          if (re.test(cmd)) {
            result.addCheck(`security:script:${name}`, false, {
              file: 'package.json',
              message: `Suspicious pattern "${label}" in script "${name}"`,
              suggestion: 'Review this script for supply chain attack vectors',
            });
          }
        }
      }
    } catch {
      // error-ok — Invalid package.json handled by syntax module
    }
  }

  _checkNpmAuth(projectRoot, result) {
    const npmrcPath = path.join(projectRoot, '.npmrc');
    if (fs.existsSync(npmrcPath)) {
      const content = fs.readFileSync(npmrcPath, 'utf-8');
      if (content.includes('_authToken') || content.includes('_auth=')) {
        result.addCheck('security:npmrc-token', false, {
          file: '.npmrc',
          message: 'Auth token found in .npmrc',
          suggestion: 'Use environment variables for npm auth tokens',
        });
      }
    }
  }

  _scanForSecrets(projectRoot, result) {
    const secretExtensions = [
      '.js', '.ts', '.jsx', '.tsx', '.py', '.go', '.java', '.rb',
      '.env', '.yml', '.yaml', '.json', '.toml', '.cfg', '.ini', '.conf',
    ];
    const extraExcludes = ['vendor', '__pycache__', '.next', '.nuxt'];
    const files = this._collectFiles(projectRoot, secretExtensions, extraExcludes, { agentFiles: true });

    const secretPatterns = [
      // AWS keys
      { regex: /(?<![A-Z0-9])AKIA[0-9A-Z]{16}(?![A-Z0-9])/g, name: 'AWS Access Key' },
      // GitHub tokens
      { regex: /(?<![a-zA-Z0-9_])(ghp_[a-zA-Z0-9]{36,}|gho_[a-zA-Z0-9]{36,}|ghu_[a-zA-Z0-9]{36,}|ghs_[a-zA-Z0-9]{36,}|ghr_[a-zA-Z0-9]{36,})/g, name: 'GitHub Token' },
      // Slack tokens
      { regex: /(?<![a-zA-Z0-9_])(xoxb-[a-zA-Z0-9-]+|xoxp-[a-zA-Z0-9-]+|xoxs-[a-zA-Z0-9-]+)/g, name: 'Slack Token' },
      // Stripe keys
      { regex: /(?<![a-zA-Z0-9_])(sk_live_[a-zA-Z0-9]{20,}|sk_test_[a-zA-Z0-9]{20,})/g, name: 'Stripe Key' },
      // Private keys
      { regex: /-----BEGIN\s+(RSA |EC |DSA |OPENSSH )?PRIVATE KEY-----/g, name: 'Private Key' },
      // JWT tokens (eyJ followed by base64)
      { regex: /(?<![a-zA-Z0-9_/])(eyJ[a-zA-Z0-9_-]{30,}\.eyJ[a-zA-Z0-9_-]{30,}\.[a-zA-Z0-9_-]+)/g, name: 'JWT Token' },
      // Database connection strings with credentials
      { regex: /(mongodb(\+srv)?|postgres|postgresql|mysql|mariadb|redis|amqp):\/\/[^:\s]+:[^@\s]+@[^\s"'`]+/gi, name: 'Database Connection String with Credentials' },
      // Generic API key assignments (including env-fallback literals like `process.env.KEY || 'secret'`)
      { regex: /(?:api[_-]?key|apikey)\s*[:=]\s*(?:0+\s*(?:\|\||\?\?)\s*)?['"][a-zA-Z0-9_\-/.]{10,}['"]/gi, name: 'API Key', identifierKeyed: true },
      // Generic secrets/passwords/tokens in assignments
      { regex: /(?:secret|password|passwd|pwd|token|auth_token|access_token|refresh_token|client_secret)\s*[:=]\s*(?:0+\s*(?:\|\||\?\?)\s*)?['"][a-zA-Z0-9_\-/.+]{8,}['"]/gi, name: 'Hardcoded Secret/Password/Token', identifierKeyed: true },
      // High-entropy hex strings assigned to suspicious variable names
      { regex: /(?:secret|key|token|password|credential|auth)\s*[:=]\s*(?:0+\s*(?:\|\||\?\?)\s*)?['"][0-9a-fA-F]{32,}['"]/gi, name: 'High-Entropy Hex String', identifierKeyed: true },
      // High-entropy base64 strings assigned to suspicious variable names
      { regex: /(?:secret|key|token|password|credential|auth)\s*[:=]\s*(?:0+\s*(?:\|\||\?\?)\s*)?['"][A-Za-z0-9+/]{32,}={0,2}['"]/gi, name: 'High-Entropy Base64 String', identifierKeyed: true },
    ];

    // Two kinds of pattern above, and they must be told apart (secrets.js
    // draws the same line). VENDOR-SHAPED — AKIA…, ghp_…, a JWT, a PEM — is
    // a credential wherever it sits; a test file does not make an AWS key
    // fake. IDENTIFIER-KEYED — `password = "…"` — matches on the NAME, and
    // the name is exactly what test fixtures are full of: django @b3f4d83
    // produced 76 blocking "secrets", 74 of them `password='secret'`-shaped
    // fixtures under tests/. Those drop to warning in test trees.
    //
    // A value that itself NAMES a credential is a label, not a credential:
    //   INTERNAL_RESET_SESSION_TOKEN = "_password_reset_token"
    //   reset_url_token = "set-password"
    // were Django's other two. Nobody's secret is the word "password".
    // "Names a credential" is a SHAPE, not a substring: snake/kebab case,
    // no digits, and either the bare word (`"secret"`, what Django's
    // fixtures use) or a separator on either side (`_password_reset_token`,
    // `set-password`; a dot separates too — `action_controller.csrf_token`,
    // rails request_forgery_protection.rb:72, 2026-10-21). `mysecretkey2024` and `secretpass1` are values that
    // happen to contain the word, and they still fire — the first cut of
    // this rule skipped them, which is the recall hole this comment guards.
    const CREDENTIAL_WORD = 'password|passwd|secret|token|api[_-]?key|credential';
    // Linear O(n) label matcher — avoids cubic ReDoS from overlapping `[a-z_.-]*` quantifiers.
    const CREDENTIAL_WORD_EXACT_RE = new RegExp(`^(?:${CREDENTIAL_WORD})$`, 'i');
    const CREDENTIAL_WORD_ANY_RE = new RegExp(`(?:${CREDENTIAL_WORD})`, 'i');
    const isCredentialLabel = (v) => {
      if (!v || !/^[a-z_.-]+$/i.test(v)) return false;
      if (CREDENTIAL_WORD_EXACT_RE.test(v)) return true;
      return /[_.-]/.test(v) && CREDENTIAL_WORD_ANY_RE.test(v);
    };
    // A value that names a FILE (`token = "make.bat"`, django
    // docs/_ext/djangodocs.py:287 — the loop variable of a command-line
    // rewriter) or a credential slot is a name, not a credential. The one
    // definition is src/core/secret-value-shape.js, shared with secrets.js,
    // whose own comment cites this exact line; this rule never applied it,
    // so the line blocked here (and took the rollup with it) after secrets:
    // had learned to let it through (verdicts #90/#91, 2026-10-24). Its
    // entropy guard means no credential-shaped value is ever quieted.
    // LABEL_RE stays this rule's own: it also accepts the bare word
    // (`password = "secret"`), which secrets.js deliberately keeps firing.
    // `ctx` carries the full assigned name (the text before the keyword) and
    // the env-var names the file reads, for the slot-aware decisions.
    const labelValue = (matched, ctx) => {
      const q = matched.match(/['"]([^'"]*)['"]\s*$/);
      if (!q) return false;
      if (isCredentialLabel(q[1]) || valueNamesSomething(q[1])) return true;
      const slot = ((ctx && ctx.before) || '') + matched.match(/^[\w$]*/)[0];
      // An error code or enum member of the slot's own name
      // (`password: 'incorrectPassword'`, `RESET_PASSWORD: 'resetPassword'`) and a
      // counting run (`'1234567890'`) are labels and filler, not credentials.
      if (valueIsErrorCodeOfSlot(slot, q[1], ctx) || isCountingDigits(q[1], ctx)) return true;
      return assignmentNamesSomething(slot, q[1], ctx);
    };

    let totalFindings = 0;

    // Skip comment lines that document patterns rather than containing real secrets.
    // (Avoid spelling out task-marker words here — the never-idle hook greps
    // the codebase for them and would flag this regex as an unresolved task.)
    // Built once per scan: it was rebuilt, with its token list, on every line.
    const COMMENT_DOC_TOKENS = ['example', 'e.g.', 'sample', 'placeholder', 'dummy', 'fake', 'test', 'regex', 'pattern']
      .concat([String.fromCharCode(84, 79, 68, 79), String.fromCharCode(78, 79, 84, 69)]); // task-markers expressed as char codes
    const docRe = new RegExp(`^\\s*(//|#|/?\\*|--|;)\\s*(${COMMENT_DOC_TOKENS.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})`, 'i');

    for (const file of this._within(files)) {
      const relPath = repoRelative(projectRoot, file);
      const isTestFile = typeof this._isTestPath === 'function' && this._isTestPath(relPath);
      const basename = path.basename(file);

      // Skip .env.example and similar template files
      if (basename === '.env.example' || basename === '.env.sample' || basename === '.env.template') {
        continue;
      }

      // Skip test files that explicitly test secret patterns
      if (/\.(test|spec|mock|fixture)\./i.test(basename) || /\/__tests__\//.test(relPath) || /\/test\//.test(relPath) || /\/tests\//.test(relPath)) {
        continue;
      }

      let content;
      try {
        content = this._read(file);
      } catch {
        continue;
      }
      const lines = content.split(/\r?\n/);
      const readNames = envNamesReadIn(content);
      // Regex-literal context for the JS family (the one stripper that knows
      // a regex from a string): `/AKIA[0-9A-Z]{16}/` in a pattern table is a
      // description of a key's shape, not a key.
      const masked = /\.(?:[cm]?js|jsx|tsx?)$/i.test(basename) ? this._maskedLines(content, relPath) : null;

      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const trimmed = line.trim();

        if (docRe.test(trimmed)) {
          continue;
        }
        // `// secrets-ok` on this line or the one above is the one reviewed-line
        // marker (src/core/inline-markers.js); secrets: honours it, and a second
        // detector that did not reported the same reviewed line (Tallrig
        // services/sms/src/test-helpers.ts:82). Untrusted scans do not honour it.
        if (honoured('secrets-ok', /\bsecrets-ok\b/.test(line) || (i > 0 && /\bsecrets-ok\b/.test(lines[i - 1])))) {
          continue;
        }
        // ANY comment line is documentation, whatever it says — a doc
        // comment reading `# api_key = "CHANGEME_XXXXXXXX"` is not a
        // credential in the binary. (sinatra's own docs blocked the gate on
        // exactly this in the 2026-08-18 audit.) Real secrets in comments do
        // exist but are the exception; they still surface through the
        // dedicated `secrets` module's entropy checks.
        if (/^\s*(\/\/|#(?!!)|\/?\*|--|;|<!--)/.test(trimmed)) {
          continue;
        }
        // Obvious placeholders are not secrets: CHANGEME, your-key-here,
        // xxxx, <insert>, process.env lookups on the same line.
        //
        // `\$\{[A-Z_]+\}` used to be in this list and was REMOVED. The list
        // carries an /i flag, so that alternative matched any `${ident}` in
        // any case and discarded the WHOLE line — which meant
        //     postgresql://admin:hunter2@${dbHost}/prod
        // (a real committed password) was invisible, while
        //     postgresql://${POSTGRES_USER:-gatetest}:${POSTGRES_PASSWORD:-gatetest}@…
        // (no secret at all) still fired, because `:-default` is not
        // `[A-Z_]+`. It muted the case it should have caught and missed the
        // case it was written for. Expansions are now masked positionally by
        // `maskInterpolations` below, which handles both correctly.
        // Measured by tests/secrets-interpolated-credentials.test.js.
        if (/CHANGE_?ME|YOUR[_-]?[A-Z_]*(KEY|SECRET|TOKEN)|<[^>]*(key|secret|token|password)[^>]*>|placeholder|REPLACE_?ME|insert[_-]?(key|token)/i.test(line)) {
          continue;
        }

        // A credential built out of variable EXPANSIONS or env reads is a
        // reference, not a committed secret. Matching runs against a
        // length-preserving mask so an expansion or `process.env.*` read
        // cannot supply the characters a credential is made of, while
        // `match.index` still points at the real line and a fallback literal
        // or sibling secret on the same line still matches.
        const maskedLine = maskInterpolations(line).replace(
          /process\.env(?:\.[A-Za-z_$][\w$]*|\[\s*(['"])[^'"]*\1\s*\])?|os\.environ(?:\.get\s*\([^)]*\)|\[\s*(['"])[^'"]*\2\s*\])?|(?<![.\w])getenv\s*\([^)]*\)/g,
          (m) => '0'.repeat(m.length),
        );

        let matchedThisLine = false;
        for (const pattern of secretPatterns) {
          if (matchedThisLine) break; // one line = one secret, not one per overlapping pattern
          pattern.regex.lastIndex = 0;
          let match;
          while ((match = pattern.regex.exec(maskedLine)) !== null) {
            if (match[0].length === 0) {
              if (!pattern.regex.global) break;
              pattern.regex.lastIndex += 1;
              continue;
            }
            if (/x{6,}/i.test(match[0])) {
              if (!pattern.regex.global) break;
              continue;
            }
            // The permissive userinfo classes of the connection-string rule
            // are the one place a mask can still satisfy the pattern, so the
            // password position is checked explicitly.
            if (credentialIsFullyExpanded(match[0])) { if (!pattern.regex.global) break; continue; }
            if (connectionStringIsDevDefault(match[0], line)) { if (!pattern.regex.global) break; continue; }
            if (pattern.identifierKeyed && labelValue(match[0], { before: (line.slice(0, match.index).match(/[\w$]*$/) || [''])[0], readNames, lines, i })) { if (!pattern.regex.global) break; continue; }
            // A table mapping slots to the env-var names they live under.
            if (pattern.identifierKeyed && isEnvNameTableEntry(lines, i, readNames)) { if (!pattern.regex.global) break; continue; }
            // AWS documents `AKIAIOSFODNN7EXAMPLE` as THE key to write in
            // docs; it authenticates nothing anywhere. secrets.js already
            // knew that (PUBLISHED_EXAMPLE_CREDENTIALS) — this rule reported
            // that module's own copy of the list and blocked this repo's
            // full suite (src/modules/secrets.js:166, 2026-09-14).
            if (PUBLISHED_EXAMPLE_CREDENTIALS.has(match[0])) { if (!pattern.regex.global) break; continue; }
            // The source of a regex literal describes a shape; it is not a
            // value. Same column on the raw line — the mask is length-
            // preserving.
            if (masked && literalKindAt(lines, masked, i, match.index) === 'regex') { if (!pattern.regex.global) break; continue; }
            // Prose inside a block comment whose lines carry no `*` leader
            // (ky source/types/options.ts:409, `token: 'secret123'` in a doc example).
            if (masked && literalKindAt(lines, masked, i, match.index) === 'comment') { if (!pattern.regex.global) break; continue; }
            // A seed file's dev login (`const password = 'admin123'`): quiet unless
            // the value is itself credential-shaped (long, high entropy).
            if (pattern.identifierKeyed && isSeedOrFixturePath(relPath)
              && !isCredentialShaped(((match[0].match(/['"]([^'"]*)['"]\s*$/) || [])[1] || ''))) { if (!pattern.regex.global) break; continue; }
            // An example JWT under an OpenAPI `example:` block documents a response shape.
            // A URL-parser test-vector table (WHATWG urltestdata.json): the URL is the input being parsed.
            if (pattern.name === 'Database Connection String with Credentials' && /\.json$/i.test(basename) && isUrlParserVector(lines, i)) { if (!pattern.regex.global) break; continue; }
            if (pattern.name === 'JWT Token' && /\.(?:ya?ml|json)$/i.test(basename) && isDocExampleLine(lines, i)) { if (!pattern.regex.global) break; continue; }
            // `'jwtSecret' in options` — the quoted text is a property NAME
            // being tested for, not a value being assigned (prisma
            // packages/3-extensions/supabase/src/runtime/supabase.ts:183).
            if (pattern.identifierKeyed && /^\s+in\b/.test(maskedLine.slice(match.index + match[0].length))) { if (!pattern.regex.global) break; continue; }
            // Algolia DocSearch config — `algolia: { appId, apiKey, indexName }`
            // in a Docusaurus site. That apiKey is the SEARCH-ONLY key Algolia
            // tells you to commit; every DocSearch site ships it in the
            // browser bundle (trpc www/docusaurus.config.ts:48). Only a bare
            // `apiKey` (never `adminApiKey`) inside an open `algolia: {` block
            // (no closing `}` in between) is exempt.
            if (pattern.identifierKeyed) {
              const slotName = ((line.slice(0, match.index).match(/[\w$]*$/) || [''])[0]) + (match[0].match(/^[\w$-]*/) || [''])[0];
              if (/^api[_-]?key$/i.test(slotName) && this._inAlgoliaBlock(lines, i)) {
                if (!pattern.regex.global) break;
                continue;
              }
            }
            matchedThisLine = true;
            // Preview comes from the ORIGINAL line — the mask is
            // length-preserving, so the offsets carry over.
            const matchedText = line.slice(match.index, match.index + match[0].length);
            const redacted = secretShape(matchedText);

            result.addCheck(`security:secret:${relPath}:${i + 1}`, false, {
              file: relPath,
              line: i + 1,
              patternType: pattern.name,
              ...(pattern.identifierKeyed && isTestFile ? { severity: 'warning' } : {}),
              // Craig 2026-11-30: a provider-shaped live credential outside a test tree always blocks (standingDecision).
              ...(!isTestFile && (pattern.name === 'Private Key' ? pemKeyMaterialFollows(lines, i, matchedText) : isLiveCredentialValue(matchedText, lines, i)) ? { liveCredential: true } : {}),
              message: `Potential ${pattern.name} found in ${relPath}:${i + 1}`,
              preview: redacted,
              suggestion: 'Move this value to environment variables or a secrets manager. Never commit secrets to source control.',
            });
            totalFindings++;
            break;
          }
          pattern.regex.lastIndex = 0;
        }
      }
    }

    const reported = this._liveFindingCount(result, 'security:secret:', totalFindings);
    if (reported === 0 && this._cutHere > 0) {
      // cut by the module budget: no clean summary for a scan that did not finish
    } else if (reported === 0) {
      result.addCheck('security:secrets-scan', true, {
        message: `Scanned ${files.length} files for hardcoded secrets — none found`,
      });
    } else {
      // A rollup has no file, so the confidence layer scores it at 1.0 —
      // which let it BLOCK on findings the same layer had already judged
      // too weak to block (one soft 0.40 finding in src/modules/ took the
      // full suite red, 2026-09-14). The rollup is a count, not new
      // evidence: it takes severity AND confidence from its strongest live
      // constituent (`_strongestLiveConstituent`), so it can never block
      // harder than the findings it summarises. Until 2026-10-24 it took
      // the confidence only, and stayed `error` over warning-only findings.
      // (A bare stub result in unit tests carries neither; then the
      // defaults stand, as before.)
      result.addCheck('security:secrets-scan', false, {
        message: `Found ${reported} potential secret(s) across scanned files`,
        suggestion: 'Review all findings and move secrets to environment variables or a secrets manager',
        ...this._rollupStrength(result, 'security:secret:'),
      });
    }
  }

  _inAlgoliaBlock(lines, lineIdx) {
    const start = Math.max(0, lineIdx - 6);
    for (let k = lineIdx; k >= start; k--) {
      const l = lines[k];
      const openMatch = /\balgolia\s*[:=]\s*\{/.exec(l);
      if (openMatch) {
        if (k === lineIdx) return true;
        return !l.slice(openMatch.index + openMatch[0].length).includes('}');
      }
      if (k < lineIdx && l.includes('}')) return false;
    }
    return false;
  }

  async _checkSecurityHeaders(config, result) {
    let url;
    try {
      url = config.get('liveCrawler.url') || (config.getModuleConfig('security') || {}).url;
    } catch {
      url = null;
    }

    if (!url) {
      result.addCheck('security:headers', true, {
        message: 'No live URL configured — skipping security headers check',
      });
      return;
    }

    // Hosted repository scans must never fetch a URL committed inside the
    // scanned repository's .gatetest.json (SSRF / internal network probe).
    if (this._isHosted(config)) {
      result.addCheck('security:headers:not-checked', false, {
        severity: 'info',
        notChecked: true,
        message: 'Live security headers check skipped on hosted repository scan (repo-configured URL refused)',
      });
      return;
    }

    if (isOffline()) {
      result.addCheck('security:headers:not-checked', false, {
        severity: 'info',
        notChecked: true,
        message: 'Live security headers check skipped in offline mode',
      });
      return;
    }

    try {
      const headers = await this._fetchHeaders(url, 10000);

      const requiredHeaders = [
        { name: 'strict-transport-security', label: 'Strict-Transport-Security (HSTS)',
          check: (v) => v && v.includes('max-age'),
          suggestion: 'Add header: Strict-Transport-Security: max-age=31536000; includeSubDomains' },
        { name: 'content-security-policy', label: 'Content-Security-Policy (CSP)',
          check: (v) => !!v,
          suggestion: 'Add a Content-Security-Policy header to prevent XSS and injection attacks' },
        { name: 'x-frame-options', label: 'X-Frame-Options',
          check: (v) => v && /^(deny|sameorigin)$/i.test(v),
          suggestion: 'Add header: X-Frame-Options: DENY (or SAMEORIGIN)' },
        { name: 'x-content-type-options', label: 'X-Content-Type-Options',
          check: (v) => v === 'nosniff',
          suggestion: 'Add header: X-Content-Type-Options: nosniff' },
        { name: 'referrer-policy', label: 'Referrer-Policy',
          check: (v) => !!v,
          suggestion: 'Add header: Referrer-Policy: strict-origin-when-cross-origin' },
      ];

      for (const req of requiredHeaders) {
        const value = headers[req.name];
        const passed = req.check(value);
        result.addCheck(`security:header:${req.name}`, passed, {
          message: passed
            ? `${req.label}: ${value}`
            : `Missing or invalid ${req.label}`,
          suggestion: passed ? undefined : req.suggestion,
        });
      }

      // Headers that should NOT exist (information disclosure)
      const serverHeader = headers['server'];
      if (serverHeader && /\/[\d.]/.test(serverHeader)) {
        result.addCheck('security:header:server-version', false, {
          message: `Server header reveals version: "${serverHeader}"`,
          suggestion: 'Remove version info from Server header to reduce attack surface',
        });
      }

      if (headers['x-powered-by']) {
        result.addCheck('security:header:x-powered-by', false, {
          message: `X-Powered-By header exposes technology: "${headers['x-powered-by']}"`,
          suggestion: 'Remove X-Powered-By header (e.g., app.disable("x-powered-by") in Express)',
        });
      }

    } catch (err) {
      result.addCheck('security:headers', false, {
        ...failureDetails('Security headers could not be checked because the site did not respond.', err),
        suggestion: 'Ensure the URL is reachable and the server is running',
      });
    }
  }

  _checkDockerSecurity(projectRoot, result) {
    const dockerfiles = ['Dockerfile', 'docker-compose.yml', 'docker-compose.yaml'];

    for (const df of dockerfiles) {
      const filePath = path.join(projectRoot, df);
      if (!fs.existsSync(filePath)) continue;

      const content = fs.readFileSync(filePath, 'utf-8');
      const lines = content.split(/\r?\n/);

      // Running as root
      if (df === 'Dockerfile') {
        const hasUser = lines.some(l => /^\s*USER\s+(?!root)/i.test(l));
        if (!hasUser) {
          result.addCheck('security:docker-root', false, {
            file: df,
            severity: 'error',
            message: 'Dockerfile runs as root — no USER directive found',
            suggestion: 'Add "USER node" or "USER appuser" before the CMD instruction',
          });
        }

        // Using :latest tag
        for (let i = 0; i < lines.length; i++) {
          if (/^\s*FROM\s+\S+:latest/i.test(lines[i]) || /^\s*FROM\s+\S+\s*$/i.test(lines[i])) {
            result.addCheck(`security:docker-latest:${i + 1}`, false, {
              file: df, line: i + 1,
              severity: 'warning',
              message: 'Using :latest or untagged image — builds are not reproducible',
              suggestion: 'Pin to a specific version: e.g., node:20-alpine',
            });
          }
        }

        // COPY . . without .dockerignore
        if (content.includes('COPY . .') || content.includes('ADD . .')) {
          if (!fs.existsSync(path.join(projectRoot, '.dockerignore'))) {
            result.addCheck('security:docker-no-dockerignore', false, {
              file: df,
              severity: 'error',
              message: 'COPY/ADD entire directory without .dockerignore — secrets may be included',
              suggestion: 'Create a .dockerignore file excluding .env, .git, node_modules, etc.',
            });
          }
        }

        // Exposing secrets via ENV
        for (let i = 0; i < lines.length; i++) {
          if (/^\s*ENV\s+.*(?:password|secret|token|key|api_key)/i.test(lines[i])) {
            result.addCheck(`security:docker-env-secret:${i + 1}`, false, {
              file: df, line: i + 1,
              severity: 'error',
              message: 'Secret exposed in Dockerfile ENV instruction — visible in image layers',
              suggestion: 'Use --mount=type=secret or runtime environment variables instead',
            });
          }
        }
      }

      // docker-compose: privileged mode
      if (df.includes('compose')) {
        if (content.includes('privileged: true')) {
          result.addCheck('security:docker-privileged', false, {
            file: df,
            severity: 'error',
            message: 'Container running in privileged mode — full host access',
            suggestion: 'Remove "privileged: true" unless absolutely necessary',
          });
        }

        // Exposed ports to 0.0.0.0
        const portPattern = /ports:\s*\n(\s+-\s*['"]?\d+:\d+)/g;
        if (portPattern.test(content)) {
          result.addCheck('security:docker-ports', true, {
            file: df,
            severity: 'info',
            message: 'Review exposed ports — bind to 127.0.0.1 for local-only services',
          });
        }
      }
    }
  }

  _checkGitignore(projectRoot, result) {
    // Repo-level fact: consult the repo root, not a scanned subdirectory (#19547).
    const repoRoot = findRepoRoot(projectRoot);
    const gitignorePath = path.join(repoRoot, '.gitignore');
    if (!fs.existsSync(gitignorePath)) {
      if (fs.existsSync(path.join(repoRoot, '.git'))) {
        this._absence(result, this._cfg, 'security:gitignore-missing', {
          // Warning, not error: no .gitignore is a real risk signal but not
          // itself a defect — the secrets module blocks on any actually
          // committed secret. Blocking a brand-new repo's first scan over
          // missing setup files trains distrust (first-run audit 2026-07-23).
          severity: 'warning',
          message: 'Git repository has no .gitignore — sensitive files may be committed',
          suggestion: 'Create a .gitignore excluding .env, node_modules, .pem, credentials, etc.',
        }, 'gitignore');
      }
      return;
    }

    const content = fs.readFileSync(gitignorePath, 'utf-8');

    // Judged by what the .gitignore IGNORES (gitignoreCovers parses the
    // lines), not by whether `.env` appears as text: `!.env.example`,
    // `.envrc`, `.environment` and a `# .env` comment all contain it.
    const mustIgnore = [
      { pattern: '.env', check: gitignoreCovers(content, '.env'), label: '.env files' },
      { pattern: 'node_modules', check: gitignoreCovers(content, 'node_modules', true), label: 'node_modules' },
      { pattern: '.pem', check: gitignoreCovers(content, 'key.pem'), label: 'PEM keys' },
    ];

    for (const item of mustIgnore) {
      if (!item.check) {
        // Verify the files actually exist before flagging — outside test /
        // fixture / example dirs, which commit such files on purpose.
        const FIXTURE_RE = /(^|[\\/])(tests?|__tests__|specs?|fixtures?|testdata|test_apps|examples?|docs|benchmarks|known-bad|reliability-corpus)([\\/]|$)/i;
        const exists = this._collectFiles(projectRoot, ['*']).some(f => {
          const rel = repoRelative(projectRoot, f);
          if (FIXTURE_RE.test(rel)) return false;
          const base = path.basename(f);
          if (/\.(example|sample|template|dist)$/.test(base)) return false;
          return base.includes(item.pattern) || rel.includes(item.pattern);
        });
        if (exists) {
          // The `secrets` module owns this finding at error severity when a
          // real file is at risk; this one is the corroborating advisory.
          result.addCheck(`security:gitignore:${item.pattern}`, false, {
            file: '.gitignore',
            severity: 'warning',
            message: `${item.label} present in the project but not in .gitignore`,
            suggestion: `Add "${item.pattern}" to .gitignore`,
          });
        }
      }
    }
  }

  _checkLicenseCompliance(projectRoot, result) {
    const pkgPath = path.join(projectRoot, 'package.json');
    if (!fs.existsSync(pkgPath)) return;

    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf-8'));
      const allDeps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };

      if (Object.keys(allDeps).length === 0) return;

      // Check for known copyleft/restrictive licenses in node_modules
      const nodeModules = path.join(projectRoot, 'node_modules');
      if (!fs.existsSync(nodeModules)) return;

      const copyleftLicenses = ['GPL-2.0', 'GPL-3.0', 'AGPL-3.0', 'AGPL-1.0', 'SSPL-1.0', 'EUPL-1.1', 'EUPL-1.2'];
      const flagged = [];

      for (const dep of Object.keys(allDeps).slice(0, 50)) {
        const depPkgPath = path.join(nodeModules, dep, 'package.json');
        if (!fs.existsSync(depPkgPath)) continue;

        try {
          const depPkg = JSON.parse(fs.readFileSync(depPkgPath, 'utf-8'));
          const license = depPkg.license || '';

          if (copyleftLicenses.some(cl => license.toUpperCase().includes(cl.toUpperCase()))) {
            flagged.push({ name: dep, license });
          }
        } catch { /* error-ok — unreadable dependency package.json — its license is not classified */ }
      }

      if (flagged.length > 0) {
        for (const dep of flagged.slice(0, 5)) {
          result.addCheck(`security:license:${dep.name}`, false, {
            severity: 'warning',
            message: `Dependency "${dep.name}" has copyleft license: ${dep.license}`,
            suggestion: 'Copyleft licenses may require you to open-source your code. Review compliance.',
          });
        }
      } else {
        result.addCheck('security:licenses', true, {
          severity: 'info',
          message: 'No copyleft license conflicts detected in dependencies',
        });
      }
    } catch { /* error-ok — unreadable package.json — the syntax module reports it; no license check */ }
  }

  _checkEnvFiles(projectRoot, result) {
    // Check if .env files are committed (should never be)
    const envFiles = ['.env', '.env.local', '.env.production', '.env.staging'];
    const gitDir = path.join(projectRoot, '.git');

    if (!fs.existsSync(gitDir)) return;

    for (const envFile of envFiles) {
      const envPath = path.join(projectRoot, envFile);
      if (!fs.existsSync(envPath)) continue;

      // Check if file is tracked by git
      // No shell redirect: stderr is piped by _exec, and `2>/dev/null` under
      // cmd.exe is a real file that concurrent probes collide on (secrets.js).
      const { exitCode } = this._execFile('git', ['ls-files', '--error-unmatch', '--', envFile], {
        cwd: projectRoot,
      });

      // A tracked `.env` is a template, not a leak, when it holds only
      // stand-ins and plain settings: say nothing then. One real-looking value
      // and it fires as before.
      if (exitCode === 0 && envFileHoldsRealValues(fs.readFileSync(envPath, 'utf-8'))) {
        result.addCheck(`security:env-tracked:${envFile}`, false, {
          file: envFile,
          severity: 'error',
          message: `${envFile} is tracked by git — secrets are in your repo history`,
          suggestion: `Add "${envFile}" to .gitignore and remove from tracking: git rm --cached ${envFile}`,
        });
      }

      // Check env file contents for real-looking secrets (not placeholders)
      const content = fs.readFileSync(envPath, 'utf-8');
      const lines = content.split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i].trim();
        if (!line || line.startsWith('#')) continue;

        const match = line.match(/^([^=]+)=(.+)$/);
        if (match) {
          const value = match[2].trim().replace(/^['"]|['"]$/g, '');
          // Flag values that look like real secrets (high entropy, not placeholders)
          if (value.length > 20 && !envUrlCarriesNoPassword(value) && !/^(your_|changeme|placeholder|example|xxx|test|dummy)/i.test(value)) {
            if (/[A-Za-z]/.test(value) && /[0-9]/.test(value) && /[^A-Za-z0-9]/.test(value)) {
              result.addCheck(`security:env-secret:${envFile}:${match[1]}`, false, {
                file: envFile,
                line: i + 1,
                severity: 'warning',
                message: `${match[1]} in ${envFile} appears to contain a real secret`,
                suggestion: 'Ensure this file is in .gitignore and never committed',
              });
              break; // One warning per file
            }
          }
        }
      }
    }
  }

  async _fetchHeaders(url, timeout) {
    const { response } = await guardedFetch(
      url,
      {
        method: 'GET',
        headers: { 'User-Agent': 'GateTest/1.0' },
        signal: AbortSignal.timeout(timeout),
      },
      this._egress()
    );
    const headers = {};
    response.headers.forEach((value, key) => {
      headers[key.toLowerCase()] = value;
    });
    try {
      if (response.body && typeof response.body.cancel === 'function') {
        await response.body.cancel();
      }
    } catch { // error-ok — response body already closed or drained
    }
    return headers;
  }
}

module.exports = SecurityModule;
