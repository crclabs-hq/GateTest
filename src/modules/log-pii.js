/**
 * Logging Hygiene / PII-in-Logs Detector Module.
 *
 * The GDPR / CCPA / PCI-DSS violation that ships in every codebase
 * at some point: `console.log(req.body)` on the login route.
 * `logger.info(user)` on a "successful auth" line. `log.debug(\`req
 * headers: ${JSON.stringify(headers)}\`)`. Every one of those lines
 * writes a password, an Authorization bearer token, a session
 * cookie, a credit-card number, or a social-security number into a
 * log-aggregation stack that ships to Datadog / Splunk / Elastic
 * where seventeen engineers and four contractors can grep it.
 *
 * Real postmortems:
 *   - Facebook 2019: ~600M plaintext passwords in internal logs.
 *   - Twitter 2018: 330M plaintext passwords in internal logs.
 *   - GitHub 2018: 10M plaintext passwords in internal logs.
 *   - Robinhood 2019: multi-year stored plaintext passwords in
 *     internal logs.
 *
 * The pattern is always the same: a well-intentioned "let's log
 * the request for debugging" line made it to prod and nobody
 * noticed the request body contained credentials.
 *
 * We target four high-precision shapes:
 *
 *   1. Logger call with an explicitly sensitive identifier argument:
 *      `console.log(password)`, `logger.info(token)`,
 *      `log.debug(apiKey)`, `console.warn(authorization)`.
 *      These are near-certain bugs.
 *
 *   2. Logger call with a request / body / headers / user object
 *      as a direct argument or via `JSON.stringify(...)`.
 *      `console.log(req)`, `logger.info(req.body)`,
 *      `log.debug(JSON.stringify(user))`, `console.warn(headers)`.
 *      Any of these can leak PII or auth material depending on
 *      the request shape.
 *
 *   3. Logger call with a template-string interpolation of a
 *      sensitive identifier or object:
 *      `log.info(\`user=${user}\`)`, `console.log(\`req: ${req.body}\`)`.
 *
 *   4. `dump()` / `pp()` / `pprint()` / `print(...)` in Python on
 *      sensitive names (entry-level bug; we flag it warning).
 *
 * Rules:
 *
 *   error:   Logger call with a sensitive identifier (password,
 *            token, apiKey, secret, credential, authorization,
 *            cookie, ssn, creditCard, cvv, pin).
 *            (rule: `log-pii:sensitive-arg:<rel>:<line>`)
 *
 *   warning: Logger call with a request / body / user / headers
 *            object as a direct argument.
 *            (rule: `log-pii:object-dump:<rel>:<line>`)
 *
 *   warning: Logger call with JSON.stringify(...) of a sensitive
 *            or request-shaped object.
 *            (rule: `log-pii:stringify-dump:<rel>:<line>`)
 *
 *   warning: Python print(...) on a sensitive identifier.
 *            (rule: `log-pii:py-print-sensitive:<rel>:<line>`)
 *
 *   error:   Log injection (CWE-117) — a value bound straight from
 *            `req.body|query|params|headers|cookies` written RAW to
 *            `console.*` in the same function (bare, `+` operand or
 *            `${}` hole; not wrapped in any call, not validated first).
 *            Application code only — tests and example/demo directories
 *            are skipped. src/core/log-injection.js; NodeGoat A1-3,
 *            app/routes/session.js:64.
 *            (rule: `log-pii:log-injection:<rel>:<line>`)
 *
 * Suppressions:
 *   - `// log-safe` / `# log-safe` on same or preceding line.
 *   - Test / spec / fixture paths downgrade error → warning.
 *   - Operator CLIs (`bin/`, `scripts/`, `cli/`, or a shebang `#!` first
 *     line) are skipped entirely (issue #771, GT-12): a CLI that prints an
 *     argument the operator just typed on the same terminal —
 *     `console.log(token)` in `bin/rotate-api-key.js` echoing the `--token`
 *     it was invoked with — is not the log-aggregation leak this module
 *     exists to catch. The identical `console.log(token)` in application
 *     code under `src/` still fires; the exemption is the FILE's role
 *     (an interactive, human-operated tool), not the identifier.
 *
 * Competitors:
 *   - ESLint has nothing.
 *   - Pylint has nothing.
 *   - Semgrep has a handful of rules with high FP.
 *   - SonarQube has one PHP-only rule on `var_dump`.
 *   - Snyk Code catches some but requires their SaaS.
 *   - Nothing unifies JS + Python + template-string + stringify-
 *     dump + sensitive-identifier + object-dump at the gate.
 *
 * TODO(gluecron): host-neutral — pure static scan.
 */

