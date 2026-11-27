/**
 * Cookie / Session-Security Config Detector Module.
 *
 * Misconfigured session cookies are the gift that keeps on giving: a
 * `httpOnly: false` cookie carrying the session id is readable from any
 * injected JS (XSS → session takeover); a `secure: false` flag lets the
 * cookie ride over plain HTTP where a network attacker can read it; a
 * `SESSION_COOKIE_HTTPONLY = False` on a Django site means `document
 * .cookie` on a third-party page running in an iframe can read
 * everything. Audit reports find these in production all the time —
 * they persist because frameworks default to secure but individual
 * overrides slip in and never get reviewed.
 *
 * We catch the unambiguous misconfigurations — where the security flag
 * is *explicitly* set to off, or where the session secret is an obvious
 * placeholder that shipped without being replaced.
 *
 *   JS/TS:
 *     - `httpOnly: false` in cookie / session options — error (XSS risk)
 *     - `secure: false` in cookie / session options — warning
 *     - `sameSite: 'none'` with no `secure: true` nearby — warning
 *     - `secret: '<known-weak>'` — obvious placeholder secret — error
 *
 *   Python (Flask / Django / FastAPI):
 *     - `SESSION_COOKIE_SECURE = False` — warning
 *     - `SESSION_COOKIE_HTTPONLY = False` — error
 *     - `CSRF_COOKIE_SECURE = False` — warning
 *     - `CSRF_COOKIE_HTTPONLY = False` — error
 *     - `httponly=False` (FastAPI / Starlette `set_cookie`) — error
 *
 * Rules:
 *
 *   error:   JS `httpOnly: false` in cookie / session options.
 *            (rule: `cookie-sec:js-httponly-false:<rel>:<line>`)
 *
 *   warning: JS `secure: false` in cookie / session options.
 *            (rule: `cookie-sec:js-secure-false:<rel>:<line>`)
 *
 *   warning: JS session config that never sets `secure` (absent, or
 *            only in a comment). (rule: `cookie-sec:js-session-secure-absent:<rel>:<line>`)
 *
 *   warning: the same config when the app's own live code starts a plain
 *            `http.createServer` and no live file has an HTTPS/TLS server,
 *            the https/tls module or `trust proxy` — reported on the
 *            session config and on the listener, never also as the
 *            plain absent-flag warning. Still only a WARNING: the absence
 *            of TLS in code is not proof of cleartext on the wire — a load
 *            balancer, ingress or platform edge terminates TLS in front of
 *            a plain-HTTP Node process (and socket.io wants an
 *            `http.createServer(app)` for the same reason), and none of
 *            that is visible in the repository. (rules:
 *            `cookie-sec:js-session-cleartext:<rel>:<line>`,
 *            `cookie-sec:js-session-cleartext-listener:<rel>:<line>`)
 *
 *   error:   those same two rules when the repository ALSO commits a TLS
 *            private key and certificate that no live code or config names
 *            (src/core/tls-credentials.js, GT-F.17): an app behind a load
 *            balancer has no reason to commit the balancer's key, so the
 *            plain listener is a switched-off HTTPS server, not a proxy
 *            backend (OWASP NodeGoat server.js:78 and :145).
 *
 *   error:   JS `secret: '<weak>'` where `<weak>` is a known-weak
 *            placeholder (`'changeme'`, `'secret'`, `'default'`,
 *            `'password'`, `'keyboard cat'`, `'test'`, `'mysecret'`,
 *            `'sessionsecret'`, `'abcd1234'`).
 *            (rule: `cookie-sec:js-weak-secret:<rel>:<line>`)
 *
 *   warning: Python `SESSION_COOKIE_SECURE = False` /
 *            `CSRF_COOKIE_SECURE = False`.
 *            (rule: `cookie-sec:py-cookie-secure-false:<rel>:<line>`)
 *
 *   error:   Python `SESSION_COOKIE_HTTPONLY = False` / `httponly=False`
 *            kwarg.
 *            (rule: `cookie-sec:py-cookie-httponly-false:<rel>:<line>`)
 *
 *   warning: Python `CSRF_COOKIE_HTTPONLY = False`. Django's documented
 *            default IS False, and its docs say why: the CSRF token is
 *            not a session credential, JS on the page legitimately reads
 *            it for AJAX, and HttpOnly on it "doesn't offer any practical
 *            protection" (the token is in the DOM anyway). Worth a look
 *            when someone wrote it out explicitly; not a gate.
 *            (rule: `cookie-sec:py-cookie-httponly-false:<rel>:<line>`)
 *
 * Suppressions:
 *   - `// cookie-ok` / `# cookie-ok` on same or preceding line.
 *   - Test / spec / fixture paths downgrade error → warning,
 *     warning → info.
 *   - A FRAMEWORK DEFAULTS file (`global_settings.py`,
 *     `default_settings.py`, `defaults.py`, `settings_defaults.py`)
 *     downgrades every Python cookie rule to info. That file DEFINES the
 *     setting; an application misconfigures it in its own `settings.py`.
 *     django/django's `django/conf/global_settings.py:581`
 *     (`CSRF_COOKIE_HTTPONLY = False`, the framework's own default) was
 *     gate-BLOCKING at confidence 1.0 on 2026-09-14.
 *
 * Competitors:
 *   - OWASP ZAP catches insecure cookies at runtime — requires a
 *     deployed env. Not a pre-merge gate.
 *   - Bandit has `hardcoded_password_string` (weak-secret adjacent)
 *     but nothing on SESSION_COOKIE_* flags.
 *   - SonarQube has one JS rule on `secure: false` and one on
 *     `httpOnly: false` but misses Python framework configs entirely.
 *   - ESLint / Pylint / Ruff have nothing on session-cookie config.
 *   - Nothing unifies Express / Next / Flask / Django / FastAPI
 *     session-cookie config at the gate with placeholder-secret
 *     detection.
 *
 * TODO(gluecron): host-neutral — pure static scan.
 */

const BaseModule = require('./base-module');
const { marker } = require('../core/inline-markers');
const { SESSION_MIDDLEWARE_RE } = require('../core/route-grammar');
const fs = require('fs');
const path = require('path');
const { repoRelative } = require('../core/repo-path');
const { maskSource } = require('../core/source-strip');
const { isIllustrationPath } = require('../core/scan-scope');
const { unusedTlsCredentials } = require('../core/tls-credentials');
const { isPartialTree } = require('../core/tree-coverage');
const { ParseIndex } = require('../core/parse-index');
const { analyzeJsCookieSecurity } = require('../core/ast-cookie-security');

