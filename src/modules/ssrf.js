/**
 * SSRF / URL-Validation-Gap Module — user-controlled URLs in HTTP calls.
 *
 * SSRF (Server-Side Request Forgery) is OWASP A10:2021. The classic
 * bug: a server accepts a URL from the client and fetches it, letting
 * the attacker pivot to internal services (cloud metadata at
 * 169.254.169.254, RFC1918 ranges, localhost admin panels, Redis on
 * 6379, the Docker socket). Capital One's 2019 $190M breach was SSRF.
 *
 * Competitors: Semgrep has narrow per-language rules. Snyk flags the
 * function signature, not the call site. SonarQube has one Java rule
 * that misses every Node codebase. Nothing unified for JS/TS.
 *
 * Approach (line-heuristic, string-aware, no AST):
 *
 *   1. Walk JS/TS sources (skip tests).
 *   2. Track the current function's "tainted" variables — assignments
 *      from request-body/query/params/headers or webhook event bodies.
 *   3. Find HTTP client call sites (fetch/axios/got/http.request/
 *      needle/superagent/request/undici.request/ky).
 *   4. For each call, inspect the first argument (or `url:` option):
 *        - Direct reference to `req.body.*`/`req.query.*`/`req.params.*`
 *          /`ctx.request.*`/`event.body` → error (direct SSRF)
 *        - Reference to a tainted variable defined earlier in the
 *          function with no validation call between → error (tainted)
 *        - String contains a hardcoded metadata-service IP
 *          (169.254.169.254, metadata.google.internal,
 *          100.100.100.200, metadata.azure.com) → error
 *        - Reference to a user-shaped variable (`userUrl`, `targetUrl`,
 *          `webhookUrl`, `callbackUrl`, `imageUrl`, `redirectUrl`)
 *          with no visible validation → warning
 *   5. Validation shapes that suppress findings:
 *        - `validateUrl(x)` / `isValidUrl(x)` / `assertSafeUrl(x)`
 *        - `allowedHosts.includes(...)` / `ALLOWLIST.has(...)` on same var
 *        - `new URL(x).hostname` being checked against a set
 *        - `ssrf-req-filter` / `ssrf-filter` / `request-filtering-agent`
 *          / `safe-url` / `ssrfcheck` import anywhere in the file
 *        - `URL.canParse` guard + host check
 *
 * Rules:
 *
 *   error:   HTTP client call with a URL argument that is (or was
 *            assigned from) a request-body/query/params/headers field
 *            with no visible validation between assignment and call.
 *            (rule: `ssrf:tainted-url:<rel>:<line>`)
 *
 *   error:   HTTP client call to a hardcoded metadata-service endpoint
 *            (AWS/GCP/Azure/Alibaba) outside a test file. Usually a
 *            leaked internal exploit or a forgotten debug call.
 *            (rule: `ssrf:metadata-endpoint:<rel>:<line>`)
 *
 *   warning: HTTP client call whose URL argument is a variable with a
 *            user-input-shaped name (`userUrl`, `webhookUrl`,
 *            `callbackUrl`, `targetUrl`, `redirectUrl`, `imageUrl`,
 *            `sourceUrl`, `remoteUrl`) with no visible validation in
 *            the preceding window.
 *            (rule: `ssrf:unvalidated-url-var:<rel>:<line>`)
 *
 *   info:    File imports an SSRF-filtering library
 *            (`ssrf-req-filter`, `request-filtering-agent`, etc.) —
 *            recorded for dashboard confidence.
 *            (rule: `ssrf:library-ok:<rel>:<line>`)
 *
 * Validation evidence (closed vocabulary, tied to the sink's variable): a call
 * whose callee segments begin or end with a validating verb and carry no
 * negating segment (`guard(u)`, `assertPublic(u)`, `ssrfGuard.check(u)`
 * validate; `skipGuard(u)`, `safeguard(u)` do not), with the variable or a
 * value derived from it (`new URL(u)`, `.hostname`) among its arguments; or a
 * comparison / membership test of it in an `if` whose block exits or holds
 * the sink. Taint scopes are real function scopes (parameters shadow).
 *
 * NOT covered (shared misses, by design for now): destructuring renames
 * (`const { target: url } = req.query`), default parameters as sources,
 * template-string URLs, object properties (`opts.url`), taint through helper
 * calls, `axios({ url })`, and validation that is only a schema parse.
 *
 * TODO(gluecron): host-neutral — pure source scan.
 */