const BaseModule = require('./base-module');
const fs = require('fs');
const path = require('path');
const { repoRelative } = require('../core/repo-path');
const { isOperatorCliFile } = require('../core/operator-cli');
const { isIllustrationPath } = require('../core/scan-scope');
const { findLogInjection } = require('../core/log-injection');
const { nameTokens } = require('../core/password-rules');
const { splitTopLevel } = require('../core/source-strip');

const JS_EXTS = new Set([
  '.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx', '.mts', '.cts',
]);
const PY_EXTS = new Set(['.py']);


const SUPPRESS_RE = /\blog-safe\b/;

// Sensitive identifier names — arguments named these are nearly
// always direct credentials or PII.
const SENSITIVE_RE =
  /^(password|passwd|pwd|token|tokens|apikey|api_key|apiToken|api_token|secret|secrets|credential|credentials|authorization|auth|accessToken|access_token|refreshToken|refresh_token|idToken|id_token|jwt|bearer|cookie|cookies|session|sessionid|session_id|ssn|socialSecurity|social_security|creditCard|credit_card|cardNumber|card_number|cvv|cvc|pin|privateKey|private_key|pass|userPassword|user_password)$/i;

// Object-like identifiers that commonly carry PII or credentials.
// A logger call with one of these as the entire argument is a
// PII-leak smell. We deliberately exclude highly-ambiguous names
// like `event`, `context`, `data`, `input`, `row` because they
// are as often used for string labels or primitive values as for
// full-dump objects — the FP rate is too high.
const OBJECT_DUMP_RE =
  /^(req|request|body|payload|user|member|account|profile|customer|headers?|cookies?|authHeader|session|formData|formdata)$/i;

// A member chain read whole in a template hole: `${req.body.password}`,
// `${user.password}`, `${a?.b.c}`. A call (`${redact(x)}`), an operator
// (`${x ? 'set' : 'unset'}`) or a computed key is not a chain, so a redacted
// or summarised value stays quiet.
const CHAIN_HOLE_RE = /\$\{\s*((?:[A-Za-z_$][\w$]*\s*\??\.\s*)+[A-Za-z_$][\w$]*)\s*\}/g;
// The last segment of a chain that names a credential wherever it sits. Not
// `token` / `session` / `auth` / `pass` / `pin` on their own: `${err.token}` is
// a lexer token and `${result.pass}` a test verdict — those need a request root.
const CREDENTIAL_TAIL_RE = /^(?:password|passwd|pwd|userPassword|user_password|secret|clientSecret|client_secret|apiKey|api_key|accessToken|access_token|refreshToken|refresh_token|idToken|id_token|privateKey|private_key|authorization|creditCard|credit_card|cardNumber|card_number|cvv|cvc|ssn)$/i;
const REQUEST_ROOT_RE = /^(?:req|request)$/i;

// WHAT a chain that ends in a credential name is read from (review of PR 7295:
// `${errors.password}`, `${messages.secret}`, `${schema.password}` are
// validation text, not a credential). The model is the one the FIRST 7295
// commit had, with the label exemptions kept: ANY chain ending in a credential
// name fires UNLESS a label or validation segment (`errors`, `messages`,
// `schema`, `i18n`, `t`, `mask`, ...) sits before the last. Judged by NAME
// TOKENS (`fieldErrors` -> field, errors), never substrings. 7295 narrowed it
// to "the root must hold a runtime value" and lost `${form.password}`,
// `${dto.password}`, `${payload.password}`, `${creds.password}` and
// `${result.password}` (GT-F.82): a credential read by name is the leak
// whatever the receiver is called, and a root allow-list can never name them
// all. `form`, `dto`, `payload`, `creds`, `result` and `state` are NOT labels.
//   `${err.secret}` is quiet (`err` is a label); `${result.pass}` is quiet (`pass`
//   alone is not a credential tail). `${config.secret}` stays a TRUE POSITIVE:
//   the live secret reaches the log aggregation exactly as `${user.password}` does.
const LABEL_TOKENS = new Set([
  'errors', 'error', 'err', 'errs', 'messages', 'message', 'msg', 'labels', 'label', 'field', 'fields', 'mask', 'masked',
  'schema', 'rules', 'rule', 'placeholder', 'placeholders', 'i18n', 't',
  'validation', 'validations', 'validator', 'strings', 'translation', 'translations', 'locale', 'locales',
  'copy', 'text', 'texts', 'hint', 'hints', 'help', 'title', 'name', 'type',
]);
// `route` / `routes` are labels too (`${route.password}` is a path string) but a
// route object also carries request data: `${route.params.password}`,
// `${route.query.password}`, `${routes.body.password}` are the request's own
// credential, so a request-data segment AFTER a route label re-arms the chain.
// (Cheaper than dropping the labels: `route.password` stays quiet, the re-arm
// is a four-line state machine, and no other label re-arms: `errors.body.password`
// is still validation text.)
const ROUTE_TOKENS = new Set(['route', 'routes']);
const REQUEST_DATA_TOKENS = new Set(['params', 'query', 'body']);
const hasToken = (segment, set) => nameTokens(segment).some((t) => set.has(t));