// Transport facts, read from LIVE code (a match must start where the masked
// text shows code — a commented-out `https.createServer` is not TLS).
// A plain-HTTP listener the app starts itself:
const HTTP_LISTENER_RE = /\bhttp\s*\.\s*createServer\s*\(/g;
// Any sign the app — or a proxy it was told about — speaks TLS: an HTTPS /
// TLS / HTTP2-secure server, the https or tls module, or Express's
// `trust proxy` (set only when a TLS-terminating proxy sits in front).
const TLS_EVIDENCE_RE = /\bhttps\s*\.\s*createServer\s*\(|\btls\s*\.\s*createServer\s*\(|\bcreateSecureServer\s*\(|require\s*\(\s*['"](?:node:)?(?:https|tls)['"]\s*\)|from\s+['"](?:node:)?(?:https|tls)['"]|['"]trust proxy['"]/g;

const JS_EXTS = new Set([
  '.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx', '.mts', '.cts',
]);
const PY_EXTS = new Set(['.py']);


const SUPPRESS_RE = marker('cookie-ok', /\bcookie-ok\b/);

// JS/TS patterns — every one is matched on the MASKED line
// (BaseModule._maskedLines): string, template, regex and comment bodies are
// blanked there, so `httpOnly: false` in a docstring, in a fixture string,
// or in a test's `assert.match(out, /httpOnly: false/)` cannot fire
// (self-scan 2026-07-15), and neither can one in a block comment or template
// literal that started on an earlier line (2026-09-05).
const JS_HTTPONLY_FALSE_RE = /\bhttpOnly\s*:\s*false\b/;
const JS_SECURE_FALSE_RE = /\bsecure\s*:\s*false\b/;
// Weak session secret — known placeholder values. The value is a string
// body, blanked on the masked line, so the SHAPE (`secret: '`) is matched
// there and the placeholder is then read from the raw line at the same
// offset (the mask preserves offsets; sticky regex). A weak secret nested
// inside ANOTHER string is fixture data — its opening quote is blanked, so
// the shape never matches (this rule flagged its own test file's sample
// payloads, self-scan 2026-07-15).
const JS_WEAK_SECRET_SHAPE_RE = /\bsecret\s*:\s*['"]/;
const JS_WEAK_SECRET_RE =
  /\bsecret\s*:\s*['"](changeme|secret|default|password|keyboard cat|test|mysecret|sessionsecret|session-secret|abcd1234|foo|bar|change[_-]?me|your[_-]?secret[_-]?here|replace[_-]?me|abc|abc123|abcdef|1234|123456|12345678|qwerty)['"]/iy;

// A display label is not a secret: a UI map entry `secret: "Secret"` (Tallrig
// KindBadge.tsx, #17805) is the key's OWN word, Capitalised, inside a label
// map. Exempt only that, only in a label context: neighbouring lines are more
// `key: "Text",` entries and nothing nearby configures a session/cookie. Any
// other placeholder ("Changeme", "Password", "Default", "Test", "Keyboard cat")
// keeps firing whatever its case.
const LABEL_ENTRY_RE = /^\s*(?:[A-Za-z_$][\w$]*|["'][^"']+["'])\s*:\s*["'][^"']*["']\s*,?\s*$/;
const SESSION_CONTEXT_RE = /session|cookie|csrf|jwt|auth|signing|hmac/i;

// A script that exists only to feed a code generator (`packages/auth/script/
// auth-cli.ts`: the auth library's CLI reads it to emit the database schema, it
// never serves a request) carries dummy config. Both facts are required: the
// file sits under a `script(s)` directory segment AND its own comments say it
// is for generation. A secret in a server file under `scripts/` that never
// says so keeps firing.
const GENERATION_ONLY_COMMENT_RE = /(?:\/\/|\/\*|^\s*\*)[^\n]*\b(?:only|solely|just|purely)\b[^\n]*\b(?:generat\w*|codegen|schema)\b/im;
function isGenerationOnlyScript(rel, text) {
  const segs = String(rel).replace(/\\/g, '/').toLowerCase().split('/');
  return segs.slice(0, -1).some((s) => s === 'script' || s === 'scripts') && GENERATION_ONLY_COMMENT_RE.test(text);
}

function isLabelMapEntry(value, lines, i) {
  if (value !== 'Secret') return false;
  const near = lines.slice(Math.max(0, i - 3), i + 4);
  const own = Math.min(3, i);
  if (near.some((l, k) => k !== own && SESSION_CONTEXT_RE.test(l))) return false;
  const neighbours = [lines[i - 1], lines[i + 1]].filter((l) => l !== undefined);
  return neighbours.some((l) => LABEL_ENTRY_RE.test(l));
}

const JS_RULES = [
  { re: JS_HTTPONLY_FALSE_RE, id: 'js-httponly-false', sev: 'err', message: '`httpOnly: false` on a session cookie — readable from JS. XSS becomes session takeover.' },
  { re: JS_SECURE_FALSE_RE, id: 'js-secure-false', sev: 'warn', message: '`secure: false` allows the cookie over plain HTTP — a network attacker can read it.' },
];

// Python patterns.
const PY_COOKIE_SECURE_FALSE_RE =
  /^\s*(SESSION_COOKIE_SECURE|CSRF_COOKIE_SECURE)\s*=\s*False\b/;
const PY_COOKIE_HTTPONLY_FALSE_RE =
  /^\s*(SESSION_COOKIE_HTTPONLY|CSRF_COOKIE_HTTPONLY)\s*=\s*False\b/;
// FastAPI / Starlette set_cookie kwarg: `httponly=False`.
const PY_HTTPONLY_KWARG_FALSE_RE = /[,(]\s*httponly\s*=\s*False\b/;

// The file that DEFINES a framework's settings defaults, by basename. Django
// ships `django/conf/global_settings.py`; the other spellings are the
// conventions Flask extensions, Pyramid and Wagtail use. A default written
// here is the framework's documented starting point — an application changes
// it in its own `settings.py`, which is where a misconfiguration would live.
const PY_FRAMEWORK_DEFAULTS_RE = /(?:^|\/)(?:global_settings|default_settings|settings_defaults|defaults)\.py$/i;

// Django documents CSRF_COOKIE_HTTPONLY = False as the default and explains
// that HttpOnly on the CSRF cookie "doesn't offer any practical protection":
// the token is not a session credential, page JS reads it for AJAX, and it is
// in the DOM regardless. Written out explicitly it is worth a look, not a gate.
const PY_CSRF_HTTPONLY_SETTING = 'CSRF_COOKIE_HTTPONLY';

// A cookie that IS the double-submit CSRF token must be readable by page JS:
// the client copies it into a request header. The exemption rests on the
// cookie's own NAME, resolved from the set_cookie call's first argument, and
// the WHOLE name must be a token-cookie name: csrf, csrftoken, csrf_token,
// csrf-token, XSRF-TOKEN, csrfToken, or `<prefix>_csrf` / `<prefix>_csrf_token`
// (and the xsrf spellings). A csrf segment alone proves nothing (`csrf_id`,
// `csrf_user` are identifiers). A prefix that names a credential (session,
// auth, token, refresh, access, jwt, sid, login, bearer) cancels it: the stems
// are matched as SUBSTRINGS of each prefix segment, so `sessionid_csrf`,
// `JSESSIONID_csrf` and `PHPSESSID_csrf` fire. Any non-ASCII character left
// after NFKC means no exemption (a look-alike `ѕession_csrf`).
// An identifier first argument is judged by the literal it is bound to, and
// the judgement FAILS CLOSED (buildNameIndex): every whole-token occurrence of
// the name in the file must be its one binding (`NAME = "literal"` alone on a
// line at indent 0, or a plain `from x import NAME`) or a read; any other
// occurrence (a second binding, tuple unpacking, walrus, for/with/except
// target, an alias import, a parameter, `globals()["NAME"]`, `setattr`, a
// string or comment mention) fires. The name heuristic applies only to a name
// with no binding in the file, i.e. imported (`from cfg import CSRF_TOKEN`).
// That residual is a documented limit: an imported constant is judged by its
// name alone, because its value lives in another file. A second residual: a
// name BUILT at run time (`globals()["CS" + "RF"]`, `exec("CS" + "RF=...")`)
// has no whole-token occurrence to find, so it is not seen.
const PY_SET_COOKIE_OPEN_RE = /\bset_cookie\s*\(/;
const CREDENTIAL_NAME_STEMS = ['sess', 'sid', 'auth', 'token', 'jwt', 'refresh', 'access', 'login', 'bearer'];
const CSRF_TOKEN_TAILS = [['csrf'], ['csrftoken'], ['csrf', 'token'], ['xsrf'], ['xsrftoken'], ['xsrf', 'token']];

function nameSegments(name) {
  return String(name)
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

function endsWithTokenTail(segs) {
  return CSRF_TOKEN_TAILS.find((tail) => tail.length <= segs.length
    && tail.every((t, k) => segs[segs.length - tail.length + k] === t));
}

/** True when `name` (a cookie name literal) is, as a whole, a CSRF token cookie name. */
function isCsrfCookieName(name) {
  const norm = String(name).normalize('NFKC');
  if (/[^\x00-\x7f]/.test(norm)) return false;
  const segs = nameSegments(norm);
  const tail = endsWithTokenTail(segs);
  if (!tail) return false;
  return !segs.slice(0, segs.length - tail.length).some((s) => CREDENTIAL_NAME_STEMS.some((stem) => s.includes(stem)));
}

const PY_BINDING_LITERAL_RE = /^([A-Za-z_]\w*)\s*=(?!=)\s*(["'])([^"'\\]*)\2\s*(?:#.*)?$/;
const PY_PLAIN_IMPORT_RE = /^from\s+[\w.]+\s+import\s+([A-Za-z_]\w*(?:\s*,\s*[A-Za-z_]\w*)*)\s*(?:#.*)?$/;
const PY_BANNED_LINE_RE = /;|:=|\bas\b|\blambda\b|^\s*(?:async\s+)?(?:def|class)\b|^\s*(?:global|nonlocal|del|import|from|case)\b/;
const PY_IDENT_RE = /[A-Za-z_]\w*/g;

/** Offset of the last assignment `=` at bracket depth 0 on a masked line (-1 when none). */
function lastTopLevelEquals(m) {
  let depth = 0;
  let last = -1;
  for (let k = 0; k < m.length; k += 1) {
    const ch = m[k];
    if (ch === '(' || ch === '[' || ch === '{') depth += 1;
    else if (ch === ')' || ch === ']' || ch === '}') depth -= 1;
    else if (ch === '=' && depth === 0 && !'=!<>'.includes(m[k - 1] || ' ') && m[k + 1] !== '=') last = k;
  }
  return last;
}

/** The `for TARGET in` span on a masked line as [forEnd, inStart]; null = none, false = unreadable (ban). */
function forTargetSpan(m) {
  const fors = [...m.matchAll(/\bfor\b/g)];
  if (fors.length === 0) return null;
  if (fors.length > 1) return false;
  const forEnd = fors[0].index + 3;
  const inAt = m.slice(forEnd).search(/\bin\b/);
  return inAt < 0 ? false : [forEnd, forEnd + inAt];
}

const MAX_FILE_BYTES = 5 * 1024 * 1024;

/**
 * One linear pass over a Python file's lines. Returns, per line, the code on
 * it with triple-quoted string bodies and comments blanked, or null when the
 * line holds no code because it is inside a triple-quoted string. Tracks `"""`
 * and `'''` (an r/b/f prefix needs no case of its own: the quote delimits), an
 * opener and closer on one line, an assignment opener, a bare docstring, a
 * backslash escape, and the other triple quote inside a block. Single-line
 * strings stay verbatim in the code but their quotes are respected, so `"#"`
 * never starts a comment and `'"""'` never opens a block.
 */
function scanPyCode(lines) {
  const out = new Array(lines.length);
  let tri = null; // the open triple delimiter, or null
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const startedInside = tri !== null;
    let code = '';
    let single = null;
    let sawCode = false;
    for (let j = 0; j < line.length; j += 1) {
      const ch = line[j];
      if (tri) {
        if (ch === '\\') { j += 1; continue; }
        if (line.startsWith(tri, j)) { j += 2; tri = null; }
        continue;
      }
      if (single) {
        code += ch;
        if (ch === '\\' && j + 1 < line.length) { code += line[j + 1]; j += 1; }
        else if (ch === single) single = null;
        continue;
      }
      if (ch === '#') break;
      if ((ch === '"' || ch === "'") && line.startsWith(ch.repeat(3), j)) {
        tri = ch.repeat(3);
        j += 2;
        code += ' ';
        continue;
      }
      if (ch === '"' || ch === "'") single = ch;
      if (!/\s/.test(ch)) sawCode = true;
      code += ch;
    }
    out[i] = startedInside && !sawCode ? null : code;
  }
  return out;
}

/**
 * Every place a name can be rebound, found FAIL-CLOSED in ONE pass per file.
 * Every whole-token occurrence of every identifier is judged, strings and
 * comments included (`globals()["CSRF"]`, `setattr(m, "CSRF", v)`; over-counting
 * is fine). An occurrence is allowed only when it is
 *   (a) the single binding: `NAME = "literal"` alone on its line at indent 0,
 *       or a plain `from x import NAME` (no alias), or
 *   (b) a read: code (not a string or comment), not an attribute, not followed
 *       by `=`, on a line with no `;` `:=` `as` `lambda` `def` `class` `global`
 *       `nonlocal` `del` `import` `case`, on the right of the last top-level `=`,
 *       outside a `for TARGET in` span (backslash continuations are joined
 *       into one statement first); inside brackets only as the first argument of `set_cookie(`.
 * Anything else marks the name `bad` and the cookie is not exempted.
 * Returns name -> { bad, bindings: [literal | null for an import] }.
 */
function buildNameIndex(text, physicalLines) {
  let lines = physicalLines;
  // Physical lines that end in a backslash are ONE statement: join them (the
  // backslash becomes a space, so offsets stay) before anything is classified.
  const maskedPhysical = maskSource(text, 'cookies.py').split(/\r?\n/);
  const joined = [];
  const masked = [];
  for (let n = 0; n < lines.length; n += 1) {
    let r = lines[n];
    let mk = maskedPhysical[n] === undefined ? '' : maskedPhysical[n];
    while (/\\\s*$/.test(mk) && n + 1 < lines.length) {
      r = r.replace(/\\\s*$/, ' ') + ' ' + lines[n + 1];
      mk = mk.replace(/\\\s*$/, ' ') + ' ' + (maskedPhysical[n + 1] === undefined ? '' : maskedPhysical[n + 1]);
      n += 1;
    }
    joined.push(r);
    masked.push(mk);
  }
  lines = joined;
  const index = new Map();
  const note = (name) => {
    if (!index.has(name)) index.set(name, { bad: false, bindings: [] });
    return index.get(name);
  };
  let depth = 0;
  let prevCode = '';
  for (let n = 0; n < lines.length; n += 1) {
    const raw = lines[n];
    const m = masked[n] === undefined ? '' : masked[n];
    const startDepth = depth;
    const lit = startDepth === 0 ? PY_BINDING_LITERAL_RE.exec(raw) : null;
    const imp = startDepth === 0 ? PY_PLAIN_IMPORT_RE.exec(raw) : null;
    const importNames = imp ? new Set(imp[1].split(',').map((x) => x.trim())) : null;
    const banned = !lit && !imp && PY_BANNED_LINE_RE.test(m);
    const span = forTargetSpan(m);
    const eq = lastTopLevelEquals(m);
    const firstTok = /\S/.exec(m);
    const setCookieFirst = startDepth > 0 && /\bset_cookie\s*\(\s*$/.test(prevCode);
    // A bracket still open at the end of the line means the statement goes on
    // (`(CSRF,\n X) = ...`): a name there is a read only as set_cookie's first argument.
    let endDepth = startDepth;
    for (const ch of m) {
      if (ch === '(' || ch === '[' || ch === '{') endDepth += 1;
      else if (ch === ')' || ch === ']' || ch === '}') endDepth = Math.max(0, endDepth - 1);
    }
    for (const t of raw.matchAll(PY_IDENT_RE)) {
      const name = t[0];
      const col = t.index;
      if (imp && (name === 'from' || name === 'import')) continue;
      if (lit && col === 0) { note(name).bindings.push(lit[3]); continue; }
      if (imp && importNames.has(name)) { note(name).bindings.push(null); continue; }
      const after = /\S/.exec(m.slice(col + name.length));
      const nextCh = after ? m[col + name.length + after.index] : '';
      const afterNext = after ? m[col + name.length + after.index + 1] : '';
      const before = m.slice(0, col).trimEnd();
      const isCode = m.slice(col, col + name.length) === name;
      const read = isCode && !imp && !lit && !banned && span !== false
        && before[before.length - 1] !== '.'
        && !(nextCh === '=' && afterNext !== '=')
        && col > eq
        && !(span && col >= span[0] && col < span[1])
        && (startDepth === 0 || (setCookieFirst && firstTok && firstTok.index === col))
        && (endDepth === 0 || /\bset_cookie\s*\(\s*$/.test(before) || (setCookieFirst && firstTok && firstTok.index === col));
      if (!read) note(name).bad = true;
    }
    depth = endDepth;
    if (m.trim()) prevCode = m.trim();
  }
  return index;
}

/** Judge the first argument: a literal, a constant bound once to a literal, or an unbound (imported) token-named constant. */
function isCsrfCookieArg(index, arg) {
  if (arg.quoted) return isCsrfCookieName(arg.text);
  const info = index.get(arg.text);
  if (info && info.bad) return false;
  if (info && info.bindings.length > 1) return false;
  if (info && info.bindings.length === 1 && info.bindings[0] !== null) return isCsrfCookieName(info.bindings[0]);
  if (!/^[A-Z][A-Z0-9_]*$/.test(arg.text)) return false;
  const segs = nameSegments(arg.text).filter((x) => x !== 'cookie' && x !== 'name');
  return segs.length > 0 && isCsrfCookieName(segs.join('_'));
}

/** Parentheses still open after `text`, from depth 1; strings blanked. 0 means the call closed. */
function parenDepthAfter(text, depth) {
  let d = depth;
  for (const ch of maskSource(text, 'call.py')) {
    if (ch === '(') d += 1;
    else if (ch === ')') { d -= 1; if (d <= 0) return 0; }
  }
  return d;
}

/**
 * The first argument of the `set_cookie(` call that is still OPEN where the
 * `httponly=False` on lines[i] sits (the call may open up to 8 lines earlier):
 * { quoted, text }, or null when no such call is found, so the rule keeps firing.
 */
function setCookieFirstArg(lines, i) {
  const hit = PY_HTTPONLY_KWARG_FALSE_RE.exec(lines[i]);
  for (let k = i; k >= Math.max(0, i - 8); k -= 1) {
    const open = PY_SET_COOKIE_OPEN_RE.exec(lines[k]);
    if (!open) continue;
    const parts = [lines[k].slice(open.index + open[0].length), ...lines.slice(k + 1, i + 1)];
    if (hit && lines[i][hit.index] === '(') return null; // the kwarg belongs to a nested call
    if (hit && k === i) parts[0] = lines[i].slice(open.index + open[0].length, hit.index);
    else if (hit) parts[parts.length - 1] = lines[i].slice(0, hit.index);
    const rest = parts.join('\n');
    if (parenDepthAfter(rest, 1) === 0) return null;
    const m = /^\s*(?:key\s*=\s*)?(?:(["'])([^"']*)\1|([A-Za-z_]\w*))\s*[,)]/.exec(rest);
    if (!m) return null;
    return m[2] !== undefined ? { quoted: true, text: m[2] } : { quoted: false, text: m[3] };
  }
  return null;
}

/** A double-submit CSRF token cookie is read by page JS on purpose (the
 *  token is echoed back in a header), so HttpOnly on it would break the
 *  pattern. Matches on the cookie NAME only, by `[-_]` segment — `csrf_token`,
 *  `XSRF-TOKEN`, `_csrf`, `csrftoken`, `__Host-csrf` — never a substring
 *  (`csrfx_session`'s segments are `csrfx`, `session`: no match; `sid` no).
 *  Seen on gluecron.com (2026-10-03): `csrf_token` Secure; SameSite=Lax. */
const CSRF_NAME_SEGMENTS = new Set(['csrf', 'xsrf', 'csrftoken', 'xsrftoken']);
function isCsrfTokenCookieName(name) {
  return String(name || '').toLowerCase().split(/[-_]+/).some((seg) => CSRF_NAME_SEGMENTS.has(seg));
}

/** Cookies that hold a UI preference, never a credential — page JS reads them
 *  on purpose (a pre-paint theme script). Every `[-_]` segment of the name
 *  must be a preference word and at least one an anchor word, so `theme`,
 *  `ui_lang`, `locale` pass while `theme_session` and `lang_token` do not. */
const NON_CREDENTIAL_SEGMENTS = new Set(['theme', 'lang', 'locale', 'ui', 'color', 'scheme', 'mode']);
const NON_CREDENTIAL_ANCHORS = new Set(['theme', 'lang', 'locale']);
function isNonCredentialCookieName(name) {
  const segs = String(name || '').toLowerCase().split(/[-_]+/).filter(Boolean);
  return segs.length > 0
    && segs.every((seg) => NON_CREDENTIAL_SEGMENTS.has(seg))
    && segs.some((seg) => NON_CREDENTIAL_ANCHORS.has(seg));
}

// `setCookie(c, NAME, ...)`, `res.cookie(NAME, ...)`, `cookies.set(NAME, ...)`:
// NAME is a string literal or a bare identifier (resolved against a same-file
// `const X = "literal"`).
const COOKIE_CALL_RE =
  /(?:\bsetCookie|\.cookie|\bcookies?\.set|\)\s*\.set)\s*\(\s*(?:[A-Za-z_$][\w$]*\s*,\s*)?(?:(['"`])([^'"`\n]+)\1|([A-Za-z_$][\w$]*))/g;
const COOKIE_LOOKBACK_LINES = 10;

/** The cookie name of the nearest `setCookie(...)`-style call at or above
 *  line `i` (within a short window), or null when it cannot be read. */
function cookieNameNear(lines, i, text) {
  for (let k = i; k >= 0 && k >= i - COOKIE_LOOKBACK_LINES; k -= 1) {
    let last = null;
    COOKIE_CALL_RE.lastIndex = 0;
    let m;
    while ((m = COOKIE_CALL_RE.exec(lines[k])) !== null) last = m;
    if (!last) continue;
    if (last[2] !== undefined) return last[2];
    const id = last[3];
    const decl = new RegExp('\\b(?:const|let|var)\\s+' + id.replace(/\$/g, '\\$') + '\\s*(?::\\s*[\\w.]+\\s*)?=\\s*([\'"`])([^\'"`\\n]+)\\1').exec(text);
    return decl ? decl[2] : null;
  }
  return null;
}

/** A cookie is exempt from `httpOnly:false` only when its resolved name reads
 *  as a PREFERENCE (`locale`, `_medusa_locale`, `theme`, `consent`) and
 *  carries no credential stem anywhere in it. The stems are matched as
 *  substrings of the lower-cased name with separators removed, so the
 *  single-token session names (`PHPSESSID`, `JSESSIONID`, `.ASPXAUTH`, `uid`,
 *  `ticket`) are credentials. Any other name keeps firing. */
const PREFERENCE_NAME_SEGMENTS = new Set(['locale', 'lang', 'language', 'theme', 'consent', 'currency', 'timezone', 'tz', 'region', 'country']);
const CREDENTIAL_STEM_RE = /sess|sid|auth|token|jwt|ticket|login|secret|passw|credential|remember|uid|identity|account|bearer|apikey|oauth|csrf|xsrf|user/;
function isPreferenceCookieName(name) {
  const flat = String(name || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
  if (CREDENTIAL_STEM_RE.test(flat)) return false;
  return String(name || '').replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase()
    .split(/[^a-z0-9]+/).filter(Boolean).some((seg) => PREFERENCE_NAME_SEGMENTS.has(seg));
}

/** Every `Set-Cookie` header on a fetched response — a WHATWG `Headers`
 *  (`.getSetCookie()`, falling back to `.get()` for a single value on older
 *  runtimes) or a plain `{ 'set-cookie': string | string[] }` object. */
function _getSetCookies(headers) {
  if (!headers) return [];
  if (typeof headers.getSetCookie === 'function') return headers.getSetCookie();
  if (typeof headers.get === 'function') {
    const v = headers.get('set-cookie');
    return v ? [v] : [];
  }
  const key = Object.keys(headers).find((k) => k.toLowerCase() === 'set-cookie');
  if (!key) return [];
  const v = headers[key];
  return Array.isArray(v) ? v : [v];
}

/**
 * Live-response equivalent of the static `httpOnly:false` / `secure:false`
 * rules: read the ACTUAL `Set-Cookie` flags from one already-fetched
 * response instead of source. Exported so `/api/scan/url` and the hosted
 * web scan share one definition (Doctrine §4).
 *
 * @param {unknown} headers
 * @returns {Array<{id:string, severity:'error'|'warning'|'info', message:string, suggestion:string}>}
 */
function liveCookieChecks(headers) {
  const findings = [];
  const cookies = _getSetCookies(headers);
  for (const raw of cookies) {
    if (typeof raw !== 'string' || !raw) continue;
    const name = (raw.split('=')[0] || 'cookie').trim() || 'cookie';
    const hasSecure = /;\s*Secure\b/i.test(raw);
    if (!/;\s*HttpOnly\b/i.test(raw) && !isCsrfTokenCookieName(name)) {
      findings.push({
        id: `live-httponly-missing:${name}`, severity: 'warning',
        message: `Cookie "${name}" has no HttpOnly flag on the live response — readable from JS; an XSS bug becomes session takeover`,
        suggestion: `Add the HttpOnly flag: Set-Cookie: ${name}=...; HttpOnly; Secure; SameSite=Lax`,
      });
    }
    if (!hasSecure) {
      findings.push({
        id: `live-secure-missing:${name}`, severity: 'warning',
        message: `Cookie "${name}" has no Secure flag on the live response — can be sent over plain HTTP`,
        suggestion: `Add the Secure flag: Set-Cookie: ${name}=...; HttpOnly; Secure; SameSite=Lax`,
      });
    }
    if (/;\s*SameSite\s*=\s*None/i.test(raw) && !hasSecure) {
      findings.push({
        id: `live-samesite-none-insecure:${name}`, severity: 'warning',
        message: `Cookie "${name}" sets SameSite=None without Secure — browsers reject or drop this combination`,
        suggestion: 'Pair SameSite=None with the Secure flag.',
      });
    }
  }
  return findings;
}

class CookieSecurityModule extends BaseModule {
  constructor() {
    super(
      'cookieSecurity',
      'Cookie / session-security config detector — catches httpOnly:false, weak session secrets, SESSION_COOKIE_* misconfigs'
    );
  }

  async run(result, config) {
    this._cfg = config; // read by the TLS-credential proof (tree coverage, src/core/tree-coverage.js)
    // Hosted URL scan: the route fetched the page once and shared the
    // response headers via config.livePage — Set-Cookie flags (HttpOnly /
    // Secure / SameSite) are visible there without any source to read.
    if (config && config.livePage) {
      // Under --crawl the crawler hands over every page it fetched (#815):
      // each response's Set-Cookie flags are audited, findings folded per page.
      const pages = this._crawledPages(config);
      if (pages) this._runLiveCrawl(pages, config.livePage, result);
      else this._runLive(config.livePage, result);
      return;
    }

    if (this._isUrlOnlyScan(config)) {
      this._notChecked(result, 'this module reads source files (session/cookie config), not a live URL — no project files or fetched page were provided for this scan');
      return;
    }

    const projectRoot = config.projectRoot;
    const files = this._collect(projectRoot);

    if (files.length === 0) {
      result.addCheck('cookie-sec:no-files', true, {
        severity: 'info',
        message: 'No source files to scan',
      });
      return;
    }

    result.addCheck('cookie-sec:scanning', true, {
      severity: 'info',
      message: `Scanning ${files.length} file(s)`,
      fileCount: files.length,
    });

    let issues = 0;
    // Session configs without `secure`, and the app's transport, are judged
    // together once every file is read (_reportSessionTransport).
    const transport = { sessions: [], listeners: [], tls: false };
    const parseIndex = (config && config.parseIndex) || new ParseIndex();

    for (const abs of files) {
      const rel = repoRelative(projectRoot, abs);
      let text;
      try {
        text = fs.readFileSync(abs, 'utf-8');
      } catch {
        continue;
      }
      if (text.length > MAX_FILE_BYTES) {
        // Doctrine 1/6: a file we did not read is reported as not checked, never a pass.
        result.addCheck(`cookie-sec:not-checked:oversize:${rel}`, false, {
          severity: 'info',
          notChecked: true,
          file: rel,
          message: `not checked: ${rel} is over ${MAX_FILE_BYTES / (1024 * 1024)} MB, so cookie flags in it were not read`,
        });
        continue;
      }

      const ext = path.extname(abs).toLowerCase();
      if (JS_EXTS.has(ext)) {
        const astRes = analyzeJsCookieSecurity(text, rel, { parseIndex });
        issues += this._scanJs(rel, text, result, astRes);
        const absent = this._checkSessionCookieConfig(rel, text, astRes);
        if (absent) transport.sessions.push(absent);
        this._readTransport(rel, text, transport);
      } else if (PY_EXTS.has(ext)) {
        issues += this._scanPy(rel, text, result);
      }
    }
    issues += this._reportSessionTransport(transport, result, projectRoot);

    result.addCheck('cookie-sec:summary', true, {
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

  /** Live-URL mode: `livePage` is `{ url, status, headers, html }` from ONE
   *  shared fetch the route already made (config.livePage). */
  _runLive(livePage, result) {
    const issues = this._auditLivePage(livePage, result);
    result.addCheck('cookie-sec:live-summary', true, {
      severity: 'info',
      message: issues === 0
        ? 'Live cookie check: no Set-Cookie flag issues found (or the response set no cookies)'
        : `Live cookie check: ${issues} issue(s) found on the fetched response`,
    });
  }

  /**
   * Every page the crawl fetched (#815), each response's Set-Cookie flags
   * audited by `_auditLivePage` and folded per finding by
   * `BaseModule#_foldLivePages`. A page the engine kept no headers for (the
   * browser crawl) is not audited; if none has any, the entry page's own
   * fetch is audited as before.
   */
  _runLiveCrawl(pages, livePage, result) {
    const withHeaders = pages.filter((p) => p.headers);
    if (withHeaders.length === 0) {
      this._runLive(livePage, result);
      return;
    }
    const issues = this._foldLivePages(withHeaders, result, (page, sink) => this._auditLivePage(page, sink));
    result.addCheck('cookie-sec:live-summary', true, {
      severity: 'info',
      message: issues === 0
        ? `Live cookie check: no Set-Cookie flag issues found on ${withHeaders.length} crawled page(s)`
        : `Live cookie check: ${issues} distinct issue(s) found across ${withHeaders.length} crawled page(s)`,
    });
  }

  /** The checks themselves, against one live response. Returns the issue count. */
  _auditLivePage(livePage, result) {
    const findings = liveCookieChecks(livePage && livePage.headers);
    for (const f of findings) {
      result.addCheck(`cookie-sec:${f.id}`, false, {
        severity: f.severity,
        message: f.message,
        suggestion: f.suggestion,
      });
    }
    return findings.length;
  }

  /**
   * The ABSENT flag, not just the false one. `session({ cookie: { … } })`
   * that never says `secure: true` ships the session id over plain HTTP —
   * express-session's default is secure:false, and the classic planted
   * form is `// secure: true` left commented out (NodeGoat A5; 2026-08-18
   * audit advancement #6 — "cookie flags" was a recall miss because the
   * line rules only fire on an explicit `secure: false`).
   *
   * Comments are blanked (newlines preserved, so line numbers hold) before
   * the check — a commented-out flag is an absent flag.
   */
  _checkSessionCookieConfig(rel, text, astRes) {
    // Both module systems: the CommonJS-only test let every ESM
    // `import session from 'express-session'` skip this rule (2026-09-05).
    if (!SESSION_MIDDLEWARE_RE.test(text)) return null;
    if (astRes && astRes.ok && astRes.sessionAbsentLines.length > 0) {
      const isExample = /(^|\/)(examples?|samples?|demos?)\//.test(rel) || isIllustrationPath(rel.toLowerCase());
      return { rel, line: astRes.sessionAbsentLines[0], appCode: !(this._isTestPath(rel) || isExample) };
    }
    const live = text
      .replace(/\/\*[\s\S]*?\*\//g, (s) => s.replace(/[^\n]/g, ' '))
      .replace(/\/\/[^\n]*/g, ' ');
    const m = live.match(/\bsession\s*\(\s*\{/);
    if (!m) return null;
    const start = live.indexOf('{', m.index);
    let depth = 0;
    let end = -1;
    for (let i = start; i < Math.min(live.length, start + 8000); i += 1) {
      const c = live[i];
      if (c === '{') depth += 1;
      else if (c === '}') { depth -= 1; if (depth === 0) { end = i; break; } }
    }
    if (end === -1) return null;
    const block = live.slice(start, end + 1);
    // An explicit `secure: false` is the existing js-secure-false line
    // rule's job; `secure: true` (or the express-session 'auto' mode) is
    // configured. Only the ABSENT case is ours.
    if (/secure\s*:/.test(block)) return null;
    const line = live.slice(0, m.index).split(/\r?\n/).length;
    // Example/demo apps teach the shape, they don't ship it — info, so a
    // library repo's examples/ dir (expressjs/express has four) doesn't
    // read as four security warnings.
    const isExample = /(^|\/)(examples?|samples?|demos?)\//.test(rel) || isIllustrationPath(rel.toLowerCase());
    return { rel, line, appCode: !(this._isTestPath(rel) || isExample) };
  }

  /** Record this file's live transport facts: plain-HTTP listeners and TLS evidence. */
  _readTransport(rel, text, transport) {
    if (this._isTestPath(rel) || isIllustrationPath(rel.toLowerCase())) return;
    if (!/createServer|https|tls|trust proxy|createSecureServer/.test(text)) return;
    const masked = maskSource(text, rel);
    const live = (re, onHit) => {
      re.lastIndex = 0;
      let m;
      while ((m = re.exec(text)) !== null) if (masked[m.index] === text[m.index]) onHit(m);
    };
    live(TLS_EVIDENCE_RE, () => { transport.tls = true; });
    live(HTTP_LISTENER_RE, (m) => {
      const line = text.slice(0, m.index).split(/\r?\n/).length;
      const lines = text.split(/\r?\n/);
      if (this._suppressed(lines, line - 1)) return;
      transport.listeners.push({ rel, line });
    });
  }

  /**
   * The ABSENT `secure` flag, judged against the app's transport.
   *
   * Without transport evidence it is a warning (`js-session-secure-absent`):
   * a TLS-terminating proxy the code cannot see may be in front. When the
   * app's own code points at cleartext — application code (not a test or
   * example) starts a plain `http.createServer`, and NO live file has an
   * HTTPS/TLS server, the https/tls module, or Express's `trust proxy` — two
   * WARNINGS, one per defect (2026-10-26: error -> warning; code with no TLS
   * in it does not prove the wire is plain, a TLS-terminating load balancer
   * is invisible to a repository scan):
   *
   *   cookie-sec:js-session-cleartext           the session config: the
   *       session id is sent on every request over a channel the code
   *       proves is plain HTTP (CWE-614 / CWE-319);
   *   cookie-sec:js-session-cleartext-listener  the listener: a session app
   *       — logins, the session id — served over HTTP only (CWE-319).
   *
   * Never the warning and the error for the same line.
   */
  _reportSessionTransport(transport, result, projectRoot) {
    const appSessions = transport.sessions.filter((s) => s.appCode);
    const proven = appSessions.length > 0 && transport.listeners.length > 0 && !transport.tls;
    // The one fact that tells a switched-off HTTPS server from a load balancer
    // (src/core/tls-credentials.js): the repository commits a TLS private key
    // and certificate and no live file names them. Then the plain listener is
    // not a proxy's backend — an ERROR; without it the warning stands.
    const creds = proven && projectRoot ? unusedTlsCredentials(projectRoot, (rel) => this._isTestPath(rel), { incomplete: isPartialTree(this._cfg) }) : null;
    const disabled = Boolean(creds && creds.proven);
    const severity = disabled ? 'error' : 'warning';
    const why = disabled ? ` The repository commits its own TLS private key and certificate (${creds.files.join(', ')}) and no live code or config loads them: the HTTPS server was switched off, not moved behind a proxy.` : '';
    let n = 0;
    for (const s of transport.sessions) {
      if (proven && s.appCode) {
        const via = transport.listeners.map((l) => `${l.rel}:${l.line}`).join(', ');
        result.addCheck(`cookie-sec:js-session-cleartext:${s.rel}:${s.line}`, false, {
          severity,
          message: `session cookie never sets \`secure: true\`, and this app serves it over plain HTTP only (http.createServer at ${via}; no HTTPS/TLS server, https/tls module or \`trust proxy\` anywhere in live code) — ${disabled ? 'the session id crosses the network in cleartext on every request (CWE-614, CWE-319).' + why : 'unless a load balancer terminates TLS in front of it, the session id crosses the network in cleartext on every request (CWE-614, CWE-319)'}`,
          file: s.rel,
          line: s.line,
          fix: 'Serve over TLS (`https.createServer({ key, cert }, app)`, or a TLS proxy with `app.set("trust proxy", 1)`) and set `cookie: { secure: true, httpOnly: true }` (or `secure: "auto"`).',
        });
      } else {
        result.addCheck(`cookie-sec:js-session-secure-absent:${s.rel}:${s.line}`, false, {
          severity: s.appCode ? 'warning' : 'info',
          message: 'session cookie config never sets `secure: true` — the session id will be sent over plain HTTP (a commented-out flag is an absent flag)',
          file: s.rel,
          line: s.line,
          fix: 'Set `cookie: { secure: true }` (behind a proxy also set `app.set("trust proxy", 1)`), or `secure: "auto"`.',
        });
      }
      n += 1;
    }
    if (proven) {
      for (const l of transport.listeners) {
        result.addCheck(`cookie-sec:js-session-cleartext-listener:${l.rel}:${l.line}`, false, {
          severity,
          message: `the app's only server is plain HTTP (http.createServer) and it issues a session cookie (${appSessions.map((x) => `${x.rel}:${x.line}`).join(', ')}) — ${disabled ? 'logins and the session id cross the network unencrypted' : 'unless a load balancer terminates TLS in front of it, logins and the session id cross the network unencrypted'}; no HTTPS/TLS server, https/tls module or \`trust proxy\` exists anywhere in live code (CWE-319).${why}`,
          file: l.rel,
          line: l.line,
          fix: 'Start an HTTPS server (`https.createServer({ key, cert }, app)`) or terminate TLS at a proxy and declare it (`app.set("trust proxy", 1)`), then set the session cookie `secure: true`.',
        });
        n += 1;
      }
    }
    return n;
  }

  _scanJs(rel, text, result, astRes) {
    const isTest = this._isTestPath(rel);
    const errSev = isTest ? 'warning' : 'error';
    const warnSev = isTest ? 'info' : 'warning';
    const lines = text.split(/\r?\n/);

    // Primary path: AST constant-propagation prover via ParseIndex. Falls back
    // to masked-line regex only when the parser is unavailable or fails to parse.
    if (astRes && astRes.ok) {
      let issues = 0;
      for (const hit of astRes.findings) {
        const lineIdx = hit.line - 1;
        if (this._suppressed(lines, lineIdx)) continue;
        if (hit.id === 'js-httponly-false') {
          const cookieName = hit.cookieName || cookieNameNear(lines, lineIdx, text);
          if (cookieName && (isCsrfTokenCookieName(cookieName) || isNonCredentialCookieName(cookieName) || isPreferenceCookieName(cookieName))) continue;
          result.addCheck(`cookie-sec:js-httponly-false:${rel}:${hit.line}`, false, {
            severity: errSev,
            message: '`httpOnly: false` on a session cookie — readable from JS. XSS becomes session takeover.',
            file: rel,
            line: hit.line,
          });
          issues += 1;
        } else if (hit.id === 'js-secure-false') {
          result.addCheck(`cookie-sec:js-secure-false:${rel}:${hit.line}`, false, {
            severity: warnSev,
            message: '`secure: false` allows the cookie over plain HTTP — a network attacker can read it.',
            file: rel,
            line: hit.line,
          });
          issues += 1;
        } else if (hit.id === 'js-samesite-none-insecure') {
          result.addCheck(`cookie-sec:js-samesite-none-insecure:${rel}:${hit.line}`, false, {
            severity: warnSev,
            message: '`sameSite: "none"` without `secure: true` — browsers reject or drop cross-site cookies sent over plain HTTP.',
            file: rel,
            line: hit.line,
          });
          issues += 1;
        } else if (hit.id === 'js-weak-secret') {
          if (isLabelMapEntry(hit.value, lines, lineIdx) || isGenerationOnlyScript(rel, text)) continue;
          result.addCheck(`cookie-sec:js-weak-secret:${rel}:${hit.line}`, false, {
            severity: errSev,
            message: `Session secret is a known-weak placeholder ("${hit.value}") — replace before deploy.`,
            file: rel,
            line: hit.line,
            value: hit.value,
          });
          issues += 1;
        }
      }
      return issues;
    }

    const masked = this._maskedLines(text);
    let issues = 0;

    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];        // raw: the secret's value, `cookie-ok` markers
      const code = masked[i] || ''; // masked: every pattern match
      if (this._suppressed(lines, i)) continue;

      for (const rule of JS_RULES) {
        if (!rule.re.test(code)) continue;
        if (rule.id === 'js-httponly-false') {
          // Double-submit CSRF token cookies and UI-preference cookies are
          // read by page JS on purpose (the live-response check already
          // exempts the CSRF name; this is the static twin).
          const cookieName = cookieNameNear(lines, i, text);
          if (cookieName && (isCsrfTokenCookieName(cookieName) || isNonCredentialCookieName(cookieName) || isPreferenceCookieName(cookieName))) continue;
        }
        result.addCheck(`cookie-sec:${rule.id}:${rel}:${i + 1}`, false, {
          severity: rule.sev === 'err' ? errSev : warnSev,
          message: rule.message,
          file: rel,
          line: i + 1,
        });
        issues += 1;
      }

      const weakMatch = this._matchOnRaw(code, line, JS_WEAK_SECRET_SHAPE_RE, JS_WEAK_SECRET_RE);
      if (weakMatch && !isLabelMapEntry(weakMatch[1], lines, i) && !isGenerationOnlyScript(rel, text)) {
        result.addCheck(`cookie-sec:js-weak-secret:${rel}:${i + 1}`, false, {
          severity: errSev,
          message: `Session secret is a known-weak placeholder ("${weakMatch[1]}") — replace before deploy.`,
          file: rel,
          line: i + 1,
          value: weakMatch[1],
        });
        issues += 1;
      }
    }
    return issues;
  }

  _scanPy(rel, text, result) {
    const isTest = this._isTestPath(rel);
    // A framework's defaults file defines the setting rather than deploying
    // it — every rule drops to info there, and the message says so.
    const isDefaults = PY_FRAMEWORK_DEFAULTS_RE.test(String(rel).replace(/\\/g, '/'));
    const errSev = isDefaults ? 'info' : isTest ? 'warning' : 'error';
    const warnSev = isDefaults || isTest ? 'info' : 'warning';
    const defaultsNote = isDefaults
      ? ' This is a framework defaults file — it defines the setting; the application overrides it in its own settings.'
      : '';
    const lines = text.split(/\r?\n/);
    let issues = 0;
    const scanned = scanPyCode(lines);
    let nameIndex = null; // every identifier's bindings and rebinds, built once per file on first need

    for (let i = 0; i < lines.length; i += 1) {
      if (scanned[i] === null) continue; // wholly inside a triple-quoted string: documentation, not code

      const codeLine = scanned[i];

      if (this._suppressed(lines, i)) continue;

      const m1 = PY_COOKIE_SECURE_FALSE_RE.exec(codeLine);
      if (m1) {
        result.addCheck(`cookie-sec:py-cookie-secure-false:${rel}:${i + 1}`, false, {
          severity: warnSev,
          message: `\`${m1[1]} = False\` — cookie will ride over plain HTTP. Network attacker can read it.${defaultsNote}`,
          file: rel,
          line: i + 1,
          setting: m1[1],
        });
        issues += 1;
      }
      const m2 = PY_COOKIE_HTTPONLY_FALSE_RE.exec(codeLine);
      if (m2) {
        const isCsrf = m2[1] === PY_CSRF_HTTPONLY_SETTING;
        result.addCheck(`cookie-sec:py-cookie-httponly-false:${rel}:${i + 1}`, false, {
          severity: isCsrf ? warnSev : errSev,
          message: isCsrf
            ? `\`${m2[1]} = False\` — Django's documented default; HttpOnly on the CSRF cookie adds no practical protection (the token is in the DOM and page JS reads it for AJAX). Confirm it was meant, not a gate.${defaultsNote}`
            : `\`${m2[1]} = False\` — cookie readable from JS. XSS becomes session takeover.${defaultsNote}`,
          file: rel,
          line: i + 1,
          setting: m2[1],
        });
        issues += 1;
      }
      if (PY_HTTPONLY_KWARG_FALSE_RE.test(codeLine)) {
        // The CSRF double-submit cookie is meant to be read by page JS; only
        // this httponly rule is exempted, and only by the cookie's own name.
        const cookieArg = setCookieFirstArg(lines, i);
        if (cookieArg !== null) {
          if (!nameIndex) nameIndex = buildNameIndex(text, lines);
          if (isCsrfCookieArg(nameIndex, cookieArg)) continue;
        }
        result.addCheck(`cookie-sec:py-fastapi-httponly-false:${rel}:${i + 1}`, false, {
          severity: errSev,
          message: `\`httponly=False\` on a Response.set_cookie / Starlette cookie — readable from JS.${defaultsNote}`,
          file: rel,
          line: i + 1,
        });
        issues += 1;
      }
    }
    return issues;
  }

  _suppressed(lines, i) {
    return (lines[i] && SUPPRESS_RE.test(lines[i])) ||
      (i > 0 && lines[i - 1] && SUPPRESS_RE.test(lines[i - 1]));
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

module.exports = CookieSecurityModule;
module.exports.liveCookieChecks = liveCookieChecks;