const fs = require('fs');
const { repoRelative } = require('../core/repo-path');
const BaseModule = require('./base-module');
const { splitLines } = require('../core/text-lines');
const { analyzeSsrfAst } = require('../core/ast-ssrf');
const { astSsrfChecks } = require('../core/ast-ssrf-checks');
const { trackFixedOriginVar, hasFixedOriginPrefix, isHelperWrappedExpr, isHostPinRegexTest, matchInlineArrayAllowlist, allOrDisjunctsAllowed } = require('../core/ssrf-fp-guards');
const SOURCE_EXTS = new Set(['.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx', '.mts', '.cts']);
const HTTP_CLIENT_RES = [
  /(?:(?<![.?])\b|(?:globalThis|window|self)\.)fetch\s*\(/,
  /(?<![.?])\baxios\s*\(/, /\baxios\.(?:get|post|put|patch|delete|head|options|request)\s*\(/,
  /(?<![.?])\bgot\s*\(/, /\bgot\.(?:get|post|put|patch|delete|head)\s*\(/,
  /\bhttp\.(?:get|request)\s*\(/, /\bhttps\.(?:get|request)\s*\(/,
  /(?<![.?])\bneedle\s*\(/, /\bneedle\.(?:get|post|put|delete|head)\s*\(/,
  /\bsuperagent\.(?:get|post|put|delete|head)\s*\(/,
  /(?<![.?])\brequest\s*\(/, /\brequest\.(?:get|post|put|delete|head)\s*\(/,
  /\bundici\.(?:request|fetch)\s*\(/,
  /(?<![.?])\bky\s*\(/, /\bky\.(?:get|post|put|patch|delete|head)\s*\(/,
];

// Inline taint patterns that are OK to flag even without tracking.
const INLINE_TAINT_RE = /\b(?:req|request|ctx|event)\.(?:body|query|params|headers)[.[][\w$'"[\]]+/;

// Known cloud / container metadata endpoints — baked-in SSRF exploits.
const METADATA_ENDPOINT_RE = /\b(?:169\.254\.169\.254|100\.100\.100\.200|fd00:ec2::254|metadata\.google\.internal|metadata\.azure\.com|metadata\.goog)\b/i;

// Variable names that strongly suggest user-controlled URL.
const SUSPICIOUS_VAR_RE = /\b(?:user|target|callback|webhook|redirect|image|source|remote|import|proxy|forward|destination|external|fetch|third[Pp]arty)(?:Url|URL|Uri|URI|Endpoint|Host)\b/;

// ---------------------------------------------------------------------------
// Scope pass: ONE linear walk over the masked file (no per-brace re-slicing,
// so cost is linear in file size however long a line is). A `{` opens a
// FUNCTION scope after a function head, a method head or `=>`; control-flow
// blocks, object literals and class bodies are plain blocks.
// ---------------------------------------------------------------------------
const CONTROL_HEADS = new Set(['if', 'for', 'while', 'switch', 'catch', 'with']);
const TYPE_PUNCT = new Set([',', ':', '<', '>', '[', ']', '.', '|', '&', '?']); // keep a pending `(...)` across a TS return type

function splitTopLevel(text) {
  const parts = [];
  let depth = 0;
  let cur = '';
  for (const ch of text) {
    if (ch === '(' || ch === '{' || ch === '[') depth += 1;
    else if (ch === ')' || ch === '}' || ch === ']') depth -= 1;
    if (ch === ',' && depth === 0) { parts.push(cur); cur = ''; } else cur += ch;
  }
  parts.push(cur);
  return parts;
}

// Names a parameter list binds (plain, destructured, defaulted, decorated).
function paramNames(text) {
  const names = [];
  for (let part of splitTopLevel(text)) {
    part = part.trim().replace(/@[\w$.]+\s*(?:\([^)]*\))?\s*/g, '').replace(/^\.\.\./, '').replace(/^(?:(?:public|private|protected|readonly)\s+)+/, '');
    if (part[0] === '{' || part[0] === '[') {
      let depth = 0;
      let end = part.length;
      for (let k = 0; k < part.length; k += 1) {
        if (part[k] === '{' || part[k] === '[') depth += 1;
        else if (part[k] === '}' || part[k] === ']') { depth -= 1; if (depth === 0) { end = k; break; } }
      }
      for (const m of part.slice(0, end).matchAll(/([A-Za-z_$][\w$]*)(?!\s*:)(?![\w$])/g)) names.push(m[1]);
    } else {
      const m = part.match(/^[A-Za-z_$][\w$]*/);
      if (m && m[0] !== 'this') names.push(m[0]);
    }
  }
  return names;
}

// Brace events per line: {open:true, fn, params} / {open:false, leading}.
function scopeEvents(masked) {
  const full = masked.map((l) => l || '').join('\n');
  const events = masked.map(() => null);
  const stack = [];
  let line = 0;
  let lineStart = 0;
  let leading = true;
  let prevTok = '';
  let prevPrev = '';
  let pending = null; // the `(...)` group that just closed (kept across a TS return type)
  let arrowParams = [];
  let sawClass = false;
  const emit = (ev) => { (events[line] || (events[line] = [])).push(ev); };
  const setTok = (t) => { prevPrev = prevTok; prevTok = t; };
  const n = full.length;
  for (let p = 0; p < n;) {
    const ch = full[p];
    if (ch === '\n') { line += 1; leading = true; p += 1; lineStart = p; continue; }
    if (ch === ' ' || ch === '\t' || ch === '\r') { p += 1; continue; }
    const cc = full.charCodeAt(p);
    if ((cc >= 97 && cc <= 122) || (cc >= 65 && cc <= 90) || cc === 95 || cc === 36) {
      let e = p + 1;
      for (let c = full.charCodeAt(e); (c >= 97 && c <= 122) || (c >= 65 && c <= 90) || (c >= 48 && c <= 57) || c === 95 || c === 36; c = full.charCodeAt(e)) e += 1;
      const id = full.slice(p, e);
      if (id === 'class') sawClass = true;
      p = e; leading = false; setTok(id); continue;
    }
    if (ch === '=' && full[p + 1] === '>') {
      arrowParams = pending ? paramNames(full.slice(pending.open + 1, pending.close)) : (/^[A-Za-z_$]/.test(prevTok) ? [prevTok] : []);
      pending = null; leading = false; setTok('=>'); p += 2; continue;
    }
    p += 1;
    if (ch === '(') {
      stack.push({ open: p - 1, head: prevTok === '*' && prevPrev === 'function' ? 'function' : prevTok, headPrev: prevPrev });
      pending = null; leading = false;
    } else if (ch === ')') {
      const g = stack.pop();
      if (g) { g.close = p - 1; pending = g; } else pending = null;
    } else if (ch === '{') {
      let fn = false;
      let params = [];
      if (prevTok === '=>') { fn = true; params = arrowParams; }
      else if (!sawClass && pending) {
        const { head, headPrev } = pending;
        const control = CONTROL_HEADS.has(head) || (head === 'await' && headPrev === 'for');
        if (!control && /^[A-Za-z_$]/.test(head)) { fn = true; params = paramNames(full.slice(pending.open + 1, pending.close)); }
      }
      emit({ open: true, fn, params, col: p - 1 - lineStart });
      pending = null; sawClass = false; leading = false;
    } else if (ch === '}') {
      emit({ open: false, leading, col: p - 1 - lineStart });
      pending = null; sawClass = false;
    } else if (ch === ';') {
      pending = null; sawClass = false;
    } else if (!TYPE_PUNCT.has(ch)) {
      pending = null;
    }
    if (ch !== '}' && ch !== ')' && ch !== ';' && ch !== ',') leading = false;
    setTok(ch);
  }
  return events;
}

// --- Validation evidence -----------------------------------------------------
// A call validates the sink's variable only when ALL hold: (a) the variable (or
// a value derived from it) is an argument; (b) the callee is about the
// DESTINATION (a destination noun among its camel/snake/dot segments, or a bare
// guard form: `guard`, `<destination>Guard`, `<guard>.method`), and no segment
// negates it; (c) its failure stops the sink: an assert-style callee used as a
// statement or assignment (assumed to throw), or any validator whose RESULT
// gates an exit or the sink, or replaces the variable. `isSafe(url);` with the
// result dropped, `healthCheck(url)`, `check(url)`, `require(url)` are not.
const NEGATING_SEGS = new Set(['skip', 'disable', 'disabled', 'no', 'bypass', 'ignore', 'unsafe', 'without', 'off', 'not', 'mock', 'fake', 'stub', 'noop']);
const DEST_NOUNS = new Set(['url', 'uri', 'href', 'link', 'host', 'hostname', 'origin', 'domain', 'address', 'addr', 'endpoint', 'target', 'destination', 'dest', 'ssrf', 'egress', 'outbound', 'redirect', 'webhook', 'callback', 'proxy', 'upstream', 'remote', 'network', 'ip']);
const QUALIFIER_SEGS = new Set(['public', 'private', 'internal', 'local', 'loopback', 'reserved']); // only with assert / ensure / is
const ASSERT_VERBS = new Set(['assert', 'ensure', 'validate', 'verify', 'sanitize', 'sanitise', 'require', 'check', 'block', 'allow']);
const BOOL_VERBS = new Set(['is', 'has', 'can', 'should']);
const GUARD_METHOD_VERBS = new Set(['check', 'assert', 'ensure', 'validate', 'verify', 'enforce', 'require', 'guard', 'sanitize', 'sanitise']);

const segmentsOf = (name) => name.replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2').replace(/([a-z\d])([A-Z])/g, '$1 $2').split(/[\s_$-]+/).filter(Boolean).map((x) => x.toLowerCase());

// 'guard' | 'assert' | 'bool' | null for a callee chain such as `this.guard.check`.
function classifyCallee(chain) {
  const parts = chain.replace(/\s+/g, '').split('.');
  const all = parts.flatMap(segmentsOf);
  if (all.some((x) => NEGATING_SEGS.has(x))) return null;
  const last = segmentsOf(parts[parts.length - 1]);
  const guardForm = (segs) => segs[segs.length - 1] === 'guard' && (segs.length === 1 || segs.some((x) => DEST_NOUNS.has(x)));
  if (guardForm(last)) return 'guard'; // the guard object called directly
  if (parts.length > 1 && guardForm(segmentsOf(parts[parts.length - 2]))) {
    // a method on a guard object validates only if the method itself is a validating verb
    if (GUARD_METHOD_VERBS.has(last[0])) return 'guard';
    return BOOL_VERBS.has(last[0]) ? 'bool' : null;
  }
  const dest = all.some((x) => DEST_NOUNS.has(x));
  const qual = all.some((x) => QUALIFIER_SEGS.has(x));
  if (ASSERT_VERBS.has(last[0])) return dest || (qual && (last[0] === 'assert' || last[0] === 'ensure')) ? 'assert' : null;
  if (BOOL_VERBS.has(last[0])) return dest || qual ? 'bool' : null;
  return null;
}

const escapeRe = (t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const PARSE_RE = /\bnew\s+URL\s*\(|\bURL\.parse\s*\(|\burl\.parse\s*\(|\bparseUrl\s*\(|\.(?:hostname|host|origin|protocol)\b/;
const SCHEME_RE = /\.protocol\b/;
const TRIVIAL_SIDE_RE = /^\s*(?:null|undefined|NaN|void\s+0|\d[\w.]*|(["'`])\1)\s*\)*\s*$/;
const THROW_RE = /\bthrow\b/;
const LEAVE_RE = /\b(?:return|continue|break)\b|\bprocess\.exit\s*\(|\.(?:end|send|sendStatus|json|status|redirect|reject)\s*\(|\bnext\s*\(/;
const EXIT_RE = new RegExp(`${THROW_RE.source}|${LEAVE_RE.source}`);
const MAX_SPAN_LINES = 10;

// Index of the bracket closing the one at `open` (text[open] is the opener),
// bounded to `maxLines` newlines; -1 when not closed inside the bound.
function matchClose(text, open, maxLines) {
  const o = text[open];
  const c = o === '(' ? ')' : o === '{' ? '}' : ']';
  let depth = 0;
  let nl = 0;
  for (let k = open; k < text.length; k += 1) {
    const ch = text[k];
    if (ch === '\n' && (nl += 1) > maxLines) return -1;
    if (ch === o) depth += 1;
    else if (ch === c) { depth -= 1; if (depth === 0) return k; }
  }
  return -1;
}

// SSRF-filter library imports anywhere in the file → library-ok.
const SSRF_LIB_RE = /(?:require\s*\(\s*['"]|from\s+['"])(?:ssrf-req-filter|ssrf-filter|request-filtering-agent|safe-url|ssrfcheck|@[^/]+\/ssrf[^'"]*)['"]/;

class SSRFModule extends BaseModule {
  constructor() {
    super(
      'ssrf',
      'SSRF / URL-validation gap detector — user-controlled URLs handed to fetch/axios/got/node-http without validation',
    );
  }

  async run(result, config) {
    const projectRoot = config.projectRoot;
    const files = this._findFiles(projectRoot);

    if (files.length === 0) {
      result.addCheck('ssrf:no-files', true, {
        severity: 'info',
        notApplicable: true,
        message: 'No JS/TS source files found — skipping',
      });
      return;
    }

    result.addCheck('ssrf:scanning', true, {
      severity: 'info',
      message: `Scanning ${files.length} JS/TS file(s) for SSRF / URL-validation gaps`,
    });

    let issues = 0;
    const parseIndex = config && config._parseIndex;
    for (const file of files) {
      issues += this._scanFile(file, projectRoot, result, parseIndex);
    }

    result.addCheck('ssrf:summary', true, {
      severity: 'info',
      message: `SSRF scan: ${files.length} file(s), ${issues} issue(s)`,
    });
  }

  // KI #104: the shared walk replaces a private readdir copy so `--diff` /
  // `--pr` scans only touch changed files. `.terraform` is the one exclude
  // not in the shared defaults.
  _findFiles(projectRoot) {
    return this._collectFiles(projectRoot, [...SOURCE_EXTS], ['.terraform']);
  }

  _scanFile(file, projectRoot, result, parseIndex) {
    let content;
    try { content = fs.readFileSync(file, 'utf-8'); } catch { return 0; }

    const rel = repoRelative(projectRoot, file);
    const isTestFile = this._isTestPath(rel);
    const lines = content.split(/\r?\n/);
    const masked = this._maskedLines(content);
    let issues = 0;
    const flaggedLines = new Set();

    // Library-ok short-circuit: if the file imports an SSRF-filter,
    // we record info and still scan (library presence ≠ usage on every
    // call site) but we'll downgrade the hardcoded-metadata rule since
    // the codebase is clearly aware.
    const hasSsrfLib = SSRF_LIB_RE.test(content);
    if (hasSsrfLib) {
      issues += this._flag(result, `ssrf:library-ok:${rel}`, {
        severity: 'info',
        file: rel,
        message: `${rel} imports an SSRF-filter library — good`,
      });
    }

    // Taint map: `varName` → line number of last assignment from a
    // request body/query/params/headers source (within current function).
    // The "current function" is a real function scope on a brace stack
    // (declaration, method, arrow, function expression); `if`/`for`/`while`/
    // `switch`/`catch` blocks and nested callbacks never wipe the taint.
    const stack = [{ fn: true, map: new Map(), startLine: 0 }];
    const fixedOriginVars = new Set();
    const allEvents = scopeEvents(masked);
    let pendingAfter = [];
    for (let i = 0; i < lines.length; i += 1) {
      this._applyEvents(stack, pendingAfter, i);
      pendingAfter = [];
      const code = masked[i] || '';
      if (!code.trim()) continue;
      trackFixedOriginVar(code, lines[i], fixedOriginVars);

      // Scope events for this line (from the one-pass scope walk): leading `}`
      // close first, everything through the last open before the line's code, trailing closes after it.
      const events = allEvents[i] ? [...allEvents[i]] : [];
      while (events.length && !events[0].open && events[0].leading) this._applyEvents(stack, [events.shift()], i);
      let lastOpen = -1;
      events.forEach((e, k) => { if (e.open) lastOpen = k; });
      const before = events.slice(0, lastOpen + 1); // balanced pairs inside the line settle first
      const after = events.slice(lastOpen + 1); // trailing closes apply after the line's code
      this._applyEvents(stack, before, i);
      pendingAfter = after;
      const top = () => this._fnScopes(stack).pop();
      const scopeStart = () => top().startLine;

      // --- Track taint assignments ---
      // `const x = req.body.url;` / `let x = req.query.target;` / etc.
      const taintAssign = code.match(
        /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*([^;]*?\b(?:req|request|ctx|event)\.(?:body|query|params|headers|rawBody)\b[^;]*)/,
      );
      const plainDecl = code.match(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=/);
      if (taintAssign) {
        const eqOff = lines[i].indexOf('=');
        const rawRhs = eqOff >= 0 ? lines[i].slice(eqOff + 1) : '';
        top().map.set(taintAssign[1], (hasFixedOriginPrefix(rawRhs, fixedOriginVars, taintAssign[2], (id) => this._lookupTaint(stack, id) !== null) || isHelperWrappedExpr(taintAssign[2])) ? null : i);
      } else if (plainDecl) { top().map.set(plainDecl[1], null); }
      // Destructured: `const { url } = req.body;` → treat `url` as tainted
      const destruct = code.match(
        /\b(?:const|let|var)\s*\{\s*([^}]+)\}\s*=\s*[^;]*?\b(?:req|request|ctx|event)\.(?:body|query|params|headers)\b/,
      );
      if (destruct) {
        for (const name of destruct[1].split(',')) {
          const trimmed = name.trim().replace(/^\.{3}/, '');
          const colonIdx = trimmed.indexOf(':');
          const clean = (colonIdx >= 0 ? trimmed.slice(colonIdx + 1) : trimmed).split('=')[0].trim();
          if (clean && /^[A-Za-z_$][\w$]*$/.test(clean)) top().map.set(clean, i);
        }
      }

      // --- HTTP client call site ---
      let httpMatch = null;
      for (const re of HTTP_CLIENT_RES) {
        const m = code.match(re);
        if (m) { httpMatch = m; break; }
      }
      if (!httpMatch) continue;
      const sinkScope = { events: allEvents, sinkCol: httpMatch.index, rawLines: lines };

      // Pull the first argument: text from after '(' to matching ')' or
      // first ',' at depth 0, on this line + up to 3 continuation lines.
      // Brackets and commas are counted on the masked text; `argText` is
      // the raw argument (its URL literal intact), `argCode` the masked one.
      const argStart = httpMatch.index + httpMatch[0].length;
      const { argText, argCode } = this._extractFirstArg(masked, lines, i, argStart);
      if (!argText) continue;

      // Metadata endpoint hardcoded.
      if (METADATA_ENDPOINT_RE.test(argText)) {
        issues += this._flag(result, `ssrf:metadata-endpoint:${rel}:${i + 1}`, {
          severity: isTestFile ? 'info' : 'error',
          file: rel,
          line: i + 1,
          kind: 'metadata-endpoint',
          message: `${rel}:${i + 1} HTTP call to cloud-metadata endpoint — SSRF exploit pattern (AWS 169.254.169.254 / GCP metadata.google.internal / Azure metadata.azure.com / Alibaba 100.100.100.200)`,
          suggestion: 'Remove the metadata-service call, or if it is legitimate (pulling IAM creds inside the node), route it through an IMDSv2 client that requires a session token and is NOT reachable from user-supplied URLs.',
        });
        continue;
      }

      // Direct inline taint: `fetch(req.body.url)` / `fetch(req.query.x)`
      if (INLINE_TAINT_RE.test(argCode) && !hasFixedOriginPrefix(argText, fixedOriginVars, argCode, (id) => this._lookupTaint(stack, id) !== null) && !isHelperWrappedExpr(argCode)) {
        // Suppress if a validation call is in scope (same line or
        // preceding 5 lines referencing the argument).
        const inline = argCode.match(INLINE_TAINT_RE);
        if (this._validatedBetween(masked, Math.max(scopeStart(), i - 5), i, [inline[0]], sinkScope)) continue;
        flaggedLines.add(i + 1);
        issues += this._flag(result, `ssrf:tainted-url:${rel}:${i + 1}`, {
          severity: isTestFile ? 'info' : 'error',
          file: rel,
          line: i + 1,
          kind: 'tainted-url',
          message: `${rel}:${i + 1} HTTP call handed a URL directly from user input (\`req.body\`/\`req.query\`/\`req.params\`/\`req.headers\`) with no visible validation — classic SSRF (OWASP A10)`,
          suggestion: 'Parse the URL with `new URL(input)`, then enforce an allowlist of hostnames and protocols (only `https:` to approved hosts). Reject private/link-local ranges (10/8, 172.16/12, 192.168/16, 127/8, 169.254/16, ::1, fd00::/8). Or use `ssrf-req-filter` / `request-filtering-agent` for agent-level protection.',
        });
        continue;
      }

      // Tainted variable reference: the argument's first identifier (including
      // `new URL(taintedVar)` / `String(taintedVar)`) is in the taint map AND
      // no validator ran in between.
      const firstIdent = argCode.match(/^[\s(]*(?:new\s+URL|(?:url|URL)\s*\.\s*(?:format|parse|resolve)|String|encodeURI|decodeURI|decodeURIComponent)\s*\(\s*([A-Za-z_$][\w$]*)\b/)
        || argCode.match(/^[\s(]*([A-Za-z_$][\w$]*)\b/);
      const taintLine = firstIdent ? this._lookupTaint(stack, firstIdent[1]) : null;
      if (taintLine != null) {
        if (this._validatedBetween(masked, taintLine, i, [firstIdent[1]], sinkScope)) {
          this._forgetTaint(stack, firstIdent[1]);
          continue;
        }
        flaggedLines.add(i + 1);
        issues += this._flag(result, `ssrf:tainted-url:${rel}:${i + 1}`, {
          severity: isTestFile ? 'info' : 'error',
          file: rel,
          line: i + 1,
          variable: firstIdent[1],
          kind: 'tainted-url',
          message: `${rel}:${i + 1} HTTP call uses \`${firstIdent[1]}\` which was assigned from user input on line ${taintLine + 1} — SSRF (OWASP A10)`,
          suggestion: `Before the HTTP call, validate \`${firstIdent[1]}\`: parse as URL, enforce hostname allowlist, reject private ranges. Or pipe the request through an SSRF filter agent.`,
        });
        continue;
      }

      // Suspicious-named variable with no validation.
      const susVar = argCode.match(SUSPICIOUS_VAR_RE);
      if (susVar && !isTestFile) {
        // Look back 10 lines for a validator call on this var or
        // nearby.
        if (this._validatedBetween(masked, Math.max(scopeStart(), i - 10), i, [susVar[0]], sinkScope)) continue;
        flaggedLines.add(i + 1);
        issues += this._flag(result, `ssrf:unvalidated-url-var:${rel}:${i + 1}`, {
          severity: 'warning',
          file: rel,
          line: i + 1,
          variable: susVar[0],
          kind: 'unvalidated-url-var',
          message: `${rel}:${i + 1} HTTP call uses variable \`${susVar[0]}\` whose name suggests user-controlled URL, with no visible validation — possible SSRF`,
          suggestion: `Validate \`${susVar[0]}\` against a hostname allowlist before the HTTP call, or route through an SSRF-filtering agent.`,
        });
      }
    }

    // AST pass: catches renamed/nested destructuring, options-object sinks
    // (`axios({ url })`), template-host URLs, object-property taint, and
    // inter-procedural helper flows without duplicating line findings.
    const astRes = analyzeSsrfAst(content, file, { parseIndex });
    for (const c of astSsrfChecks(astRes, { rel, isTestFile, flaggedLines })) {
      result.addCheck(c.name, c.passed, c.details);
      if (!c.passed) issues += 1;
    }

    return issues;
  }

  // Taint lives per FUNCTION scope on a brace stack: leaving a function drops
  // its taint, leaving a nested callback or block keeps the handler's.
  _applyEvents(stack, events, line) {
    for (const ev of events) {
      if (ev.open) {
        const map = ev.fn ? new Map() : null;
        if (map) for (const name of ev.params || []) map.set(name, null); // a parameter shadows outer taint
        stack.push({ fn: ev.fn, map, startLine: line });
      }
      else if (stack.length > 1) stack.pop();
    }
  }

  _fnScopes(stack) { return stack.filter((s) => s.fn); }

  _lookupTaint(stack, name) {
    const scopes = this._fnScopes(stack);
    for (let k = scopes.length - 1; k >= 0; k -= 1) {
      if (scopes[k].map.has(name)) return scopes[k].map.get(name);
    }
    return null;
  }

  _forgetTaint(stack, name) {
    for (const s of this._fnScopes(stack)) if (s.map.get(name) != null) s.map.set(name, null);
  }

  // Validation evidence on THIS variable, over lines[from..to] (the last line
  // is the sink). Evidence is a validating CALL (classifyCallee; used as a
  // statement or assignment when assert-style) or a TEST whose allowed path is
  // the one that reaches the sink: a membership test or equality with an
  // allowed value of the variable (or a value derived from it: `new URL(v)`,
  // `.hostname`/`.host`/`.origin`), in an `if` that exits when the value is NOT
  // allowed, or whose block holds the sink when it IS. A denylist
  // (`host === "localhost"` then return), a scheme-only check and a test whose
  // block neither exits nor holds the sink are not validation.
  _validatedBetween(masked, from, to, seeds, sc) {
    const lines = masked.slice(from, to + 1);
    const W = lines.join('\n');
    const rawW = sc.rawLines ? sc.rawLines.slice(from, to + 1).join('\n') : W;
    const sinkLine = lines[lines.length - 1] || '';
    const rawSinkLine = sc.rawLines ? (sc.rawLines[to] || '') : sinkLine;
    const sinkOff = W.length - sinkLine.length + sc.sinkCol; // the sink's own offset, not its line's
    const { names, schemes, built } = this._derivedNames(W, seeds);
    const ctx = { names, schemes, built, aliases: new Set(), seeds: new Set(seeds), from, to, sc, W, rawW, sinkOff };
    ctx.mention = new RegExp(`(?<![\\w$.])(?:${[...names].sort((a, b) => b.length - a.length).map(escapeRe).join('|')})(?![\\w$])`);
    return this._validatingCall(W, ctx) || this._exitingTest(W, ctx, sinkOff) || this._sinkLineGate(sinkLine, ctx, rawSinkLine);
  }

  _derivedNames(W, seeds) {
    const names = new Set(seeds);
    const schemes = new Set();
    const built = new Set(); // allow-lists assembled from the tainted value itself
    const mention = () => new RegExp(`(?<![\\w$.])(?:${[...names].map(escapeRe).join('|')})(?![\\w$])`);
    for (const m of W.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*([^;]*)/g)) {
      const rhs = splitLines(m[2]).slice(0, 3).join(' ');
      if (!mention().test(rhs)) continue;
      if (!PARSE_RE.test(rhs)) { built.add(m[1]); continue; }
      names.add(m[1]);
      if (SCHEME_RE.test(rhs)) schemes.add(m[1]); // a scheme is not a destination
    }
    return { names, schemes, built };
  }

  // Function scopes enclosing offset `off` of the window text, innermost last
  // (ids are the open-brace order from the window start, so two walks agree).
  _fnPathAt(ctx, line, col) {
    const stack = [];
    let id = 0;
    for (let ln = ctx.from; ln <= line; ln += 1) {
      for (const ev of ctx.sc.events[ln] || []) {
        if (ln === line && ev.col >= col) return stack.filter((e) => e.fn).map((e) => e.id);
        if (ev.open) { id += 1; stack.push({ fn: ev.fn, id }); } else stack.pop();
      }
    }
    return stack.filter((e) => e.fn).map((e) => e.id);
  }

  _posOf(ctx, off) {
    const before = ctx.W.slice(0, off);
    const nl = before.lastIndexOf('\n');
    return { line: ctx.from + (before.match(/\n/g) || []).length, col: off - (nl + 1) };
  }

  // THE definition of "this block exits": the text [from, to) of the window holds
  // a token matching `re` at the block's OWN function scope, not inside a function
  // nested in it (a `return` in a callback leaves the callback, not the block).
  // Used for the polarity/boolean exit block and for the catch body.
  _exitsIn(ctx, from, to, re) {
    const innermost = (off) => {
      const at = this._posOf(ctx, off);
      const path = this._fnPathAt(ctx, at.line, at.col);
      return path.length ? path[path.length - 1] : -1;
    };
    const own = innermost(from);
    for (const m of ctx.W.slice(from, to).matchAll(new RegExp(re.source, 'g'))) {
      if (innermost(from + m.index) === own) return true;
    }
    return false;
  }

  // An exit or a throw stops the sink only if it leaves a function scope that
  // contains the sink: the if's innermost function must be the sink's own or one
  // enclosing it, never a callback that merely runs beside it.
  _stopsSink(ctx, off) {
    const at = this._posOf(ctx, off);
    const mine = this._fnPathAt(ctx, at.line, at.col);
    if (!mine.length) return true;
    const sink = this._fnPathAt(ctx, ctx.to, ctx.sc.sinkCol);
    return sink.includes(mine[mine.length - 1]);
  }

  // A throw at `off` is swallowed if it sits in a `try {}` block with a `catch`
  // whose body can fall through (no return / throw) and the sink is outside that
  // block. try/finally without a catch, a catch that exits and a sink inside
  // the same try all keep the throw effective.
  _throwCaught(ctx, off, sinkOff) {
    const { W } = ctx;
    for (const m of W.matchAll(/\btry\s*\{/g)) {
      const open = m.index + m[0].length - 1;
      const end = matchClose(W, open, 200);
      if (end < 0 || off < open || off > end || (sinkOff > open && sinkOff <= end)) continue;
      const c = /^\s*catch\b\s*(?:\([^)]*\))?\s*\{/.exec(W.slice(end + 1));
      if (!c) continue;
      const bodyOpen = end + c[0].length;
      const bodyEnd = matchClose(W, bodyOpen, 200);
      if (!this._exitsIn(ctx, bodyOpen + 1, bodyEnd < 0 ? W.length : bodyEnd, EXIT_RE)) return true;
    }
    return false;
  }

  // Assert-style validators as a statement / awaited statement / assignment
  // (they throw on failure); any validator assigned to a name records an alias
  // so a later `if (!ok) return` is judged as the test it is.
  _validatingCall(W, ctx) {
    for (const m of W.matchAll(/([A-Za-z_$][\w$]*(?:\s*\.\s*[A-Za-z_$][\w$]*)*)\s*\(/g)) {
      const kind = classifyCallee(m[1]);
      if (!kind) continue;
      const open = m.index + m[0].length - 1;
      const close = matchClose(W, open, MAX_SPAN_LINES);
      if (!ctx.mention.test(W.slice(open + 1, close < 0 ? W.length : close))) continue;
      const cut = Math.max(W.lastIndexOf(';', m.index), W.lastIndexOf('{', m.index), W.lastIndexOf('}', m.index), W.lastIndexOf('\n', m.index));
      const prefix = W.slice(cut + 1, m.index).trim();
      const assigned = prefix.match(/(?:(?:const|let|var)\s+)?([A-Za-z_$][\w$.]*)\s*(?<![=!<>])=(?!=)\s*(?:await)?$/);
      if (assigned) ctx.aliases.add(assigned[1]);
      const stmt = /^(?:await|void)?$/.test(prefix);
      if (((kind !== 'bool' && (assigned || stmt)) || (kind === 'guard' && stmt)) && this._stopsSink(ctx, m.index) && !this._throwCaught(ctx, m.index, ctx.sinkOff)) return true;
    }
    return false;
  }

  // Tests in a text: [{allowed}] where `allowed` is whether the test being TRUE
  // means the value is in the allowed set / equals an allowed literal / passed.
  _testAtoms(text, ctx, rawText = text) {
    const atoms = [];
    const sepRe = /&&|\|\|/g;
    const spans = [];
    let start = 0;
    let sm;
    while ((sm = sepRe.exec(text)) !== null) {
      spans.push([start, sm.index]);
      start = sm.index + sm[0].length;
    }
    spans.push([start, text.length]);
    for (const [s0, s1] of spans) {
      const piece = text.slice(s0, s1);
      const rawPiece = rawText.slice(s0, s1);
      const neg = (piece.match(/^[\s(]*(!)/) ? 1 : 0);
      const leadMatch = piece.match(/^[\s(!]+/);
      const leadLen = leadMatch ? leadMatch[0].length : 0;
      const trailMatch = piece.match(/[\s)]+$/);
      const trailLen = trailMatch ? trailMatch[0].length : 0;
      const core = piece.slice(leadLen, piece.length - trailLen);
      const rawCore = rawPiece.slice(leadLen, rawPiece.length - trailLen);
      if (!core) continue;
      if (ctx.aliases.has(core)) { atoms.push({ allowed: !neg }); continue; }
      if (isHostPinRegexTest(rawCore, core, ctx.mention)) { atoms.push({ allowed: !neg }); continue; }
      const arrAllowed = matchInlineArrayAllowlist(core, matchClose, MAX_SPAN_LINES, ctx.mention, rawCore, ctx.schemes);
      if (arrAllowed !== null) { if (arrAllowed) atoms.push({ allowed: !neg }); continue; }
      const call = core.match(/^(?:await\s+)?([A-Za-z_$][\w$]*(?:\s*\.\s*[A-Za-z_$][\w$]*)*)\s*\(/);
      if (call) {
        const open = core.indexOf('(', call.index + call[1].length);
        const close = matchClose(core, open, MAX_SPAN_LINES);
        const args = core.slice(open + 1, close < 0 ? core.length : close);
        const rawArgs = rawCore.slice(open + 1, close < 0 ? rawCore.length : close);
        const chain = call[1].replace(/\s+/g, '');
        const lastPart = chain.split('.').pop();
        if (/^(?:has|includes|some)$/.test(lastPart) && ctx.mention.test(args)) { if (!ctx.built.has(chain.split('.')[0])) atoms.push({ allowed: !neg }); }
        else if (lastPart === 'endsWith' && chain.includes('.') && ctx.mention.test(chain.slice(0, chain.lastIndexOf('.'))) && !SCHEME_RE.test(chain)) {
          // A hostname suffix check without a leading dot (`hostname.endsWith('example.com')`)
          // is bypassed by `evil-example.com`; only dot-anchored suffixes (`.example.com`) guard SSRF.
          const lit = rawArgs.trim().match(/^['"`]([^'"`]*)['"`]$/);
          if (!lit || lit[1].startsWith('.')) atoms.push({ allowed: !neg });
        }
        else if (classifyCallee(chain) && ctx.mention.test(args)) atoms.push({ allowed: !neg });
        continue;
      }
      const cmp = core.match(/^(.*?)(===|!==|==|!=)(.*)$/);
      if (!cmp) continue;
      const [, left, op, right] = cmp;
      const side = ctx.mention.test(left) ? left : ctx.mention.test(right) ? right : null;
      const other = side === left ? right : left;
      if (!side || TRIVIAL_SIDE_RE.test(other) || SCHEME_RE.test(side) || /^\s*typeof\b|\.length\b/.test(side) || [...ctx.schemes].some((n) => new RegExp(`(?<![\\w$.])${escapeRe(n)}(?![\\w$])`).test(side))) continue;
      atoms.push({ allowed: op[0] === '=' ? !neg : !!neg });
    }
    return atoms;
  }

  _exitingTest(W, ctx, sinkOff) {
    for (const m of W.matchAll(/\bif\s*\(/g)) {
      const open = m.index + m[0].length - 1;
      const close = matchClose(W, open, MAX_SPAN_LINES);
      if (close < 0) continue;
      const cond = W.slice(open + 1, close);
      const rawCond = ctx.rawW ? ctx.rawW.slice(open + 1, close) : cond;
      if (!ctx.mention.test(cond) && ![...ctx.aliases].some((a) => cond.includes(a))) continue;
      let q = close + 1;
      while (q < W.length && /\s/.test(W[q])) q += 1;
      let end;
      if (W[q] === '{') { end = matchClose(W, q, 60); if (end < 0) end = W.length; }
      else { end = W.indexOf(';', q); if (end < 0) end = W.length; }
      const atoms = this._testAtoms(cond, ctx, rawCond);
      // Exit when the test says "not allowed": reached only when allowed.
      const exits = this._exitsIn(ctx, q, end + 1, EXIT_RE);
      const throwOnly = exits && !this._exitsIn(ctx, q, end + 1, LEAVE_RE);
      if (exits && !cond.includes('&&') && atoms.some((a) => !a.allowed) && this._stopsSink(ctx, m.index) && !(throwOnly && this._throwCaught(ctx, m.index, sinkOff))) return true;
      // Sink in the ELSE of a not-allowed test: reached only when allowed.
      if (this._sinkInElse(W, end, sinkOff) && !cond.includes('&&') && atoms.some((a) => !a.allowed)) return true;
      // Sink inside the block: reached only when the test says "allowed" (or all `||` disjuncts do).
      if (end >= sinkOff && ((!cond.includes('||') && atoms.some((a) => a.allowed)) || allOrDisjunctsAllowed(cond, atoms))) return true;
    }
    return false;
  }

  // Does `else <block|statement>` follow the if-body ending at `end`, with the sink inside it?
  _sinkInElse(W, end, sinkOff) {
    const m = /^\s*else\b(?!\s+if\b)\s*/.exec(W.slice(end + 1));
    if (!m) return false;
    const q = end + 1 + m[0].length;
    let stop;
    if (W[q] === '{') { stop = matchClose(W, q, 60); if (stop < 0) stop = W.length; }
    else { stop = W.indexOf(';', q); if (stop < 0) stop = W.length; }
    return q <= sinkOff && sinkOff <= stop + 1;
  }

  // `allowed(url) && fetch(url)` / `allowed(url) ? fetch(url) : null` on the sink line.
  _sinkLineGate(sinkLine, ctx, rawSinkLine = sinkLine) {
    let guardText = null;
    let rawGuard = null;
    const q = sinkLine.indexOf('?');
    if (q >= 0) {
      guardText = sinkLine.slice(0, q);
      rawGuard = rawSinkLine.slice(0, q);
    } else if (sinkLine.includes('&&')) {
      const idx = sinkLine.lastIndexOf('&&');
      guardText = sinkLine.slice(0, idx);
      rawGuard = rawSinkLine.slice(0, idx);
    }
    return guardText != null && this._testAtoms(guardText, ctx, rawGuard).some((a) => a.allowed);
  }

  _extractFirstArg(masked, lines, startLine, startCol) {
    // Walk forward from startCol collecting characters until the
    // matching top-level `)` or a top-level `,`. Accumulate up to 4
    // lines total (usually plenty — objects and multi-line calls).
    // Depth is counted on the masked text — a `,` or `)` inside a string
    // is not a boundary — while both the raw and the masked argument are
    // collected at the same offsets.
    let depth = 1; // we start right after the opening `(`
    let argText = '';
    let argCode = '';
    const maxLines = 4;
    const done = () => ({ argText: argText.trim(), argCode: argCode.trim() });
    for (let li = 0; li < maxLines; li += 1) {
      const ln = lines[startLine + li];
      const mk = masked[startLine + li] || '';
      if (ln == null) break;
      const from = li === 0 ? startCol : 0;
      for (let j = from; j < ln.length; j += 1) {
        const ch = mk[j];
        if (ch === '(' || ch === '[' || ch === '{') depth += 1;
        else if (ch === ')' || ch === ']' || ch === '}') {
          depth -= 1;
          if (depth === 0) return done();
        } else if (ch === ',' && depth === 1) {
          return done();
        }
        argText += ln[j];
        argCode += ch;
      }
      argText += ' ';
      argCode += ' ';
    }
    return done();
  }

  _flag(result, name, details) {
    result.addCheck(name, false, details);
    return 1;
  }
}

module.exports = SSRFModule;