// `process.env.<NAME>` reads the live secret when NAME ends in a credential
// word: STRIPE_SECRET, API_TOKEN, DB_PASSWORD, SMTP_PASS. The word must be the
// LAST name token (`TOKEN_TTL`, `SECRET_PATH`, `KEY_ID` name something else).
// `PASS` counts only as a whole token (`DB_PASS`; not `PASSPORT_*`, `BYPASS`).
//   A trailing KEY is the weak word (CACHE_KEY, SORT_KEY, S3_KEY name a cache
//   entry, a sort column, an object path): it fires only with another
//   credential-ish token beside it (`API_KEY`, `JWT_SECRET_KEY`, `STRIPE_KEY`).
//   PRECEDENCE, first match wins:
//     1. PUBLIC / PUBLISHABLE in the name: quiet, public by its own words.
//     2. a credential word other than KEY at the end (SECRET, TOKEN, PASSWORD,
//        PASS...): fires. The client tokens below name keys that ship in a
//        browser bundle; no vendor ships a TOKEN or SECRET there by design, so
//        `FIREBASE_TOKEN`, `FIREBASE_CI_TOKEN`, `MAPS_TOKEN`, `SITE_TOKEN` fire.
//     3. a trailing KEY with a SECRET-ONLY token (secret, private, service,
//        admin, signing, encryption, master): fires. `FIREBASE_PRIVATE_KEY` and
//        `SUPABASE_SERVICE_ROLE_KEY` are secrets whatever vendor they name.
//     4. a trailing KEY with a public-by-design client token (anon, site, maps,
//        firebase, client+id): quiet. `SUPABASE_ANON_KEY`, `RECAPTCHA_SITE_KEY`,
//        `GOOGLE_MAPS_API_KEY`, `FIREBASE_API_KEY` ship in the browser bundle.
//     5. a trailing KEY beside any other companion: fires. `API_KEY` fires.
const ENV_CREDENTIAL_WORDS = new Set(['secret', 'secrets', 'token', 'password', 'passwd', 'pwd', 'pass', 'private', 'passphrase', 'credential', 'credentials']);
const ENV_KEY_COMPANIONS = new Set(['api', 'secret', 'private', 'access', 'auth', 'signing', 'encryption', 'master', 'service', 'admin', 'webhook', 'jwt', 'stripe', 'ssh', 'hmac', 'deploy', 'app', 'license']);
const ENV_SECRET_ONLY = new Set(['secret', 'private', 'service', 'admin', 'signing', 'encryption', 'master']);
const ENV_PUBLIC_BY_NAME = new Set(['public', 'publishable']);
const ENV_PUBLIC_BY_DESIGN = new Set(['anon', 'site', 'maps', 'firebase']);
function envNameIsCredential(name) {
  const toks = nameTokens(name);
  if (toks.length === 0 || toks.some((t) => ENV_PUBLIC_BY_NAME.has(t))) return false;
  const last = toks[toks.length - 1];
  if (ENV_CREDENTIAL_WORDS.has(last)) return true;
  const head = toks.slice(0, -1);
  if (last !== 'key' || !head.some((t) => ENV_KEY_COMPANIONS.has(t))) return false;
  if (head.some((t) => ENV_SECRET_ONLY.has(t))) return true;
  return !(head.some((t, i) => t === 'client' && head[i + 1] === 'id') || head.some((t) => ENV_PUBLIC_BY_DESIGN.has(t)));
}

/** Do the segments before the credential name make the chain label text (see LABEL_TOKENS, ROUTE_TOKENS)? */
function chainIsLabelled(heads) {
  let routeQuiet = false;
  for (const seg of heads) {
    if (hasToken(seg, LABEL_TOKENS)) return true;
    if (hasToken(seg, REQUEST_DATA_TOKENS)) routeQuiet = false;
    else if (hasToken(seg, ROUTE_TOKENS)) routeQuiet = true;
  }
  return routeQuiet;
}

/** Does the member chain `segs` (`['req', 'body', 'password']`) read a credential? */
function chainReadsCredential(segs) {
  const tail = segs[segs.length - 1];
  if (chainIsLabelled(segs.slice(0, -1))) return false;
  if (CREDENTIAL_TAIL_RE.test(tail)) return true;
  if (segs.length >= 2 && /^env$/i.test(segs[segs.length - 2]) && envNameIsCredential(tail)) return true;
  return REQUEST_ROOT_RE.test(segs[0]) && SENSITIVE_RE.test(tail);
}

// ---- Credentials passed as a value, a property or a shorthand ----
//
// `console.log('login', { email, password: pw })`, `logger.info('t', req.headers.authorization)`
// and `console.log({ token })` write a credential into the log. A property
// KEY that names a credential flags its VALUE unless the value cannot carry
// the credential: a redaction literal, a mask/redact/hash helper applied to
// it, or a boolean/length/typeof form (`hasPassword: !!pw`, `pw.length`).
const CREDENTIAL_KEY_RE = /^(?:password|passwd|pwd|pass|secret|clientsecret|token|accesstoken|refreshtoken|idtoken|bearer|jwt|authorization|auth|apikey|xapikey|privatekey|cookie|setcookie|sessionid|session|cardnumber|cardnum|creditcard|cvv|cvc|ssn|pin)$/;
const REDACTING_CALL_RE = /^(?:[\w$.]+\.)?(?:redact|mask|scrub|sanitize|sanitise|obfuscate|anonymi[sz]e|hash|hmac|sha\d*|digest|truncate|fingerprint)\w*\s*\(/i;
const SAFE_VALUE_RES = [
  /^(['"`])(?:(?!\1).)*\1$/,             // any string literal: `'[redacted]'`, `'***'`, `''`
  /^(?:true|false|null|undefined|-?\d+(?:\.\d+)?)$/,
  /^!{1,2}\s*\S/,                        // !!pw, !pw
  /^(?:Boolean|typeof)\b/,
  /\.length$/,
  /^[\w$.?]+\s*(?:===?|!==?|[<>]=?)\s*\S/, // pw !== undefined, pw.length > 0
  /^[\w$.?]+\s*\?\s*[\s\S]+:\s*[\s\S]+$/,  // pw ? 'set' : 'unset'
];

/** Normalise a property key for credential matching: `api-key`, `API_KEY`, `Set-Cookie` -> apikey, setcookie. */
function keyForm(key) {
  return key.replace(/^['"`]|['"`]$/g, '').replace(/[^A-Za-z0-9]/g, '').toLowerCase();
}

function valueIsHarmless(value) {
  const v = value.trim();
  return v === '' || REDACTING_CALL_RE.test(v) || SAFE_VALUE_RES.some((re) => re.test(v));
}

/** Credential-bearing members of a `{ ... }` logger argument: [{ key, shorthand }]. */
function credentialProps(objectText) {
  const inner = objectText.trim().slice(1, -1);
  const found = [];
  for (const prop of splitTopLevel(inner, ',')) {
    const text = prop.trim();
    if (!text || text.startsWith('...')) continue;
    const parts = splitTopLevel(text, ':');
    const rawKey = parts[0].trim();
    const shorthand = parts.length === 1;
    if (!/^(?:[A-Za-z_$][\w$]*|(['"`])[^'"`]+\1)$/.test(rawKey)) continue;
    if (!CREDENTIAL_KEY_RE.test(keyForm(rawKey))) continue;
    if (!shorthand && valueIsHarmless(parts.slice(1).join(':'))) continue;
    found.push({ key: rawKey.replace(/^['"`]|['"`]$/g, '') });
  }
  return found;
}

/** `req.headers['authorization']` / an API-key header read by name: the header name is the key. */
const HEADER_INDEX_RE = /^(?:req|request)\.headers\s*\[\s*(['"`])([\w-]+)\1\s*\]$/;

/** What a single logger argument leaks beyond a bare identifier: member chains, header reads, object members. */
function credentialArgLeaks(arg) {
  const text = arg.trim();
  if (text.startsWith('{') && text.endsWith('}')) return credentialProps(text).map((p) => p.key);
  const header = HEADER_INDEX_RE.exec(text);
  if (header) return CREDENTIAL_KEY_RE.test(keyForm(header[2])) ? [`headers.${header[2]}`] : [];
  if (/^[A-Za-z_$][\w$]*(?:\s*\??\.\s*[A-Za-z_$][\w$]*)+$/.test(text)) {
    const segs = text.split(/\s*\??\.\s*/);
    return chainReadsCredential(segs) ? [segs.join('.')] : [];
  }
  return [];
}

// JS logger call shapes (method name is captured to produce a good
// error message).
const JS_LOGGER_CALL_RE =
  /\b(?:console|logger|log|logging|winston|pino|bunyan|morgan|debug|fastify\.log|this\.logger|this\.log|ctx\.log)\.(log|debug|info|warn|warning|error|fatal|trace|verbose)\s*\(/;

// Python print/logger shapes.
const PY_LOGGER_CALL_RE =
  /\b(?:print|logger|log|logging|structlog)\.?(info|debug|warning|warn|error|exception|critical|print)?\s*\(/;
// Bare Python print(): `print(...)` matches below too.
const PY_PRINT_RE = /\bprint\s*\(/;

class LogPiiModule extends BaseModule {
  constructor() {
    super('logPii', 'Logging-hygiene / PII-in-logs detector — catches credentials, tokens, and request objects logged in plaintext');
  }

  async run(result, config) {
    const projectRoot = (config && config.projectRoot) || process.cwd();
    const files = this._collect(projectRoot);

    if (files.length === 0) {
      result.addCheck('log-pii:no-files', true, {
        severity: 'info',
        message: 'No source files to scan',
      });
      return;
    }

    result.addCheck('log-pii:scanning', true, {
      severity: 'info',
      message: `Scanning ${files.length} file(s)`,
      fileCount: files.length,
    });

    let issues = 0;
    for (const abs of files) {
      const rel = repoRelative(projectRoot, abs);
      let text;
      try {
        text = fs.readFileSync(abs, 'utf-8');
      } catch {
        continue;
      }
      if (text.length > 5 * 1024 * 1024) continue;
      // GT-12 (#771): an operator CLI printing what it was told to print
      // (or the one-time value it just generated for the human at the
      // keyboard) is not a log-stack leak. One definition, shared with
      // dataIntegrity's "PII in logs" rule: src/core/operator-cli.js.
      if (isOperatorCliFile(rel, text)) continue;

      const ext = path.extname(abs).toLowerCase();
      if (JS_EXTS.has(ext)) {
        issues += this._scanJs(rel, text, result);
        issues += this._checkLogInjection(rel, text, result);
      } else if (PY_EXTS.has(ext)) {
        issues += this._scanPy(rel, text, result);
      }
    }

    result.addCheck('log-pii:summary', true, {
      severity: 'info',
      message: `${files.length} file(s) scanned, ${issues} issue(s)`,
      fileCount: files.length,
      issueCount: issues,
    });
  }

  // KI #104: the shared walk replaces a private readdir copy so `--diff` /
  // `--pr` scans only touch changed files. The old walk also skipped every
  // dot-name (`.storybook/`, `.eslintrc.js`) — kept as a filter so the file
  // set is unchanged; `.terraform` is the one exclude not in the defaults.
  _collect(root) {
    return this._collectFiles(root, [...JS_EXTS, ...PY_EXTS], ['.terraform'])
      .filter((abs) => !repoRelative(root, abs).split('/').some((s) => s.startsWith('.')));
  }

  /**
   * Log injection (CWE-117) — a request value written to `console` raw, in
   * one function (src/core/log-injection.js holds the rule and its limits).
   * Application code only: a test, an example/demo directory or an operator
   * CLI (skipped above) is not a production log anyone forges. Error: the
   * value is proven to come from the request BODY and proven to reach the
   * log unencoded; from the query, route params, headers or cookies it is a
   * warning (a paging number or an id logged for tracing). Suppress a reviewed line with `// log-safe`.
   */
  _checkLogInjection(rel, text, result) {
    if (this._isTestPath(rel) || isIllustrationPath(rel.toLowerCase())) return 0;
    const lines = text.split(/\r?\n/);
    let n = 0;
    for (const f of findLogInjection(text)) {
      if (this._suppressed(lines, f.line - 1)) continue;
      result.addCheck(`log-pii:log-injection:${rel}:${f.line}`, false, {
        // A free-form `req.body` payload is the proven forgery vector; a
        // query / route param / header is a tracing value (`page`, `:id`).
        severity: f.part === 'body' ? 'error' : 'warning',
        message: f.message,
        fix: f.fix,
        file: rel,
        line: f.line,
      });
      n += 1;
    }
    return n;
  }

  _scanJs(rel, text, result) {
    const isTest = this._isTestPath(rel);
    const errSev = isTest ? 'warning' : 'error';
    const warnSev = isTest ? 'info' : 'warning';
    const lines = text.split(/\r?\n/);
    let issues = 0;
    let inBlock = false;

    for (let i = 0; i < lines.length; i += 1) {
      let line = lines[i];

      // Block-comment state
      if (inBlock) {
        const endIdx = line.indexOf('*/');
        if (endIdx === -1) continue;
        line = line.slice(endIdx + 2);
        inBlock = false;
      }
      const startBlock = line.indexOf('/*');
      if (startBlock !== -1) {
        const endBlock = line.indexOf('*/', startBlock + 2);
        if (endBlock === -1) {
          inBlock = true;
          line = line.slice(0, startBlock);
        } else {
          line = line.slice(0, startBlock) + line.slice(endBlock + 2);
        }
      }
      const lc = line.indexOf('//');
      if (lc !== -1) line = line.slice(0, lc);

      if (this._suppressed(lines, i)) continue;

      // Strip string literal content so that logger patterns appearing
      // inside description strings or test fixtures don't false-positive.
      // We blank the content of single/double-quoted strings but preserve
      // the quotes themselves so the rest of the line structure is intact.
      const lineForMatch = this._blankStringContent(line);

      const match = JS_LOGGER_CALL_RE.exec(lineForMatch);
      if (!match) continue;
      const method = match[1];
      const callStart = match.index + match[0].length;
      const singleLineArgs = this._extractArgs(line, callStart);
      const args = singleLineArgs || this._extractArgsAcrossLines(lines, i, callStart);
      if (!args) continue;
      // A call that runs past its line is read only for credential-bearing members (Rule 5): the
      // older identifier/interpolation rules were never validated on multi-line calls and fired on
      // bundled react-dom and playwright output.
      const multiLine = !singleLineArgs;

      // Rule 5: a credential passed as a member chain, a header read, or an
      // object property / shorthand (`{ email, password: pw }`, `req.body.password`).
      for (const arg of args) {
        const leaked = credentialArgLeaks(arg);
        if (leaked.length === 0) continue;
        result.addCheck(`log-pii:sensitive-arg:${rel}:${i + 1}`, false, {
          severity: errSev,
          message: `Logger ${method}() logs credential-bearing value "${leaked[0]}" — plaintext credential / PII leak to log aggregation`,
          file: rel,
          line: i + 1,
          method,
          identifier: leaked[0],
        });
        issues += 1;
        break;
      }

      if (multiLine) continue;

      // Rule 1: argument is a bare sensitive identifier
      for (const arg of args) {
        const ident = this._bareIdentifier(arg);
        if (ident && SENSITIVE_RE.test(ident)) {
          result.addCheck(`log-pii:sensitive-arg:${rel}:${i + 1}`, false, {
            severity: errSev,
            message: `Logger ${method}() with sensitive identifier "${ident}" — plaintext credential / PII leak to log aggregation`,
            file: rel,
            line: i + 1,
            method,
            identifier: ident,
          });
          issues += 1;
          continue;
        }
        // Rule 2: argument is a bare object-dump identifier
        if (ident && OBJECT_DUMP_RE.test(ident)) {
          result.addCheck(`log-pii:object-dump:${rel}:${i + 1}`, false, {
            severity: warnSev,
            message: `Logger ${method}() with full object "${ident}" — may contain request body / headers / credentials`,
            file: rel,
            line: i + 1,
            method,
            identifier: ident,
          });
          issues += 1;
          continue;
        }
        // Rule 3: argument is `JSON.stringify(x)` where x is
        // sensitive or object-dump
        const sm = arg.match(/^JSON\.stringify\s*\(\s*([A-Za-z_$][\w$]*)/);
        if (sm) {
          const inner = sm[1];
          if (SENSITIVE_RE.test(inner) || OBJECT_DUMP_RE.test(inner)) {
            result.addCheck(`log-pii:stringify-dump:${rel}:${i + 1}`, false, {
              severity: warnSev,
              message: `Logger ${method}() with JSON.stringify(${inner}) — serialises full object including PII / credentials`,
              file: rel,
              line: i + 1,
              method,
              identifier: inner,
            });
            issues += 1;
            continue;
          }
        }
        // Rule 4: argument is a template string containing a BARE
        // ${sensitive} or ${object} interpolation. We require the
        // closing `}` directly after the identifier so that shapes
        // like `${auth.type}` or `${event.name}` (which are label-
        // shaped field access, not object dumps) don't FP.
        if (arg.startsWith('`')) {
          const interp = Array.from(arg.matchAll(/\$\{\s*([A-Za-z_$][\w$]*)\s*\}/g));
          // A member chain in the hole names its value by its LAST segment
          // (GT-F.16): `${req.body.password}`, `${user.password}`.
          let chainHit = null;
          for (const c of arg.matchAll(CHAIN_HOLE_RE)) {
            const segs = c[1].split(/\s*\??\.\s*/);
            if (chainReadsCredential(segs)) { chainHit = segs.join('.'); break; }
          }
          if (chainHit) {
            result.addCheck(`log-pii:sensitive-interp:${rel}:${i + 1}`, false, {
              severity: errSev,
              message: `Logger ${method}() template-string interpolates sensitive value "${chainHit}" — plaintext credential / PII leak to log aggregation`,
              file: rel,
              line: i + 1,
              method,
              identifier: chainHit,
            });
            issues += 1;
            continue;
          }
          for (const intr of interp) {
            const ident2 = intr[1];
            if (SENSITIVE_RE.test(ident2)) {
              result.addCheck(`log-pii:sensitive-interp:${rel}:${i + 1}`, false, {
                severity: errSev,
                message: `Logger ${method}() template-string interpolates sensitive identifier "${ident2}"`,
                file: rel,
                line: i + 1,
                method,
                identifier: ident2,
              });
              issues += 1;
              break;
            }
            if (OBJECT_DUMP_RE.test(ident2)) {
              result.addCheck(`log-pii:object-interp:${rel}:${i + 1}`, false, {
                severity: warnSev,
                message: `Logger ${method}() template-string interpolates full object "${ident2}" — may contain PII / credentials`,
                file: rel,
                line: i + 1,
                method,
                identifier: ident2,
              });
              issues += 1;
              break;
            }
          }
        }
      }
    }
    return issues;
  }

  _scanPy(rel, text, result) {
    const isTest = this._isTestPath(rel);
    const errSev = isTest ? 'warning' : 'error';
    const warnSev = isTest ? 'info' : 'warning';
    const lines = text.split(/\r?\n/);
    let issues = 0;
    let inDocstring = false;
    let docQuote = null;

    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];

      if (inDocstring) {
        if (line.includes(docQuote)) {
          inDocstring = false;
          docQuote = null;
        }
        continue;
      }
      const m3 = line.match(/^\s*(["']{3})/);
      if (m3) {
        const rest = line.slice(line.indexOf(m3[1]) + 3);
        if (!rest.includes(m3[1])) {
          inDocstring = true;
          docQuote = m3[1];
          continue;
        }
      }

      let codeLine = line;
      const hashIdx = this._findUnquotedHash(codeLine);
      if (hashIdx !== -1) codeLine = codeLine.slice(0, hashIdx);

      if (this._suppressed(lines, i)) continue;

      // Python logger call — logger.{info,debug,...}(...) OR
      // plain print(...). We treat both.
      let callMatch = PY_LOGGER_CALL_RE.exec(codeLine);
      if (!callMatch) {
        callMatch = PY_PRINT_RE.exec(codeLine);
        if (!callMatch) continue;
      }
      const callStart = callMatch.index + callMatch[0].length;
      const args = this._extractArgs(codeLine, callStart);
      if (!args) continue;

      for (const arg of args) {
        const ident = this._bareIdentifier(arg);
        if (ident && SENSITIVE_RE.test(ident)) {
          result.addCheck(`log-pii:py-print-sensitive:${rel}:${i + 1}`, false, {
            severity: errSev,
            message: `Python print/log with sensitive identifier "${ident}" — plaintext credential leak`,
            file: rel,
            line: i + 1,
            identifier: ident,
          });
          issues += 1;
          continue;
        }
        if (ident && OBJECT_DUMP_RE.test(ident)) {
          result.addCheck(`log-pii:py-object-dump:${rel}:${i + 1}`, false, {
            severity: warnSev,
            message: `Python print/log with full object "${ident}" — may contain PII / credentials`,
            file: rel,
            line: i + 1,
            identifier: ident,
          });
          issues += 1;
        }
      }
    }
    return issues;
  }

  /**
   * Extract arguments from a call where paren is already open at
   * `startIdx`. Splits on top-level commas (respecting nested
   * parens, brackets, braces, strings, template strings).
   */
  _extractArgs(line, startIdx) {
    const parts = [];
    let depth = 1;
    let cur = '';
    let inStr = null;
    let j = startIdx;
    while (j < line.length) {
      const ch = line[j];
      if (inStr) {
        cur += ch;
        if (ch === '\\') {
          if (j + 1 < line.length) cur += line[j + 1];
          j += 2;
          continue;
        }
        if (ch === inStr) inStr = null;
        j += 1;
        continue;
      }
      if (ch === '"' || ch === "'" || ch === '`') {
        inStr = ch;
        cur += ch;
        j += 1;
        continue;
      }
      if (ch === '(' || ch === '[' || ch === '{') {
        depth += 1;
        cur += ch;
        j += 1;
        continue;
      }
      if (ch === ')' || ch === ']' || ch === '}') {
        depth -= 1;
        if (depth === 0) {
          if (cur.trim()) parts.push(cur.trim());
          return parts;
        }
        cur += ch;
        j += 1;
        continue;
      }
      if (ch === ',' && depth === 1) {
        if (cur.trim()) parts.push(cur.trim());
        cur = '';
        j += 1;
        continue;
      }
      cur += ch;
      j += 1;
    }
    // Unterminated — skip
    return null;
  }

  /**
   * The arguments of a call that runs past its line: the next few lines are
   * joined (comments cut where the string-blanked line shows `//`), so a
   * multi-line `console.log('login', {\n email,\n password: pw,\n})` reads whole.
   */
  _extractArgsAcrossLines(lines, i, callStart) {
    let joined = lines[i].slice(0, callStart);
    for (let k = i; k < Math.min(lines.length, i + 12); k += 1) {
      const raw = k === i ? lines[k].slice(callStart) : lines[k];
      const cut = this._blankStringContent(raw).indexOf('//');
      joined += (cut === -1 ? raw : raw.slice(0, cut)) + '\n';
      const args = this._extractArgs(joined, callStart);
      if (args) return args;
    }
    return null;
  }

  _bareIdentifier(arg) {
    const m = arg.match(/^([A-Za-z_$][\w$]*)$/);
    return m ? m[1] : null;
  }

  _suppressed(lines, i) {
    return (lines[i] && SUPPRESS_RE.test(lines[i])) ||
      (i > 0 && lines[i - 1] && SUPPRESS_RE.test(lines[i - 1]));
  }

  _blankStringContent(line) {
    // Replace content of single- and double-quoted strings with spaces so
    // that patterns inside string literals don't false-positive. Preserves
    // the original string positions (character counts unchanged).
    let out = '';
    let i = 0;
    while (i < line.length) {
      const ch = line[i];
      if (ch === '"' || ch === "'") {
        out += ch;
        i++;
        while (i < line.length && line[i] !== ch && line[i] !== '\n') {
          if (line[i] === '\\') { out += '  '; i += 2; continue; }
          out += ' ';
          i++;
        }
        if (i < line.length) { out += line[i]; i++; }
        continue;
      }
      out += ch;
      i++;
    }
    return out;
  }

  _findUnquotedHash(line) {
    let inStr = null;
    for (let j = 0; j < line.length; j += 1) {
      const ch = line[j];
      if (inStr) {
        if (ch === '\\') { j += 1; continue; }
        if (ch === inStr) inStr = null;
        continue;
      }
      if (ch === '"' || ch === "'") {
        inStr = ch;
        continue;
      }
      if (ch === '#') return j;
    }
    return -1;
  }
}

module.exports = LogPiiModule;
