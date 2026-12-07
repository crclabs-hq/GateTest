/**
 * Cross-File Taint Analysis Module.
 *
 * The real injection bugs don't stay in one file. A route handler
 * extracts `req.body.userId`, passes it to a helper that formats it,
 * which passes it to a database utility — and THAT file executes the
 * unparameterised query. The inline-SSRF and inline-injection tools
 * (ssrf.js, etc.) catch the single-file case. This module catches the
 * multi-hop case that every other static tool misses.
 *
 * Approach (inter-procedural data-flow, line-heuristic, no AST):
 *
 *   Phase 1 — Build import graph.
 *     Same technique as importCycle.js: walk every JS/TS file, parse
 *     top-level imports/requires, resolve to absolute paths, build a
 *     directed "imports" map (importer → importee).
 *
 *   Phase 2 — Per-file taint extraction.
 *     For each file, find:
 *       a) Taint SOURCES: assignments from request fields
 *          (req.body.*, req.query.*, req.params.*, req.headers.*,
 *          ctx.request.body/query, event.body, e.body, evt.body)
 *       b) Taint EXPORTS: functions/variables that are exported with
 *          a tainted value as argument or return value
 *       c) Taint SINKS: dangerous API calls where a tainted value
 *          is directly present as an argument
 *
 *   Phase 3 — Cross-file propagation.
 *     Build a call-graph approximation: for each file that imports
 *     from a source file that exports tainted data, check whether
 *     the imported identifier is used at a sink in the importing
 *     file. Report cross-boundary findings separately from same-file
 *     findings (which ssrf.js already covers).
 *
 * Taint sources (strings that look like request field reads):
 *   req.body, req.query, req.params, req.headers,
 *   request.body, request.query, request.params, request.headers,
 *   ctx.request.body, ctx.request.query, ctx.request.params,
 *   event.body, e.body, evt.body, c.req.body (Hono)
 *
 * Taint sinks:
 *   SQL execution:    .query(, .raw(, .execute(, db.run(, db.all(
 *   Code execution:   eval(, new Function(, vm.runInNewContext(
 *   Shell execution:  exec(, execSync(, spawn(, spawnSync(
 *   File access:      readFile(, readFileSync(, createReadStream(,
 *                     writeFile(, writeFileSync(, unlink(, rm(
 *   DOM injection:    dangerouslySetInnerHTML, innerHTML =,
 *                     document.write(, insertAdjacentHTML(, setHTMLUnsafe(,
 *                     parseHTMLUnsafe(, createContextualFragment(, srcdoc,
 *                     parseFromString(.., "text/html"), jQuery .html(/.append(
 *   Path traversal:   path.join(, path.resolve( with tainted args
 *   Redirect:         res.redirect(, ctx.redirect(
 *
 * Rules:
 *
 *   error: tainted value from file A used at a dangerous sink in
 *          file B, with no sanitisation visible between import and
 *          use. (cross-file-taint:sink:<sink>:<rel>:<line>)
 *
 *          This also covers the reverse (and far more common) shape:
 *          file A CALLS an imported function from file B with a
 *          tainted argument, and file B's function uses that
 *          parameter at a sink internally (a layered "handler calls
 *          db helper with req.params.x" architecture). See
 *          `paramTaintFunctions` / `_analyseFunctionParamTaint` and
 *          the call-site correlation phase below.
 *
 *   warning: tainted value passed through 3+ hops (deep propagation —
 *            harder to audit manually). (cross-file-taint:deep:<rel>:<line>)
 *
 *   info: summary of files scanned, taint sources found, cross-
 *         boundary propagation chains detected.
 *         (cross-file-taint:summary)
 *
 * Suppressions:
 *   - `// taint-ok` on the sink line suppresses that finding.
 *   - `// taint-ok` on the import line suppresses that import edge.
 *   - Test paths downgrade error → warning.
 *
 * Scope & engineering architecture:
 *   - Combines AST-based intra/inter-procedural CFG dataflow analysis
 *     (`src/core/cfg-taint.js`, using acorn for JS and TypeScript compiler API
 *     for TS/TSX/JSX) with cross-file import/export and call-site propagation.
 *   - Tracks multi-line assignments, nested/renamed destructuring, helper return
 *     summaries, and control-flow early-exit sanitizer guards without requiring
 *     an external build step or cloud upload.
 *   - Limits: dynamic computed imports, reflection, and cross-file transitive
 *     chains past direct module boundaries are not modeled.
 */

'use strict';

const BaseModule = require('./base-module');
const { findDelimiterInjection } = require('../core/delimiter-injection');
const { analyzeJsTaint, hasCfgWebSinkCandidate } = require('../core/cfg-taint');
const { marker } = require('../core/inline-markers');
const fs = require('fs');
const path = require('path');
const { repoRelative } = require('../core/repo-path');
const { taintReachesSqlText, blankSanitised, blankSanitiserCalls, sanitisedKind, sqlStateBefore, slotAllows } = require('../core/sql-sanitizers');
const { PATH_SINKS, blankDigests, digestApi, digestOnlyFunctions } = require('../core/digest-sanitisers');
const { analyseEscapers, functionKinds, blankCalls, sinkContext, kindFits } = require('../core/escape-sanitisers');
const { bindingScopes, lineOffsets } = require('../core/binding-scopes');
const { resolveRelativeFile, selectIncrementalTaintFiles, readFileTextSafe } = require('../core/cross-file-taint-scope');
// Only a `const` can be path-safe: any other binding can be written again.
const CONST_DECL_RE = /^\s*(?:export\s+)?const\s+[\w$]+\s*=/;

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const { WALK_EXCLUDE_SET: EXCLUDE_DIRS } = require('../core/walk-excludes');

const JS_EXTS = new Set(['.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx', '.mts', '.cts']);


// Import/require regexes (top-level only)
const IMPORT_FROM_RE = /^\s*import\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]/;
const IMPORT_TYPE_ONLY_RE = /^\s*import\s+type\b/;
const EXPORT_FROM_RE = /^\s*export\s+(?:type\s+)?(?:\*|\{[^}]*\})\s+from\s+['"]([^'"]+)['"]/;
const REQUIRE_INDENT_RE = /^(?:const|let|var)\s+.*=\s*require\s*\(\s*['"]([^'"]+)['"]\s*\)/;

// Named import bindings: import { foo, bar as baz } from './x'
const NAMED_IMPORT_BINDINGS_RE = /import\s+(?:type\s+)?\{([^}]+)\}/;
// Default import: import foo from './x'
const DEFAULT_IMPORT_RE = /import\s+(?:type\s+)?(\w+)\s+from\s+/;
// Namespace import: import * as foo from './x'
const NAMESPACE_IMPORT_RE = /import\s+\*\s+as\s+(\w+)\s+from\s+/;
// require destructure: const { foo, bar } = require('./x')
const REQUIRE_DESTRUCT_RE = /(?:const|let|var)\s+\{([^}]+)\}\s*=\s*require\s*\(/;
// require default: const foo = require('./x')
const REQUIRE_DEFAULT_RE = /(?:const|let|var)\s+(\w+)\s*=\s*require\s*\(/;

// Taint source patterns — request body/query/params reads
const TAINT_SOURCE_RES = [
  /\breq(?:uest)?\.body\b/,
  /\breq(?:uest)?\.query\b/,
  /\breq(?:uest)?\.params\b/,
  /\breq(?:uest)?\.headers\b/,
  /\bctx\.request\.(?:body|query|params)\b/,
  /\bevent\.body\b/,
  /\bevt\.body\b/,
  /\be\.body\b/,
  /\bc\.req\.(?:body|query|param)\b/,   // Hono
  /\bcontext\.request\.body\b/,
];

// Route parameters, and every other request source (for paramOnly).
const ROUTE_PARAM_SOURCE_RE = /\breq(?:uest)?\.params\b|\bctx\.request\.params\b|\bc\.req\.param\b/;
const NON_PARAM_SOURCE_RE = /\breq(?:uest)?\.(?:body|query|headers)\b|\bctx\.request\.(?:body|query)\b|\bc\.req\.(?:body|query)\b|\b(?:event|evt|e)\.body\b|\bcontext\.request\.body\b/;
const SAFE_REDIRECT_CALL_RE = /\bsafe(?:Redirect|ReturnTo|Next|Url|Path)\w*\s*\(/;

// Variable assignment from taint source: const x = req.body.x
const TAINT_ASSIGN_RE = /(?:const|let|var)\s+(\w+)\s*=\s*(.*)/;
// Destructure from taint: const { x, y } = req.body
const TAINT_DESTRUCT_RE = /(?:const|let|var)\s+\{([^}]+)\}\s*=\s*(.*)/;

const CONST_TABLE_LOOKUP_RE = /^\s*(?:await\s+)?[A-Z][A-Z0-9_]{2,}\s*(?:\.\s*(?:find|get)\s*\(|\[)/;

// Dangerous sink patterns
const SINKS = [
  // `.all(` alone made `Promise.all(...)` a SQL sink, and `.query(` made
  // every HTTP query-string read one (`c.req.query()`, `req.query()`).
  // Measured on honojs/hono: 4 of 4 sql-query findings were `c.req.query()`.
  // The receiver decides — `not` lists the shapes that are never SQL.
  {
    name: 'sql-query',
    // `execute` / `run` / `all` are everyday method names (`tool.execute`,
    // `this.idempotency.run`, Tallrig 2026-10-03), so they count only on a
    // database-shaped receiver; `query` / `raw` keep the `not` list below.
    re: /\.\s*(?:query|raw)\s*\(|(?<![\w$])[\w$]*(?:db|Db|DB|[Dd]atabase|[Cc]lient|[Pp]ool|[Cc]onn|[Cc]onnection|knex|[Ss]ql|SQL|prisma|tx|trx|[Ss]tmt|[Ss]tatement|sqlite|[Cc]ursor)\s*\.\s*(?:execute|run|all)\s*\(/,
    not: /\bPromise\s*\.\s*(?:all|allSettled|race|any)\s*\(|(?:^|[^.\w])(?:req|request|ctx|c)\s*\.\s*(?:req\s*\.\s*)?query\s*\(|\.\s*req\s*\.\s*query\s*\(/,
  },
  { name: 'eval',              re: /\beval\s*\(/ },
  { name: 'new-function',      re: /\bnew\s+Function\s*\(/ },
  { name: 'vm-run',            re: /\bvm\.runIn(?:New)?Context\s*\(/ },
  // `\bexec\s*\(` matched `RegExp.prototype.exec` — the commonest `.exec(`
  // in JavaScript by a wide margin. On honojs/hono both `exec` findings were
  // `CREDENTIALS_REGEXP.exec(...)` in basic-auth.ts, reported as a blocking
  // command-execution sink in a security file. A bare `exec(` still counts,
  // as does one qualified by a child_process alias; a method call on some
  // other object does not.
  {
    name: 'exec',
    re: /(?:^|[^.\w])(?:exec|execSync)\s*\(|\b(?:child_process|childProcess|cp)\s*\.\s*(?:exec|execSync)\s*\(/,
  },
  { name: 'spawn',             re: /\b(?:spawn|spawnSync)\s*\(/ },
  { name: 'file-read',         re: /\b(?:readFile|readFileSync|createReadStream)\s*\(/ },
  { name: 'file-write',        re: /\b(?:writeFile|writeFileSync|appendFile|unlink|rm|rmdir)\s*\(/ },
  // Not a member named `path` — `issue.path.join(".")` is Array.join on a
  // zod issue path (Tallrig agents/door/app.ts).
  { name: 'path-join',         re: /(?<![\w$.])path\.(?:join|resolve)\s*\(/ },
  { name: 'dom-inject',        re: /dangerouslySetInnerHTML|\.innerHTML\s*=|document\.write\s*\(|insertAdjacentHTML\s*\(/ },
  { name: 'redirect',          re: /\bres\.redirect\s*\(|\bctx\.redirect\s*\(|\bc\.redirect\s*\(/ },
  { name: 'child-process',     re: /\bexecFile(?:Sync)?\s*\(|\bfork\s*\(/ },
];

// More HTML-injection sinks for dom-inject (the five above are in its `re`).
// The sink-line scan runs on the MASKED line (string and comment bodies
// blanked, offsets kept). A sink named by a string (`setAttribute("srcdoc", x)`,
// the mime type of `parseFromString`, `el["innerHTML"]`) is judged on the RAW
// text of that call's own argument region (or the bracket span) only, so a
// comment or a later string on the line cannot vouch for it.
// jQuery (`.html .append .prepend .before .after .replaceWith`) shares its
// method names with FormData, Headers, DOM nodes and date libraries, so it
// fires only when the RECEIVER is directly `$(...)` / `jQuery(...)` (possibly
// chained) or a variable assigned from one in the same file, in a file that is
// not cheerio, and the argument is call-free (a bare name, a string or a
// template holding it): `$(..).text(v)`, `createTextNode(v)`, `escapeHtml(v)`
// wrap it and stay quiet. Ambiguity stays quiet. Not covered: a receiver on an
// earlier line, a mime type or attribute name held in a variable, a computed
// member built any other way than the two literal shapes, React's `srcDoc`.
const DOM_EXTRA_SINKS = [
  { re: /\.setHTMLUnsafe\s*\(/ },
  { re: /\bparseHTMLUnsafe\s*\(/ },
  { re: /\.createContextualFragment\s*\(/ },
  { re: /\bdocument\s*\.\s*writeln\s*\(/ },
  { re: /\.srcdoc\s*=(?!=)/ },
  { re: /\.parseFromString\s*\(/g, call: true, args: /^[^]*,\s*(["'`])text\/html\1\s*\)?$/i },
  { re: /\.setAttribute\s*\(/g, call: true, args: /^\s*(["'`])srcdoc\1\s*,/i },
  {
    re: /\[\s*["'`][^"'`]*["'`]\s*(?:\+\s*["'`][^"'`]*["'`]\s*)?\]\s*=(?!=)/g,
    span: true,
    args: /^\[\s*(?:(["'`])(?:inner|outer)HTML\1|(["'`])(?:inner|outer)\2\s*\+\s*(["'`])HTML\3)\s*\]/i,
  },
];
const JQUERY_METHOD_RE = /\.(?:html|append|prepend|before|after|replaceWith)\s*\(/g;
const JQUERY_CALL_RE = /(?<![\w$.])(?:\$|jQuery)\s*\(/;
const JQUERY_IMPORT_RE = /(?:\bfrom\s*|\brequire\s*\(\s*|\bimport\s*)(["'])jquery(?:\/[\w./-]*)?\1/;
const CHEERIO_RE = /(?:\bfrom\s*|\brequire\s*\(\s*|\bimport\s*)(["'])cheerio(?:\/[\w./-]*)?\1|=\s*cheerio\s*\.\s*load\b/;
// A chain stays a jQuery object only through these. attr, prop and css return
// jQuery only as a setter (two arguments; css also one object literal); get,
// data, val, text, html, a getter, an index end it.
const JQUERY_CHAIN_METHODS = new Set(['find', 'children', 'parent', 'parents', 'closest', 'siblings', 'next', 'prev', 'filter', 'not', 'eq', 'first', 'last', 'add', 'addClass', 'removeClass', 'toggleClass', 'css', 'attr', 'prop', 'show', 'hide', 'empty', 'on', 'off', 'each', 'map', 'clone', 'appendTo', 'prependTo']);
const CHAIN_HEAD_RE = /\s*(?:\$|jQuery)\s*\(/y;
const CHAIN_LINK_RE = /\s*\.\s*([\w$]+)\s*\(/y;
const STATEMENT_END_RE = /\s*(?:[;,]|$)/y;
const ASSIGN_RE = /(?<![\w$.])(?:(?:const|let|var)\s+)?([\w$]+)\s*=(?![=>])\s*/g;
// Paren matching on one long line is bounded: a call whose parens do not
// balance within this many characters is not judged (it stays quiet), so the
// scan for every sink on a line is linear in the line (doctrine 14).
const PAREN_SCAN_LIMIT = 4096;

function matchingClose(line, open) {
  let depth = 0;
  const stop = Math.min(line.length, open + PAREN_SCAN_LIMIT);
  for (let k = open; k < stop; k += 1) {
    if (line[k] === '(') depth += 1;
    else if (line[k] === ')') { depth -= 1; if (depth === 0) return k; }
  }
  return -1;
}

function matchingOpen(line, close) {
  let depth = 0;
  const stop = Math.max(0, close - PAREN_SCAN_LIMIT);
  for (let k = close; k >= stop; k -= 1) {
    if (line[k] === ')') depth += 1;
    else if (line[k] === '(') { depth -= 1; if (depth === 0) return k; }
  }
  return -1;
}

function topLevelArgCount(argsText) {
  if (argsText.trim() === '') return 0;
  let depth = 0;
  let count = 1;
  for (const ch of argsText) {
    if (ch === '(' || ch === '[' || ch === '{') depth += 1;
    else if (ch === ')' || ch === ']' || ch === '}') depth -= 1;
    else if (ch === ',' && depth === 0) count += 1;
  }
  return count;
}

// attr / prop / css return jQuery only as a setter.
function chainLinkKeepsJquery(method, argsText) {
  if (!JQUERY_CHAIN_METHODS.has(method)) return false;
  if (method === 'css') return topLevelArgCount(argsText) === 2 || /^\s*\{/.test(argsText);
  return method === 'attr' || method === 'prop' ? topLevelArgCount(argsText) === 2 : true;
}

// Index just past a jQuery expression starting at `from` (`$(..)` / `jQuery(..)`
// then allowlisted chain links), or -1.
function jqueryExpressionEnd(text, from) {
  CHAIN_HEAD_RE.lastIndex = from;
  const head = CHAIN_HEAD_RE.exec(text);
  if (!head) return -1;
  let open = from + head[0].length - 1;
  for (let hops = 0; ; hops += 1) {
    const close = matchingClose(text, open);
    if (close === -1) return -1;
    const after = close + 1;
    CHAIN_LINK_RE.lastIndex = after;
    const link = CHAIN_LINK_RE.exec(text);
    if (!link || hops >= 12) return after;
    const next = after + link[0].length - 1;
    const nextClose = matchingClose(text, next);
    if (nextClose === -1 || !chainLinkKeepsJquery(link[1], text.slice(next + 1, nextClose))) return after;
    open = next;
  }
}

// Names bound to a jQuery object: `x = $(..)` / `jQuery(..)` plus allowlisted
// links, ending the statement. A name also assigned anything else is dropped.
function jqueryVariables(maskedText) {
  const good = new Set();
  const bad = new Set();
  for (const line of maskedText.split(/\r?\n/)) {
    for (const m of line.matchAll(ASSIGN_RE)) {
      const end = jqueryExpressionEnd(line, m.index + m[0].length);
      STATEMENT_END_RE.lastIndex = end;
      if (end !== -1 && STATEMENT_END_RE.test(line)) good.add(m[1]); else bad.add(m[1]);
    }
  }
  return new Set([...good].filter((n) => !bad.has(n)));
}

// null when the file is not a jQuery file, else the set of names bound to a jQuery object.
function hasJqueryEvidence(rawText, maskedText) {
  if (CHEERIO_RE.test(rawText)) return null;
  if (!JQUERY_CALL_RE.test(maskedText) && !JQUERY_IMPORT_RE.test(rawText)) return null;
  return jqueryVariables(maskedText);
}

const IDENT_CHAR_RE = /[\w$]/;

// [start, end) of the identifier ending at index `last` (inclusive), scanning
// backward without slicing the line.
function identifierBefore(line, last) {
  let k = last;
  while (k >= 0 && IDENT_CHAR_RE.test(line[k])) k -= 1;
  return [k + 1, last + 1];
}

function skipSpacesBack(line, k) {
  let j = k;
  while (j >= 0 && (line[j] === ' ' || line[j] === '\t')) j -= 1;
  return j;
}

// Is the expression ending just before `dot` a jQuery object: `$(..)`, `jQuery(..)`,
// allowlisted calls on one, or a variable bound to one? Scans backward from the
// dot, a bounded number of hops, with no line slicing.
function jqueryReceiver(line, dot, vars, hops = 0) {
  const k = skipSpacesBack(line, dot - 1);
  if (k < 0) return false;
  if (line[k] === ')') {
    const open = matchingOpen(line, k);
    if (open < 1) return false;
    const [from, to] = identifierBefore(line, skipSpacesBack(line, open - 1));
    const name = line.slice(from, to);
    const before = skipSpacesBack(line, from - 1);
    if (before >= 0 && line[before] === '.') {
      return hops < 6 && chainLinkKeepsJquery(name, line.slice(open + 1, k)) && jqueryReceiver(line, before, vars, hops + 1);
    }
    return name === '$' || name === 'jQuery';
  }
  const [from, to] = identifierBefore(line, k);
  return from < to && (from === 0 || line[from - 1] !== '.') && vars.has(line.slice(from, to));
}

function jqueryHtmlSinkOnLine(maskedLine, vars) {
  for (const m of maskedLine.matchAll(JQUERY_METHOD_RE)) {
    const open = m.index + m[0].length - 1;
    const close = matchingClose(maskedLine, open);
    if (close === -1) continue;
    const arg = maskedLine.slice(open + 1, close).trim();
    if (arg === '' || /[(]|=>|\bfunction\b/.test(arg)) continue;
    if (jqueryReceiver(maskedLine, m.index, vars)) return true;
  }
  return false;
}

function domExtraSinkOnLine(maskedLine, rawLine, jquery) {
  if (jquery && jqueryHtmlSinkOnLine(maskedLine, jquery)) return true;
  return DOM_EXTRA_SINKS.some((s) => {
    if (!s.args) return s.re.test(maskedLine);
    s.re.lastIndex = 0;
    for (const m of maskedLine.matchAll(s.re)) {
      let end = m.index + m[0].length;
      if (s.call) {
        const close = matchingClose(maskedLine, end - 1);
        if (close === -1) continue;
        end = close + 1;
        if (s.args.test(rawLine.slice(m.index + m[0].length, end))) return true;
      } else if (s.args.test(rawLine.slice(m.index, end))) return true;
    }
    return false;
  });
}

// Sanitisation / validation patterns — if present on the same or prev 3 lines,
// suppress the cross-file finding
const SANITISE_RES = [
  // issue #633 (2026-09-22): a literal `escape\(` matches `escape(` but NOT
  // `escapeForLike(` / `escapeLikePattern(` / `mysqlEscape(` — a SQL LIKE-
  // clause escaper (Tallrig's `verifyCollabToken`-adjacent query helper)
  // was invisible to this check because its name has "escape" as a PREFIX,
  // not the whole identifier before `(`. `escape\w*\s*\(` catches any
  // escape-shaped helper name while still requiring the word "escape" —
  // `unescape(` also matches, deliberately (it's still string-transform
  // sanitisation-adjacent, not the injection itself).
  /validateUrl|isValidUrl|assertSafeUrl|sanitize|sanitise|escape\w*\s*\(|parameterize|parameterise/i,
  /allowedHosts\.includes|ALLOWLIST\.has|whitelist\.includes/i,
  /new URL\([^)]+\)\.hostname/,
  /parseInt\s*\(|parseFloat\s*\(|Number\s*\(|Boolean\s*\(/,
  // Note: .trim() / .slice() / .substring() are NOT sanitisers for injection
  // sinks (command, SQL, eval, XSS, path traversal, open redirect) and must
  // never suppress tainted data reaching a sink.
  /validator\.|xss\(|DOMPurify\./,
  // Tagged-template SQL — Drizzle / Postgres.js / Prisma.sql / Kysely sql
  // — these auto-parameterise every interpolation. Treat as sanitiser when
  // visible on the sink line or in the context window.
  /\bsql\s*`/,
  /\bPrisma\.sql\s*`/,
  /\bdb\.sql\s*`/,
  // issue #633: a redirect target that is verified against an HMAC/
  // signature (a collab-invite or webhook-callback token bound to its
  // destination, checked with a constant-time compare) is not an open
  // redirect — the server already proved the URL wasn't tampered with
  // before following it. Covers Node's own primitives (createHmac,
  // timingSafeEqual) and the common verify*/check* naming a hand-rolled
  // signature check uses.
  /\bcreateHmac\s*\(|\btimingSafeEqual\s*\(|verifySignature|verifyHmac|checkSignature/i,
  // A same-origin redirect helper — `safeRedirect(c.req.query("redirect"), "")`
  // (gluecron-src auth.tsx, 2026-10-02), `isSafeRedirect`, `isSameOrigin`,
  // `isRelativeUrl`. The name states the contract; the helper's own body is
  // its tests' business, not this sink's.
  /\bsafe(?:Redirect|ReturnTo|Next|Url|Path)\w*\s*\(|\bisSafe(?:Redirect|Url)\w*\s*\(|\bisSameOrigin\w*\s*\(|\bisRelativeUrl\s*\(/,
];

// GT-03 (#771): a redirect whose HOST is a literal — `res.redirect(
// `https://example.com/${path}`)` — cannot be an open redirect no matter what
// the interpolated path segment is: the browser can only ever be sent to
// `example.com`, a destination the file's own author chose, never one an
// attacker supplies. Matched on the SINK LINE alone (not the context window
// `_hasSanitiser` also reads) because the fixed host has to sit in the same
// call as the redirect for this to hold. Only the scheme+host is required to
// be literal — immediately after it, `/`, the closing quote/backtick, or
// end-of-string ends the literal-host run; a `${` there instead means the
// host ITSELF is templated (`https://${host}.example.com/`) and this must
// NOT match. Negative control: `res.redirect(req.query.next)` has no literal
// host at all and still fires.
const FIXED_HOST_REDIRECT_RE =
  /\b(?:res|ctx|c)\.redirect\s*\(\s*[`'"]https?:\/\/[A-Za-z0-9.-]+(?::\d+)?(?:[/'"`]|$)/;

// GT-03 (#771), the two shapes AlecRae.com actually had:
//
// 1. apps/api/src/routes/connect.ts:164 —
//      c.redirect(`${webUrl}/onboarding?connected=gmail&email=${encodeURIComponent(tokens.email)}`)
//    The tainted value sits in the QUERY STRING of a template literal whose
//    host/path come first. A query parameter cannot change where the
//    browser goes — `https://h/onboarding?email=//evil.example` still lands
//    on `h`. So: parse the template argument; if every hole that references
//    a tainted variable begins AFTER the first literal `?` (outside any
//    hole), the redirect is not open. A tainted hole before the `?`
//    (`${webUrl}` if webUrl were tainted, or `/${path}?x=1`) still fires.
//
// 2. apps/api/src/routes/tracking.ts:193 — `c.redirect(targetUrl, 302)`,
//    gated twenty lines earlier by
//      if (!verifyTrackedUrl(emailId, targetUrl, sig)) return c.text(..., 400);
//    An HMAC-signed link: only the server can produce the signature, so the
//    target can only be a URL the server itself put in the message. The
//    existing #633 sanitiser list only looked three lines up and only for
//    `verifySignature|verifyHmac|checkSignature` by name. Now: walk back
//    through the enclosing handler for a NEGATED GUARD — `if (!verify…(…,
//    <target>, …))` / `if (!isValid…(<target>))` / `if (!check…(<target>))`
//    — whose body returns or throws. The guard must name the tainted
//    target as an argument, and the walk stops at the enclosing route
//    registration / function head, so a check in a different handler
//    proves nothing. Negative control: `res.redirect(req.query.next)` with
//    no guard, and a guard on a DIFFERENT variable, both still fire.
const REDIRECT_TEMPLATE_ARG_RE = /\b(?:res|ctx|c)\.redirect\s*\(\s*`/;
const REDIRECT_VERIFY_GUARD_RE =
  /\bif\s*\(\s*!\s*(?:await\s+)?(?:[\w$]+\s*\.\s*)*(?:verif|validat|check|assert|isValid|isSafe|isAllowed|isTrusted)[\w$]*\s*\(([^)]*)\)/i;
const GUARD_EXIT_RE = /\b(?:return|throw)\b/;
const MEMBERSHIP_GUARD_RE = /\bif\s*\(\s*!\s*(?:await\s+)?[\w$.]+(?:\([^)]*\))?\.(?:includes|has)\s*\(\s*([\w$]+)\s*\)\s*\)/;
// Where the backward walk for the guard stops: the enclosing route
// registration or function head. `.catch(() => {` / `.then(` are not
// handler heads and do not stop it (tracking.ts has a fire-and-forget
// `.catch` between the guard and the redirect).
const HANDLER_HEAD_RE =
  /\.\s*(?:get|post|put|patch|delete|all|use|route|on|head|options)\s*\(|^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\b|^\s*(?:export\s+)?(?:const|let|var)\s+[\w$]+\s*=\s*(?:async\s+)?(?:\([^)]*\)|[\w$]+)\s*=>/;
const GUARD_WALK_LIMIT = 80;

// One RegExp per (shape, name) per run, never one per line: the sink loop asks
// the same few names on every line of every file. Non-global entries are
// stateless; a global one has its lastIndex reset by its caller. Opened and
// closed by `run` (a finally), size-capped so a pathological run cannot grow it.
const REGEX_CACHE_CAP = 4096;
const regexCache = new Map();
function cachedRegex(kind, name, build) {
  const key = `${kind}\u0000${name}`;
  let re = regexCache.get(key);
  if (!re) {
    if (regexCache.size >= REGEX_CACHE_CAP) regexCache.clear();
    re = build();
    regexCache.set(key, re);
  }
  return re;
}

const SQL_REASSIGN_RE = (v) => cachedRegex('sql-reassign', v, () => new RegExp(`(?<![\\w$.])${v}\\s*(?:\\*\\*|<<|>>>?|&&|\\|\\||\\?\\?|[-+*/%&|^])?=(?!=)`));
const SQL_DECL_RE = (v) => cachedRegex('sql-decl', v, () => new RegExp(`\\b(?:const|let|var)\\s+${v}\\b`));

const SUPPRESS_TAINT_OK_RE = marker('taint-ok', /\/\/\s*taint-ok\b/);

// Parameterised-ORM imports — when one of these is imported in the file,
// the `.query/.raw/.execute/.run/.all` sink is downgraded from error to
// warning. Drizzle, Prisma, Kysely, Postgres.js, Slonik, TypeORM
// (QueryBuilder), Sequelize (model methods), Mongoose, Knex (builder, not
// .raw with concat) all parameterise by default. The downgrade prevents
// false-positive blocking while keeping the finding visible. Knex `.raw()`
// with template-literal concat is still caught by the standard sink rule
// because the tagged-template sanitiser only matches `sql\``.
const PARAMETERISED_ORM_RE = /(?:require\s*\(\s*['"]|from\s+['"])(?:drizzle-orm|@prisma\/client|kysely|postgres|slonik|typeorm|sequelize|mongoose|knex|@databases\/(?:pg|mysql|sqlite))(?:\/[^'"]*)?['"]/;

const MAX_FILE_SIZE = 2 * 1024 * 1024; // 2 MB

// Share of the runner's per-module timeout (config._moduleTimeoutMs, the same
// figure liveCrawler paces itself against) this module may spend before it
// stops and reports the rest as not checked. This analysis is synchronous, so
// the runner's own timeout race cannot fire while it runs: only the module can
// stop itself. 0.75 leaves the report and the other modules their share.
const BUDGET_SHARE = 0.75;
// Per-file analysis (phase 1) stops earlier, at this share, so the files it did
// read always get traced and reported (phase 2) before the cut-off.
const ANALYSE_SHARE = 0.6;

// `bindingScopes().sole(name, offset)` is a pure function of the name and the
// callable scope around the offset, and every call rescans that whole scope
// (five regexes over the text per call). Memoised per (name, scope): the Tallrig
// repo (6310 files) spent ~70% of this module's 79 s in it.
function memoScopes(scopes) {
  const cache = new Map();
  return {
    idAt: (offset) => scopes.idAt(offset),
    sole(name, offset) {
      const id = offset < 0 ? -1 : scopes.idAt(offset);
      const key = `${id}\u0000${name}`;
      let hit = cache.get(key);
      if (!hit) { hit = scopes.sole(name, offset); cache.set(key, hit); }
      return hit;
    },
  };
}

// `digestOnlyFunctions` proves, for every function the file declares, that it has
// one binding: a whole-text rescan per function (O(functions x file size)). A
// function can be digest-only only when the file imports a crypto digest API:
// with none, blankDigests changes nothing and the proof can never succeed, so
// the scan is skipped (same result, measured: Tallrig 6310 files, 79 s to 12 s).
function digestFunctionsFor(text, masked, joined) {
  // A crypto import names the module as a string, so a file with no "crypto" in
  // it has nothing for digestApi to find in `bare` / `ns`, the only two sets
  // blankDigests reads besides `fns`, which stays empty on this path as it did
  // before. digestApi's path-import proof (a whole-text rescan per name) is for
  // digestOnlyFunctions alone, which was never reached here.
  if (!text.includes('crypto')) {
    return { bare: new Set(), ns: new Set(), pathFns: new Set(), pathNs: new Set(), fns: new Set(), pure: new Set() };
  }
  const api = digestApi(text, joined);
  return api.bare.size === 0 && api.ns.size === 0 ? api : digestOnlyFunctions(masked, api);
}

// The wall-clock cut-off for this run, or null when the runner gave no budget
// (direct calls, tests): then the module is unmetered, as before.
function deadlineFor(config, share, now = Date.now()) {
  const ms = config && config._moduleTimeoutMs;
  return typeof ms === 'number' && ms > 0 ? now + ms * share : null;
}

// ---------------------------------------------------------------------------
// Module
// ---------------------------------------------------------------------------

// A value read only inside the `if (…)` head that guards a sink call decides
// WHETHER the call runs, not what it receives:
//   if (!rate.allowed) return c.redirect(`${WEB_URL}/login?error=signup_rate_limited`);
// (sazvy.com apps/api/src/routes/auth.ts:538, 2026-11-19: reported as `rate`
// reaching the redirect). The head's contents are blanked for the reference
// test, offsets kept. Everything from the head's closing paren on stays live,
// so `if (next) return c.redirect(next)` and `c.redirect(rate.next)` still
// reference their value. Only a line that IS an if statement whose head is
// followed by nothing but `{`, return/await/void and the call's receiver
// qualifies: a ternary, `a && sink(a)` or a sink inside the head does not.
// Two shapes keep the whole line (review of 1aee2d84a, each a real open
// redirect the first version hid):
//   - an assignment in the head, `if ((t = next)) res.redirect(t)`: the head
//     is where the value is handed to the name the call uses;
//   - a call that does not close on the line, `if (input) return res.redirect(`
//     with the target on the next line: its arguments are not on this line to
//     be judged, so the line keeps the evidence it had.
// Not applied to sql-query (the query text is judged by its own rules) or
// dom-inject (an assignment, not a call).
const GUARD_HEAD_RE = /^\s*(?:\}\s*)?(?:else\s+)?if\s*\(/;
const GUARD_TO_CALL_RE = /^\s*\{?\s*(?:(?:return|await|void)\s+)*[\w$.]*$/;
const GUARD_EXEMPT_SINKS = new Set(['sql-query', 'dom-inject']);
// A bare `=` (also `+=`, `??=`): not `==`, `===`, `!=`, `<=`, `>=` or `=>`.
const ASSIGNMENT_RE = /(?<![=!<>])=(?![=>])/;

// Index of the paren closing the one at `open`, or -1 when it is not on the line.
function closingParen(line, open) {
  let depth = 0;
  for (let k = open; k < line.length; k += 1) {
    if (line[k] === '(') depth += 1;
    else if (line[k] === ')') { depth -= 1; if (depth === 0) return k; }
  }
  return -1;
}

// A JSX `dangerouslySetInnerHTML={...}` injects only what sits inside its braces.
// A name read before it (`state === "ready" && <style dangerouslySetInnerHTML=...`)
// decides whether the element renders and is not injected. Keep just the
// balanced attribute value; when it does not close on the line, keep the whole
// line (its value is on a later line, so this line's evidence stands).
const DOM_ATTR_RE = /dangerouslySetInnerHTML\s*=\s*\{/g;
function domAttributeValue(maskedLine, sink) {
  if (sink.name !== 'dom-inject') return maskedLine;
  const values = [];
  for (const m of maskedLine.matchAll(DOM_ATTR_RE)) {
    const open = m.index + m[0].length - 1;
    let depth = 0;
    let close = -1;
    for (let k = open; k < maskedLine.length && close === -1; k += 1) {
      if (maskedLine[k] === '{') depth += 1;
      else if (maskedLine[k] === '}') { depth -= 1; if (depth === 0) close = k; }
    }
    if (close === -1) return maskedLine;
    values.push(maskedLine.slice(open, close + 1));
  }
  return values.length ? values.join(' ') : maskedLine;
}

// dom-inject: judge the `__html` value alone (blankToHtmlValue, which fails closed
// and keeps the whole line); when the line carries no `__html` key and no other
// DOM sink (`dangerouslySetInnerHTML={expr}`), judge the attribute value.
function narrowDomInject(maskedLine, sink, rawLine, jquery) {
  const narrowed = blankToHtmlValue(maskedLine, sink, rawLine, jquery);
  if (narrowed !== maskedLine || sink.name !== 'dom-inject') return narrowed;
  if (/__html/.test(rawLine) || OTHER_DOM_SINK_RE.test(maskedLine) || OTHER_DOM_SINK_RE.test(rawLine) || domExtraSinkOnLine(maskedLine, rawLine, jquery)) return maskedLine;
  return domAttributeValue(maskedLine, sink);
}

function blankGuardHead(maskedLine, sink) {
  if (GUARD_EXEMPT_SINKS.has(sink.name)) return maskedLine;
  const head = GUARD_HEAD_RE.exec(maskedLine);
  if (!head) return maskedLine;
  const open = head[0].length - 1;
  const close = closingParen(maskedLine, open);
  if (close === -1) return maskedLine;
  if (ASSIGNMENT_RE.test(maskedLine.slice(open + 1, close))) return maskedLine;
  const call = sink.re.exec(maskedLine);
  if (!call || call.index <= close || !call[0].endsWith('(')) return maskedLine;
  if (!GUARD_TO_CALL_RE.test(maskedLine.slice(close + 1, call.index))) return maskedLine;
  if (closingParen(maskedLine, call.index + call[0].length - 1) === -1) return maskedLine;
  return maskedLine.slice(0, open + 1) + ' '.repeat(close - open - 1) + maskedLine.slice(close);
}

// dom-inject through React: only the expression assigned to `__html` is the
// sink's argument. `{state === "ready" && <style dangerouslySetInnerHTML={{
// __html: READY_STYLES }} />}` read `state` (a guard, compared to a literal)
// as the value injected (Merjax gatetest#27238, 2026-11-24). Everything on the
// line outside the `__html` values is blanked, offsets kept.
// FAIL CLOSED (review of 5e91f372): the line is narrowed only when every
// sink-like key on it is a bare `__html:` (counted on the raw line, where
// quoted and computed keys are still visible, against the bare matches on the
// masked one), no other DOM sink (innerHTML, outerHTML, insertAdjacentHTML,
// document.write) shares it, there are at most MAX_HTML_PROPS of them and each
// value closes on the line. Otherwise the whole line is kept, as before.
// The masked line has string contents blanked, so brackets inside strings do
// not count. One left-to-right pass with a stack of open values: O(line).
const HTML_PROP_RE = /\b__html\s*:\s*/g;
const OTHER_DOM_SINK_RE = /\b(?:innerHTML|outerHTML)\b|insertAdjacentHTML|document\s*\.\s*write/;
const MAX_HTML_PROPS = 16;
const INLINE_HTML_OBJECT_RE = /dangerouslySetInnerHTML\s*=\s*\{\{/g;
const NEXT_PROP_RE = /^\s*(?:\}|[A-Za-z_$][\w$]*\s*:)/;

// [start, end) of every `__html:` value on the line, or null when any does not close on it.
function htmlValueSpans(maskedLine, starts) {
  const spans = [];
  const open = [];
  let depth = 0;
  let next = 0;
  for (let k = 0; k < maskedLine.length; k += 1) {
    if (next < starts.length && starts[next] === k) { open.push({ start: k, depth }); next += 1; }
    const ch = maskedLine[k];
    if (ch === '(' || ch === '[' || ch === '{') { depth += 1; continue; }
    if (ch !== ')' && ch !== ']' && ch !== '}' && ch !== ',') continue;
    while (open.length > 0 && open[open.length - 1].depth >= depth) spans.push([open.pop().start, k, ch === ',']);
    if (ch !== ',') depth -= 1;
  }
  return open.length === 0 ? spans : null;
}

function blankToHtmlValue(maskedLine, sink, rawLine, jquery) {
  if (sink.name !== 'dom-inject' || !/dangerouslySetInnerHTML/.test(maskedLine)) return maskedLine;
  if (OTHER_DOM_SINK_RE.test(maskedLine) || OTHER_DOM_SINK_RE.test(rawLine)) return maskedLine;
  // Any of the further sinks keeps the whole line (jQuery methods only in a jQuery file).
  if (domExtraSinkOnLine(maskedLine, rawLine, jquery)) return maskedLine;
  const bare = [...maskedLine.matchAll(HTML_PROP_RE)];
  const keys = String(rawLine).split('__html').length - 1;
  if (bare.length === 0 || bare.length > MAX_HTML_PROPS || keys !== bare.length) return maskedLine;
  // Every `dangerouslySetInnerHTML` is an inline `={{` object and there is one per
  // bare key: a second sink with no `__html:` of its own (`={o}`, `={mk(html)}`,
  // a spread, createElement, an assignment) is a sink this narrowing would blank.
  const sinkTokens = maskedLine.match(/dangerouslySetInnerHTML/g).length;
  const inlineObjects = (maskedLine.match(INLINE_HTML_OBJECT_RE) || []).length;
  if (sinkTokens !== inlineObjects || sinkTokens !== bare.length) return maskedLine;
  const spans = htmlValueSpans(maskedLine, bare.map((m) => m.index + m[0].length));
  if (!spans) return maskedLine;
  // Fail closed again (review of 41cdb3c2): a `<` in a value may open a generic
  // (`conv<A, B>(html)`) whose comma is not the end of the value, and a value
  // ended by a comma must be followed by another bare `key:` or the closing `}`.
  for (const [a, z, comma] of spans) {
    if (maskedLine.slice(a, z).includes('<')) return maskedLine;
    if (comma && !NEXT_PROP_RE.test(maskedLine.slice(z + 1))) return maskedLine;
  }
  const out = new Array(maskedLine.length).fill(' ');
  for (const [a, z] of spans) for (let k = a; k < z; k += 1) out[k] = maskedLine[k];
  return out.join('');
}

// Where a function that other files can import is defined, on one masked line:
//   function f(a) {            export function f(a) {
//   exports.f = function (a) { module.exports.f = async (a) => {   exports.f = a => a
// Returns { name, paramsText, expressionBody } or null.
const FUNC_DEF_RE = /^\s*(?:export\s+)?(?:async\s+)?function\s+(\w+)\s*\(([^)]*)\)/;
const EXPORT_FUNC_DEF_RE = /^\s*(?:module\.)?exports\.(\w+)\s*=\s*(?:async\s+)?function\b[^(]*\(([^)]*)\)/;
const EXPORT_ARROW_DEF_RE = /^\s*(?:module\.)?exports\.(\w+)\s*=\s*(?:async\s*)?(?:\(([^)]*)\)|([A-Za-z_$][\w$]*))\s*=>(.*)$/;
const EXPORT_ALIAS_RE = /^\s*(?:module\.)?exports\.(\w+)\s*=\s*([A-Za-z_$][\w$]*)\s*;?\s*$/;

function matchFunctionDef(codeLine) {
  const plain = FUNC_DEF_RE.exec(codeLine) || EXPORT_FUNC_DEF_RE.exec(codeLine);
  if (plain) return { name: plain[1], paramsText: plain[2], expressionBody: false };
  const arrow = EXPORT_ARROW_DEF_RE.exec(codeLine);
  if (!arrow) return null;
  return { name: arrow[1], paramsText: arrow[2] !== undefined ? arrow[2] : arrow[3], expressionBody: !arrow[4].includes('{') };
}

class CrossFileTaintModule extends BaseModule {
  constructor() {
    super(
      'crossFileTaint',
      'Cross-file taint analysis — traces user input across module boundaries to dangerous sinks (SQL injection, eval, exec, file-path traversal, DOM injection)',
    );
    // Opt out of incremental: this module is literally a cross-file
    // taint propagator — scanning only the changed file would break
    // the whole point.
    this._respectsIncremental = false;
  }

  async run(result, config) {
    try {
      return await this._run(result, config);
    } finally {
      regexCache.clear();
    }
  }

  async _run(result, config) {
    const projectRoot = (config && config.projectRoot) || process.cwd();
    const startedAt = Date.now();
    const analyseBy = deadlineFor(config, ANALYSE_SHARE, startedAt);
    const traceBy = deadlineFor(config, BUDGET_SHARE, startedAt);
    const pastAnalysis = () => analyseBy !== null && Date.now() >= analyseBy;
    const spent = () => traceBy !== null && Date.now() >= traceBy;

    const files = this._collectFiles(projectRoot);
    this._runFiles = new Set(files);
    this._escapeMemo = new Map();
    if (files.length === 0) {
      result.addCheck('cross-file-taint:no-files', true, {
        severity: 'info',
        notApplicable: true, reasonKind: 'no-target',
        message: 'No JS/TS source files to scan',
      });
      return;
    }

    const inc = this._incrementalContext;
    const changedAbs = (inc && inc.changedFilesAbs instanceof Set && inc.changedFilesAbs.size > 0) ? inc.changedFilesAbs : null;
    const scoped = changedAbs ? selectIncrementalTaintFiles(files, this._runFiles, changedAbs) : null;
    const filesToAnalyse = scoped ? scoped.filesToAnalyse : files;
    const changedInRun = scoped ? scoped.changedInRun : null;

    // Phase 1: build import graph and per-file analysis
    const fileData = new Map();  // absPath → { taintedExports, importedBindings, sinkHits }
    const importGraph = new Map(); // importer → Set<importee>
    const parseIndex = config && config._parseIndex ? config._parseIndex : null;

    for (const abs of filesToAnalyse) {
      if (pastAnalysis()) break;
      const data = this._analyseFile(abs, projectRoot, this._runFiles, parseIndex);
      fileData.set(abs, data);
      importGraph.set(abs, data.importedFrom);
    }
    const notAnalysed = filesToAnalyse.length - fileData.size;

    // Phase 2a: report local taint → local sink (same-file, direct path).
    // ssrf.js covers HTTP sinks; this module covers ALL sinks (eval, exec,
    // file-read, spawn, DOM-inject, path-join, redirect, sql-query).
    const findings = [];
    let totalSourcesFound = 0;
    let totalCrossHops = 0;
    let phase2Seen = 0;

    let phase2Cut = 0;
    for (const [abs, data] of fileData) {
      if (spent()) { phase2Cut = fileData.size - phase2Seen; break; }
      phase2Seen += 1;
      totalSourcesFound += data.localTaintedVars.size;

      const rel = repoRelative(projectRoot, abs);
      const isTest = this._isTestPath(rel);
      const isChanged = !changedInRun || changedInRun.has(abs);
      if (isChanged && !isTest) this._reportDelimiterInjection(rel, data.lines, result);

      for (const hit of isChanged ? data.sinkHits : []) {
        if (SUPPRESS_TAINT_OK_RE.test(hit.rawLine)) continue;
        const esc = this._domEscapeVerdict(hit, data.localTaintedVars, abs, fileData);
        if (esc.cleared) continue;
        if (this._hasSanitiser(hit.rawLine, hit.contextLines, hit.sink, esc.ignoreEscapeName)) continue;

        // Find which tainted var triggered this sink hit
        const triggerVar = Array.from(data.localTaintedVars).find(
          (v) => this._lineReferencesVar(hit.refLine || hit.rawLine, v),
        );
        // An allowlist membership check that leaves the handler first:
        // `if (!branches.includes(branchName)) return …` (gluecron-src
        // web.tsx, 2026-10-02) — the value can only be one the server listed.
        if (triggerVar && this._membershipGuarded(data.lines, hit.line - 1, triggerVar)) continue;

        // Parameterised-ORM safe-harbour: downgrade sql-query sinks in
        // files that import drizzle / prisma / kysely / etc. These ORMs
        // parameterise every interpolation; raw-with-concat shapes are
        // still caught by the tagged-template sanitiser (handled above).
        let severity = isTest ? 'warning' : 'error';
        if (hit.sink === 'redirect' && hit.paramOnly) severity = isTest ? 'info' : 'warning';
        if (hit.sink === 'sql-query' && data.hasParameterisedOrm) {
          severity = isTest ? 'info' : 'warning';
        }

        findings.push({
          severity,
          rel,
          line: hit.line,
          sink: hit.sink,
          binding: triggerVar || '(tainted)',
          importeeRel: rel, // same file
          crossFile: false,
        });
      }

      // Phase 2a-AST: merge AST CFG & inter-procedural helper findings that
      // single-line matching cannot see (multi-line template/concat/+=, helper
      // return summaries, nested destructuring). Deduplicated by (rel, line, sink)
      // against Phase 2a hits above.
      const CFG_SINK_MAP = {
        'sql-query': 'sql-query',
        'shell-exec': 'exec',
        'code-eval': 'eval',
        'path-traversal': 'file-read',
        xss: 'dom-inject',
        'open-redirect': 'redirect',
      };
      const lineHitKeys = new Set(data.sinkHits.map((h) => `${h.line}:${h.sink}`));
      for (const cf of isChanged ? (data.cfgFindings || []) : []) {
        const mappedSink = CFG_SINK_MAP[cf.sink] || cf.sink;
        const rawLine = data.lines[cf.line - 1] || '';
        if (SUPPRESS_TAINT_OK_RE.test(rawLine)) continue;
        if (lineHitKeys.has(`${cf.line}:${mappedSink}`)) continue;
        // For path-traversal, also avoid duplicating a line-level file-write or path-join hit
        if (cf.sink === 'path-traversal' && (lineHitKeys.has(`${cf.line}:file-write`) || lineHitKeys.has(`${cf.line}:path-join`))) continue;
        let severity = isTest ? 'warning' : 'error';
        if (mappedSink === 'sql-query' && data.hasParameterisedOrm) {
          severity = isTest ? 'info' : 'warning';
        }
        findings.push({
          severity,
          rel,
          line: cf.line,
          sink: mappedSink,
          binding: cf.path && cf.path.length > 1 ? cf.path.join(' -> ') : cf.source,
          importeeRel: rel,
          crossFile: false,
          astCfg: true,
        });
      }

      // Phase 2b: cross-file — imported binding from a tainted-export file used at a sink here.
      for (const [importee, bindings] of data.importedBindings) {
        if (!isChanged && !changedInRun.has(importee)) continue;
        const importeeData = fileData.get(importee);
        if (!importeeData) continue;

        // Which of the imported bindings are tainted in the importee?
        const taintedImports = new Set();
        for (const binding of bindings) {
          if (importeeData.taintedExports.has(binding) || importeeData.taintedExports.has('*')) {
            taintedImports.add(binding);
          }
        }
        if (taintedImports.size === 0) continue;

        for (const hit of data.sinkHits) {
          if (SUPPRESS_TAINT_OK_RE.test(hit.rawLine)) continue;

          // Does the sink line reference any of our tainted imports?
          for (const binding of taintedImports) {
            if (this._lineReferencesVar(hit.refLine || hit.rawLine, binding)) {
              const esc = this._domEscapeVerdict(hit, [binding], abs, fileData);
              if (!esc.cleared && !this._hasSanitiser(hit.rawLine, hit.contextLines, hit.sink, esc.ignoreEscapeName)) {
                const importeeRel = repoRelative(projectRoot, importee);
                let severity = isTest ? 'warning' : 'error';
                if (hit.sink === 'sql-query' && data.hasParameterisedOrm) {
                  severity = isTest ? 'info' : 'warning';
                }
                findings.push({
                  severity,
                  rel,
                  line: hit.line,
                  sink: hit.sink,
                  binding,
                  importeeRel,
                  crossFile: true,
                });
                totalCrossHops += 1;
              }
            }
          }
        }
      }

      // Phase 2c: call-site taint — the reverse direction of 2b. File A
      // CALLS an imported function from file B, passing a tainted
      // argument; file B's function uses that SAME parameter at a sink
      // internally. 2b only fires when file B exports an already-tainted
      // VALUE — it misses the layered-architecture shape where file B
      // is a plain helper whose parameter simply happens to be dangerous
      // when called with attacker input (route handler -> db helper).
      for (const [importee, bindings] of data.importedBindings) {
        if (!isChanged && !changedInRun.has(importee)) continue;
        const importeeData = fileData.get(importee);
        if (!importeeData || importeeData.paramTaintFunctions.size === 0) continue;

        for (const binding of bindings) {
          const sinkDefs = importeeData.paramTaintFunctions.get(binding);
          if (!sinkDefs) continue;

          const callRe = new RegExp(`\\b${binding}\\s*\\(([^)]*)\\)`);
          for (let li = 0; li < data.lines.length; li++) {
            const callLine = data.lines[li];
            const m = callRe.exec(callLine);
            if (!m) continue;
            if (SUPPRESS_TAINT_OK_RE.test(callLine)) continue;

            const args = m[1].split(',').map((s) => s.trim()).filter(Boolean);

            for (const def of sinkDefs) {
              const argText = args[def.paramIndex];
              if (!argText) continue;
              if (!this._isArgTainted(argText, data.localTaintedVars)) continue;

              const importeeRel = repoRelative(projectRoot, importee);
              let severity = isTest ? 'warning' : 'error';
              if (def.sink === 'sql-query' && importeeData.hasParameterisedOrm) {
                severity = isTest ? 'info' : 'warning';
              }

              // NOTE: field naming is inverted relative to phase 2b here —
              // the sink lives in the CALLEE (`importee`/`importeeRel` in
              // 2b's sense), so that's what `rel` holds below, while
              // `importeeRel` holds the CALLER (`rel` in 2b's sense). The
              // message text and dedup key are correct either way; this is
              // just a trap for future readers expecting 2b's convention.
              findings.push({
                severity,
                rel: importeeRel,
                line: def.line,
                sink: def.sink,
                binding: def.paramName,
                importeeRel: rel,
                crossFile: true,
                argCall: true,
                calleeFn: binding,
                callerLine: li + 1,
              });
              totalCrossHops += 1;
            }
          }
        }
      }
    }

    // Deduplicate (same rel+line+sink combo)
    const seen = new Set();
    for (const f of findings) {
      const key = `${f.rel}:${f.line}:${f.sink}:${f.binding}`;
      if (seen.has(key)) continue;
      seen.add(key);

      const prefix = f.crossFile ? 'cross-file-taint' : 'taint';
      let msg;
      if (f.argCall) {
        msg = `Cross-file taint: tainted argument at ${f.importeeRel}:${f.callerLine} is passed to \`${f.calleeFn}(...)\`, whose parameter \`${f.binding}\` reaches \`${f.sink}\` sink here without sanitisation`;
      } else if (f.crossFile) {
        msg = `Cross-file taint: \`${f.binding}\` (from ${f.importeeRel}) reaches \`${f.sink}\` sink without sanitisation`;
      } else {
        msg = `Taint: \`${f.binding}\` (from request input) reaches \`${f.sink}\` sink without sanitisation`;
      }

      result.addCheck(
        `${prefix}:sink:${f.sink}:${f.rel}:${f.line}`,
        false,
        {
          severity: f.severity,
          message: msg,
          file: f.rel,
          line: f.line,
          sink: f.sink,
          source: f.importeeRel,
          binding: f.binding,
        },
      );
    }

    const cut = notAnalysed + phase2Cut;
    if (cut > 0) {
      result.addCheck('cross-file-taint:not-checked', true, {
        severity: 'info',
        notChecked: true, reasonKind: 'stopped-at-budget',
        partial: true,
        message: `Taint analysis stopped at its time budget (${Math.round((config._moduleTimeoutMs * BUDGET_SHARE) / 1000)}s of the module's ${Math.round(config._moduleTimeoutMs / 1000)}s): ${notAnalysed} of ${filesToAnalyse.length} file(s) not analysed and ${phase2Cut} analysed file(s) not traced across files. Findings below cover only the rest.`,
        notAnalysed,
        notTraced: phase2Cut,
      });
    }

    result.addCheck('cross-file-taint:summary', true, {
      severity: 'info',
      message: `${filesToAnalyse.length - notAnalysed} of ${filesToAnalyse.length} file(s) scanned, ${totalSourcesFound} taint source(s), ${seen.size} taint path(s) found (${totalCrossHops} cross-file)`,
      fileCount: filesToAnalyse.length,
      localSources: totalSourcesFound,
      crossFilePaths: seen.size,
      crossFileHops: totalCrossHops,
    });
  }

  /**
   * `injection:delimiter` (src/core/delimiter-injection.js holds the rule and its
   * limits): a request value written unescaped into a line- or field-delimited
   * sink. Doctrine 16: unmeasured, so WARNING and never blocking until judged
   * corpus precision earns a higher standing. `// taint-ok` suppresses a reviewed line.
   */
  _reportDelimiterInjection(rel, lines, result) {
    for (const f of findDelimiterInjection(lines.join('\n'))) {
      if (SUPPRESS_TAINT_OK_RE.test(lines[f.line - 1] || '')) continue;
      result.addCheck(`injection:delimiter:${rel}:${f.line}`, false, {
        severity: 'warning', message: f.message, fix: f.fix, file: rel, line: f.line, sink: f.sink,
      });
    }
  }

  // ---------------------------------------------------------------------------
  // Per-file analysis
  // ---------------------------------------------------------------------------

  _analyseFile(abs, projectRoot, allFiles, parseIndex = null) {
    const allFilesSet = allFiles instanceof Set ? allFiles : new Set(allFiles);
    const data = {
      localTaintedVars: new Set(),  // vars tainted in THIS file
      taintedExports: new Set(),    // exported names that carry taint
      importedBindings: new Map(),  // importee absPath → Set<binding name>
      importedFrom: new Set(),      // which files this file imports
      sinkHits: [],                 // { line, rawLine, sink, contextLines }
      cfgFindings: [],              // AST CFG / inter-procedural same-file findings
      hasParameterisedOrm: false,   // file imports drizzle / prisma / kysely / ...
      paramTaintFunctions: new Map(), // funcName → [{ paramIndex, paramName, sink, line, rawLine, contextLines }]
      lines: [],                    // raw source lines, kept for call-site correlation (phase 2c)
    };

    let text;
    try {
      text = fs.readFileSync(abs, 'utf-8');
    } catch {
      return data;
    }
    const maxBytes = (this._scanLimits && typeof this._scanLimits.maxFileSize === 'number')
      ? this._scanLimits.maxFileSize
      : MAX_FILE_SIZE;
    if (Buffer.byteLength(text, 'utf8') > maxBytes) return data;

    // One-time scan for parameterised-ORM imports — when present, downgrade
    // any sql-query sink in this file from error to warning (Drizzle &c.
    // auto-parameterise; raw-with-concat is still caught because the
    // tagged-template sanitiser in SANITISE_RES is shape-specific).
    if (PARAMETERISED_ORM_RE.test(text)) {
      data.hasParameterisedOrm = true;
    }

    const lines = text.split(/\r?\n/);
    // The one stripper (BaseModule._maskedLines): string, template, regex and
    // comment bodies blanked, offsets preserved, a `${…}` hole inside a
    // template kept live because it IS code. A backtick fixture spanning
    // multiple lines (e.g. `run({ 'index.js': \`...eval(code)...\` })` in a
    // test file) reads as blank on every line inside it.
    const masked = this._maskedLines(text);
    const jquery = hasJqueryEvidence(text, masked.join('\n'));
    const dir = path.dirname(abs);

    // Track tainted vars (grows as we parse)
    const tainted = new Set();
    // Tainted only through ROUTE PARAMETERS (`/:owner`) — the router hands
    // them over one path segment at a time, so a redirect that starts `/`
    // with one in a path segment can be a protocol-relative open redirect
    // only through a backslash (`/\\evil.example`): real but low, so a
    // warning (gluecron-src 2026-10-02: ~180 of these were blocking).
    const paramOnly = new Set();
    // Assigned straight from a same-origin redirect helper
    // (`const redirect = safeRedirect(c.req.query("redirect"), "/")`).
    const redirectSafe = new Set();
    // Tainted names that went through a SQL sanitiser call (`const q =
    // escapeIdentifier(input)`): still tainted for every other sink, not for
    // the SQL one (src/core/sql-sanitizers.js, the one table).
    const sqlSafe = new Map(); // name -> quoting kind its value may sit in
    // Tainted names whose value is only a cryptographic DIGEST of the input
    // (src/core/digest-sanitisers.js): not tainted for the path sinks.
    const joined = masked.join('\n');
    const digestFns = digestFunctionsFor(text, masked, joined);
    const scopes = memoScopes(bindingScopes(joined));
    const lineStart = lineOffsets(masked);
    // name -> id of the callable scope it was proved in: the sets here are
    // keyed by name for the whole file, a proof holds only in its own scope.
    const pathSafe = new Map();
    let curLine = 0;
    const safeHere = (name) => pathSafe.get(name) === scopes.idAt(lineStart[curLine]);
    const proveSafe = (name) => {
      const sc = scopes.sole(name, lineStart[curLine]);
      if (sc.ok) pathSafe.set(name, sc.id); else pathSafe.delete(name);
    };
    let blankedLine = '';
    let curRaw = '';
    const markTainted = (name, line) => {
      tainted.add(name);
      // Safe only on positive proof: a const whose right-hand side holds a
      // digest and, behind it, no request source. A destructure, an
      // unmatched line or a non-const never is.
      const rhs0 = (TAINT_ASSIGN_RE.exec(line) || [])[2] || '';
      const digestRhs = blankDigests(rhs0, digestFns);
      if (CONST_DECL_RE.test(line) && digestRhs !== rhs0 && !TAINT_SOURCE_RES.some((re) => re.test(digestRhs))) proveSafe(name); else pathSafe.delete(name);
      if (TAINT_SOURCE_RES.some((re) => re.test(blankedLine))) sqlSafe.delete(name);
      else sqlSafe.set(name, sanitisedKind(curRaw.slice(curRaw.length - ((TAINT_ASSIGN_RE.exec(line) || [])[2] || '').length)) || 'literal');
      if (ROUTE_PARAM_SOURCE_RE.test(line) && !NON_PARAM_SOURCE_RE.test(line)) paramOnly.add(name);
      else paramOnly.delete(name);
      if (SAFE_REDIRECT_CALL_RE.test(line)) redirectSafe.add(name);
      else redirectSafe.delete(name);
    };

    for (let i = 0; i < lines.length; i++) {
      const raw = lines[i];
      // Sink patterns only — text inside a string/template/regex literal
      // isn't executable in the current file, so a sink match there is
      // example/fixture data, not a live vulnerability (self-scan
      // 2026-07-15: this module flagging its own test fixtures' eval()/
      // exec() sample payloads as real findings). Left the taint-source /
      // propagation / export tracking above untouched — narrowly scoping
      // this to sink detection is enough to kill the false positive,
      // since a hit requires a sink match AND a tainted-var reference on
      // the SAME line. Before 2026-09-05 this was a per-line quote counter
      // that also blanked `${…}` holes, so a tainted variable interpolated
      // into a query template was invisible to the reference check.
      const sinkSafeLine = masked[i] || '';
      blankedLine = blankSanitised(sinkSafeLine, raw);
      curRaw = raw;
      curLine = i;
      // A re-assignment (`q = req.query.b`) ends a name's sanitised status.
      for (const v of Array.from(sqlSafe.keys())) {
        if (SQL_REASSIGN_RE(v).test(sinkSafeLine) && !SQL_DECL_RE(v).test(sinkSafeLine)) sqlSafe.delete(v);
      }

      // ----------------------------------------------------------------
      // Collect imports (top-level only — stop at first blank-ish line
      // after we've found at least one non-import statement, but we
      // do a full pass for robustness)
      // ----------------------------------------------------------------
      if (!IMPORT_TYPE_ONLY_RE.test(raw)) {
        const importMatch = IMPORT_FROM_RE.exec(raw) || EXPORT_FROM_RE.exec(raw);
        if (importMatch) {
          const spec = importMatch[1];
          if (spec.startsWith('.')) {
            const resolved = this._resolve(spec, dir, allFilesSet);
            if (resolved) {
              data.importedFrom.add(resolved);
              if (!data.importedBindings.has(resolved)) {
                data.importedBindings.set(resolved, new Set());
              }
              const bindings = data.importedBindings.get(resolved);
              // Named bindings
              const named = NAMED_IMPORT_BINDINGS_RE.exec(raw);
              if (named) {
                for (const part of named[1].split(',')) {
                  const t = part.trim();
                  if (!t) continue;
                  // "foo as bar" → use local alias "bar"
                  const alias = t.includes(' as ') ? t.split(' as ')[1].trim() : t;
                  bindings.add(alias);
                }
              }
              // Default import
              const def = DEFAULT_IMPORT_RE.exec(raw);
              if (def && !NAMESPACE_IMPORT_RE.exec(raw)) {
                bindings.add(def[1]);
              }
              // Namespace import
              const ns = NAMESPACE_IMPORT_RE.exec(raw);
              if (ns) bindings.add(ns[1]);
            }
          }
          continue; // import lines are not assignment/sink lines
        }

        // CJS require (top-level only, no indent)
        const reqMatch = REQUIRE_INDENT_RE.exec(raw);
        if (reqMatch) {
          const spec = reqMatch[1];
          if (spec.startsWith('.')) {
            const resolved = this._resolve(spec, dir, allFilesSet);
            if (resolved) {
              data.importedFrom.add(resolved);
              if (!data.importedBindings.has(resolved)) {
                data.importedBindings.set(resolved, new Set());
              }
              const bindings = data.importedBindings.get(resolved);
              const dest = REQUIRE_DESTRUCT_RE.exec(raw);
              if (dest) {
                for (const part of dest[1].split(',')) {
                  const t = part.trim();
                  if (!t) continue;
                  const alias = t.includes(':') ? t.split(':')[1].trim() : t;
                  bindings.add(alias);
                }
              } else {
                const def = REQUIRE_DEFAULT_RE.exec(raw);
                if (def) bindings.add(def[1]);
              }
            }
          }
          continue;
        }
      }

      // ----------------------------------------------------------------
      // Taint source detection
      // ----------------------------------------------------------------
      // Sources and the assignments that carry them are read on the masked
      // line too (2026-09-05): a fixture such as
      //     "const fs = require('fs'); … req.body.name …"
      // quoted on one line tainted `fs` for the rest of the file, and every
      // later `fs.writeFileSync(path.join(…))` became a finding. A `${…}`
      // hole is code, so `\`…${req.query.q}\`` still taints.
      const isTaintSource = TAINT_SOURCE_RES.some((re) => re.test(sinkSafeLine));

      if (isTaintSource) {
        // Destructure: const { id, name } = req.body
        const destruct = TAINT_DESTRUCT_RE.exec(sinkSafeLine);
        if (destruct && !this._isBoundQueryOutput(destruct[2])) {
          for (const part of destruct[1].split(',')) {
            const cleaned = part.trim().replace(/^\.{3}/, '');
            const colonIdx = cleaned.indexOf(':');
            const t = (colonIdx >= 0 ? cleaned.slice(colonIdx + 1) : cleaned).split('=')[0].trim(); // handle { id: userId = '0' }
            if (t && /^\w+$/.test(t)) markTainted(t, sinkSafeLine);
          }
        }
        // Direct assignment: const userId = req.params.id
        const assign = TAINT_ASSIGN_RE.exec(sinkSafeLine);
        if (assign && isTaintSource && !this._isBoundQueryOutput(assign[2])) {
          if (/^\w+$/.test(assign[1])) markTainted(assign[1], sinkSafeLine);
        }
        // Parameter receives req directly: function foo(req, res) — we
        // mark the function param if we see req.body inside the function
        // body. For simplicity, just mark any assignment from taint source.
      }

      // Also propagate taint: if rhs contains a known tainted var
      const assignProp = TAINT_ASSIGN_RE.exec(sinkSafeLine);
      // A lookup in a constant table (`POSTS.find((p) => p.slug === slug)`,
      // `ROUTES[key]`) returns a row the code wrote, not the input that
      // selected it — the table is the allowlist (Gluecron blog.tsx).
      if (assignProp && !isTaintSource && !CONST_TABLE_LOOKUP_RE.test(assignProp[2] || '')) {
        const rhs = assignProp[2] || '';
        const carried = Array.from(tainted).filter((v) => this._lineReferencesVar(rhs, v));
        if (carried.length > 0 && /^\w+$/.test(assignProp[1])) {
          const name = assignProp[1];
          tainted.add(name);
          const digestRhs = blankDigests(rhs, digestFns);
          if (CONST_DECL_RE.test(sinkSafeLine) && carried.every((v) => safeHere(v) || !this._lineReferencesVar(digestRhs, v))) proveSafe(name); else pathSafe.delete(name);
          const blankRhs = (TAINT_ASSIGN_RE.exec(blankedLine) || [])[2] || '';
          if (carried.every((v) => sqlSafe.has(v) || !this._lineReferencesVar(blankRhs, v))) sqlSafe.set(name, 'literal'); else sqlSafe.delete(name);
          if (carried.every((v) => paramOnly.has(v))) paramOnly.add(name); else paramOnly.delete(name);
          if (SAFE_REDIRECT_CALL_RE.test(rhs) || carried.every((v) => redirectSafe.has(v))) redirectSafe.add(name);
          else redirectSafe.delete(name);
        }
      }

      // ----------------------------------------------------------------
      // Detect exports of tainted values
      // ----------------------------------------------------------------
      // module.exports = { foo, bar } or module.exports.foo = x
      if (/\bmodule\.exports\b/.test(raw) || /^export\s/.test(raw.trim())) {
        for (const v of tainted) {
          if (this._lineReferencesVar(raw, v)) {
            data.taintedExports.add(v);
          }
        }
        // export default taintedVar
        const expDefault = /^export\s+default\s+(\w+)/.exec(raw.trim());
        if (expDefault && tainted.has(expDefault[1])) {
          data.taintedExports.add('default');
          data.taintedExports.add(expDefault[1]);
        }
      }

      // ----------------------------------------------------------------
      // Sink detection — tainted variable used at a dangerous sink
      // ----------------------------------------------------------------
      if (SUPPRESS_TAINT_OK_RE.test(raw)) continue;

      for (const sink of SINKS) {
        if (!sink.re.test(sinkSafeLine) && !(sink.name === 'dom-inject' && domExtraSinkOnLine(sinkSafeLine, raw, jquery))) continue;
        if (sink.not && sink.not.test(sinkSafeLine)) continue;
        // GT-03 (#771): a redirect whose tainted value can only land in the
        // query string, or whose target was verified by a negated guard
        // earlier in the same handler, is not an open redirect.
        let paramOnlyRedirect = false;
        const useLine = narrowDomInject(blankGuardHead(sinkSafeLine, sink), sink, raw, jquery);
        if (sink.name === 'redirect') {
          const allRefs = Array.from(tainted).filter((v) => this._lineReferencesVar(useLine, v));
          const refs = allRefs.filter((v) => !redirectSafe.has(v));
          if (allRefs.length > 0 && refs.length === 0) continue;
          if (refs.length > 0 && this._redirectCannotBeOpen(raw, masked, i, refs)) continue;
          paramOnlyRedirect = refs.length > 0 && refs.every((v) => paramOnly.has(v));
        }
        // Only bound values / sanitising calls reach the query: not an injection.
        const isSql = sink.name === 'sql-query';
        if (isSql) {
          const refs = Array.from(tainted).filter((v) => this._lineReferencesVar(sinkSafeLine, v) && !this._sqlSafeHere(raw, sinkSafeLine, sink, v, sqlSafe.get(v)));
          if (refs.length === 0 || this._sqlTaintIsBound(raw, sinkSafeLine, sink, refs)) continue;
        }
        // Is a tainted var present on this line?
        const isPath = PATH_SINKS.has(sink.name);
        const refLine = isPath ? blankDigests(useLine, digestFns) : useLine;
        for (const v of tainted) {
          if (isSql && this._sqlSafeHere(raw, sinkSafeLine, sink, v, sqlSafe.get(v))) continue;
          if (isPath && safeHere(v)) continue;
          if (this._lineReferencesVar(refLine, v)) {
            const contextLines = lines.slice(Math.max(0, i - 3), i + 1).join('\n');
            data.sinkHits.push({
              line: i + 1,
              rawLine: raw,
              sink: sink.name,
              contextLines,
              paramOnly: paramOnlyRedirect,
              // Set only when a guard head was blanked: the line to name the value from.
              refLine: useLine === sinkSafeLine ? null : useLine,
            });
            break; // one hit per line per sink type is enough
          }
        }
      }
    }

    data.localTaintedVars = tainted;
    data.lines = lines;
    data.paramTaintFunctions = this._analyseFunctionParamTaint(lines, masked, digestFns);
    // Run AST CFG dataflow analysis on request sources or web-sink candidates.
    const hasReqSrc = TAINT_SOURCE_RES.some((re) => re.test(text));
    if (hasReqSrc || hasCfgWebSinkCandidate(text)) {
      const cfg = analyzeJsTaint(text, abs, { parseIndex });
      if (cfg.status === 'analyzed' && cfg.findings.length > 0) {
        data.cfgFindings = hasReqSrc ? cfg.findings : cfg.findings.filter((f) => f.sink === 'xss' || f.sink === 'open-redirect');
      }
    }
    return data;
  }

  // ---------------------------------------------------------------------------
  // Function-parameter taint (own pass over the same masked lines) — finds
  // functions whose OWN parameter reaches a dangerous sink internally, e.g.
  // `function findOrderById(orderId) { ...conn.query(\`...${orderId}\`)... }`.
  // Consumed by phase 2c in run() to catch a caller in another file passing
  // a tainted argument into that parameter.
  // ---------------------------------------------------------------------------

  _analyseFunctionParamTaint(lines, masked, digestFns) {
    const funcs = new Map();
    const joined = masked.join('\n');
    const jquery = hasJqueryEvidence(lines.join('\n'), joined);
    const scopes = memoScopes(bindingScopes(joined));
    const lineStart = lineOffsets(masked);

    let activeFn = null;
    let depth = 0;
    let everOpened = false;

    for (let i = 0; i < lines.length; i += 1) {
      const raw = lines[i];
      // Match against the masked line only — a function definition whose
      // text sits entirely inside a multi-line template literal (test
      // fixtures writing sample code as strings) is blanked to spaces there
      // and can never match, so it can't start a phantom activeFn whose
      // brace depth would never close. A `${...}` interpolation stays live
      // on the masked line — it is an executable expression (`${orderId}`),
      // not string content — so the reassignment-propagation and
      // identifier-reference matches below see the names referenced there.
      // Until 2026-09-05 that took a second, private stripper
      // (_stripStringsKeepTemplateInterp) beside the fully-blanking one.
      const codeLine = masked[i] || '';

      if (!activeFn) {
        const m = matchFunctionDef(codeLine);
        if (!m) continue;
        const params = m.paramsText
          .split(',')
          .map((p) => p.trim().split(/[=:]/)[0].trim().replace(/^\.\.\./, ''))
          .filter((p) => /^[A-Za-z_$][\w$]*$/.test(p));
        if (params.length === 0) continue;
        const origin = new Map();
        params.forEach((p, idx) => origin.set(p, idx));
        activeFn = { name: m.name, hits: [], origin, paramNames: params, expressionBody: m.expressionBody, pathSafe: new Map() };
        depth = 0;
        everOpened = false;
      }

      // Propagate parameter taint through simple reassignment:
      // const sql = `...${orderId}...` — 'sql' inherits orderId's origin index.
      const assign = TAINT_ASSIGN_RE.exec(codeLine);
      if (assign && /^\w+$/.test(assign[1]) && !activeFn.origin.has(assign[1])) {
        const rhs = assign[2] || '';
        const digestRhs = blankDigests(rhs, digestFns);
        for (const [name, idx] of activeFn.origin) {
          if (this._lineReferencesVar(rhs, name)) {
            activeFn.origin.set(assign[1], idx);
            // Only a digest of the parameter: safe in a path, nowhere else.
            const raw = Array.from(activeFn.origin.keys()).some((v) => this._lineReferencesVar(digestRhs, v) && activeFn.pathSafe.get(v) !== scopes.idAt(lineStart[i]));
            const sc = !raw && CONST_DECL_RE.test(codeLine) ? scopes.sole(assign[1], lineStart[i]) : null;
            if (sc && sc.ok) activeFn.pathSafe.set(assign[1], sc.id);
            break;
          }
        }
      }

      // Sink detection scoped to this function's tracked (param-derived) names.
      // The sink pattern and the identifier reference are both matched on
      // `codeLine`: string bodies are blanked so fixture strings can't fake
      // a sink hit, and `${...}` holes stay live so the flagship inline-sink
      // shape (`conn.query(\`...${orderId}\`)`) is seen.
      if (!SUPPRESS_TAINT_OK_RE.test(raw)) {
        for (const sink of SINKS) {
          if (!sink.re.test(codeLine) && !(sink.name === 'dom-inject' && domExtraSinkOnLine(codeLine, raw, jquery))) continue;
          if (sink.not && sink.not.test(codeLine)) continue;
          if (sink.name === 'sql-query') {
            const refs = Array.from(activeFn.origin.keys()).filter((v) => this._lineReferencesVar(codeLine, v));
            if (refs.length > 0 && this._sqlTaintIsBound(raw, codeLine, sink, refs)) continue;
          }
          const isPath = PATH_SINKS.has(sink.name);
          const refLine = isPath ? blankDigests(codeLine, digestFns) : domAttributeValue(codeLine, sink);
          for (const [name, idx] of activeFn.origin) {
            if (isPath && activeFn.pathSafe.get(name) === scopes.idAt(lineStart[i])) continue;
            if (!this._lineReferencesVar(refLine, name)) continue;
            const contextLines = lines.slice(Math.max(0, i - 3), i + 1).join('\n');
            if (!this._hasSanitiser(raw, contextLines, sink.name)) {
              activeFn.hits.push({
                paramIndex: idx,
                // Report the ORIGINAL parameter name (not the derived local,
                // e.g. `sql`), so "whose parameter `x`..." always names the
                // thing the caller actually passed in.
                paramName: activeFn.paramNames[idx] || name,
                sink: sink.name,
                line: i + 1,
                rawLine: raw,
                contextLines,
              });
            }
            break;
          }
        }
      }

      for (const ch of codeLine) {
        if (ch === '{') { depth += 1; everOpened = true; }
        else if (ch === '}') { depth -= 1; }
      }

      if ((everOpened && depth <= 0) || (activeFn.expressionBody && !everOpened)) {
        if (activeFn.hits.length > 0) funcs.set(activeFn.name, activeFn.hits);
        activeFn = null;
      }
    }

    this._addExportAliases(funcs, masked);
    return funcs;
  }

  // `exports.run = runQuery` / `module.exports.run = runQuery`: the exported name
  // carries the local function's parameter-sink hits under its own name.
  _addExportAliases(funcs, masked) {
    for (const line of masked) {
      const alias = EXPORT_ALIAS_RE.exec(line || '');
      if (alias && alias[1] !== alias[2] && funcs.has(alias[2]) && !funcs.has(alias[1])) funcs.set(alias[1], funcs.get(alias[2]));
    }
  }

  // True when `argText` (raw call-site argument text) is tainted: either it
  // directly reads a request field (`req.params.id`) or its root identifier
  // is a variable already known to be tainted in the calling file.
  _isArgTainted(argText, taintedVars) {
    const trimmed = argText.trim();
    if (TAINT_SOURCE_RES.some((re) => re.test(trimmed))) return true;
    const rootMatch = /^([A-Za-z_$][\w$]*)/.exec(trimmed);
    return !!(rootMatch && taintedVars.has(rootMatch[1]));
  }

  // ---------------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------------

  /**
   * Is this right-hand side the OUTPUT of a query whose SQL text carries no
   * request input — the request reaches the call only as bound parameters?
   *
   *   const rows = stmt.all(...toSqliteParams(request.params));
   *   const rows = await db.query('SELECT … WHERE id = $1', [req.query.id]);
   *
   * `rows` is what the database returned, not what the client sent, and the
   * call is parameterised; tainting it made the declaration its own sink's
   * argument (prisma sqlite-driver.ts:100, 2026-10-21). In a prepared
   * statement call (`stmt` / `statement` receiver) every argument is a bound
   * value; in `query(sql, params)` the first one is the SQL text. A source
   * ANYWHERE else on the right-hand side, or in the SQL text, and the answer
   * is no — as it is for a call whose arguments run past the line.
   * `rhs` is the masked right-hand side (strings blanked, `${…}` holes live).
   */
  _isBoundQueryOutput(rhs) {
    const sink = SINKS[0];
    const m = sink.re.exec(rhs || '');
    if (!m || (sink.not && sink.not.test(rhs))) return false;
    const open = m.index + m[0].length - 1;
    let depth = 0;
    let close = -1;
    for (let k = open; k < rhs.length; k += 1) {
      if (rhs[k] === '(') depth += 1;
      else if (rhs[k] === ')' && --depth === 0) { close = k; break; }
    }
    if (close === -1) return false;
    const hasSource = (text) => TAINT_SOURCE_RES.some((re) => re.test(text));
    if (hasSource(rhs.slice(0, open)) || hasSource(rhs.slice(close + 1))) return false;
    const preparedStatement = /(?:[Ss]tmt|[Ss]tatement)\s*\.\s*(?:execute|run|all)\s*\($/.test(m[0]);
    const inner = rhs.slice(open + 1, close);
    return !taintReachesSqlText(inner, inner, hasSource, preparedStatement);
  }

  // The same question at a sink: does a tainted name reach the SQL TEXT of
  // `query(text, [values])`, or only the bound values / a sanitising call
  // (ccantynz/gatetest#17805)? `raw` and `code` share offsets. Unknown (the
  // call runs past the line) is "yes": the finding stands.
  _sqlTaintIsBound(raw, code, sink, refs) {
    const m = sink.re.exec(code);
    if (!m) return false;
    const open = m.index + m[0].length - 1;
    let depth = 0;
    let close = -1;
    for (let k = open; k < code.length; k += 1) {
      if (code[k] === '(') depth += 1;
      else if (code[k] === ')' && --depth === 0) { close = k; break; }
    }
    if (close === -1) return false;
    const mentions = (t) => refs.some((v) => this._lineReferencesVar(t, v));
    if (mentions(code.slice(0, open)) || mentions(code.slice(close + 1))) return false;
    // The first argument is the text (`stmt.run(x)` is therefore still a sink:
    // pinned by cross-file-taint-receivers); later ones are bound values.
    return !taintReachesSqlText(code.slice(open + 1, close), raw.slice(open + 1, close), mentions);
  }

  // A tainted name that went through a SQL sanitiser (`kind`) is clear at the
  // sink only where EVERY occurrence sits in a quote slot that kind allows:
  // `'${q}'` around an escapeIdentifier result is still an injection.
  _sqlSafeHere(raw, code, sink, name, kind) {
    if (!kind) return false;
    const from = Math.max(0, (sink.re.exec(code) || { index: 0 }).index);
    const re = cachedRegex('token-g', name, () => new RegExp(`(?<![\\w$.])${name}(?![\\w$])`, 'g'));
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(code)) !== null) {
      if (!slotAllows(kind, sqlStateBefore(raw, m.index, from))) return false;
    }
    return true;
  }

  _lineReferencesVar(line, varName) {
    // The variable as a whole token — not part of a longer identifier, and
    // not a PROPERTY of the same name: `c.redirect(` is not a use of a
    // variable called `redirect` (gluecron-src auth.tsx, 2026-10-02 — every
    // multi-line `return c.redirect(` in the file was reported as the
    // already-sanitised `redirect` reaching the sink). Doctrine §5: tokens,
    // not substrings.
    return cachedRegex('token', varName, () => new RegExp(`(?<![\\w$.])${varName}(?![\\w$])`)).test(line);
  }

  // GT-03 (#771): see REDIRECT_TEMPLATE_ARG_RE / REDIRECT_VERIFY_GUARD_RE.
  // `refs` are the tainted variables referenced on the sink line. Either
  // shape on its own is enough; each must hold for EVERY tainted ref.
  _redirectCannotBeOpen(rawLine, masked, lineIdx, refs) {
    // Literal host on the sink line (FIXED_HOST_REDIRECT_RE). Judged on the
    // RAW line: `_stripComments` cuts at the first `//`, which is the one
    // inside `https://`. A commented-out redirect never reaches here — sink
    // detection runs on the masked line.
    if (FIXED_HOST_REDIRECT_RE.test(rawLine)) return true;
    if (this._redirectFixedPath(rawLine)) return true;
    if (this._redirectTaintOnlyInQuery(rawLine, refs)) return true;
    return refs.every((v) => this._redirectTargetVerified(masked, lineIdx, v));
  }

  // Shape 3 (gluecron-src, 2026-10-02 — 279 of its 282 crossFileTaint
  // blockers): the target is a constant string, or a template whose literal
  // text BEFORE the first hole is a same-origin path with a real first
  // segment — `c.redirect(\`/orgs/${slug}\`)`. Whatever `slug` holds, the
  // URL starts with `/o`, so the browser stays on this origin (dot segments
  // and a later `//` are path, not authority). Still fires: `/${x}` (x =
  // `/evil.example` makes `//evil.example`, protocol-relative), `${x}/…`,
  // and any non-literal argument.
  _redirectFixedPath(rawLine) {
    const m = /\b(?:res|ctx|c)\.redirect\s*\(\s*(['"`])/.exec(rawLine);
    if (!m) return false;
    const q = m[1];
    const start = m.index + m[0].length;
    if (q !== '`') {
      const end = rawLine.indexOf(q, start);
      return end !== -1 && /^\s*[),]/.test(rawLine.slice(end + 1));
    }
    const hole = rawLine.indexOf('${', start);
    const close = rawLine.indexOf('`', start);
    if (hole === -1 || (close !== -1 && close < hole)) return close !== -1 && /^\s*[),]/.test(rawLine.slice(close + 1));
    return /^\/[A-Za-z0-9_~.-]/.test(rawLine.slice(start, hole));
  }

  // Shape 1: `c.redirect(\`${webUrl}/onboarding?x=${encodeURIComponent(t)}\`)`.
  // Walks the template literal on the RAW line (the masked line has its
  // literal text blanked, and the `?` we need IS literal text), tracking
  // `${…}` depth so a `?` inside a hole does not count as the query start.
  _redirectTaintOnlyInQuery(rawLine, refs) {
    const m = REDIRECT_TEMPLATE_ARG_RE.exec(rawLine);
    if (!m) return false;
    let depth = 0;
    let queryIdx = -1;
    let holeStart = -1;
    let hole = '';
    const holes = [];
    for (let idx = m.index + m[0].length; idx < rawLine.length; idx += 1) {
      const ch = rawLine[idx];
      if (depth === 0) {
        if (ch === '\\') { idx += 1; continue; }
        if (ch === '`') break;
        if (ch === '$' && rawLine[idx + 1] === '{') {
          depth = 1; holeStart = idx; hole = ''; idx += 1; continue;
        }
        if (ch === '?' && queryIdx === -1) queryIdx = idx;
        continue;
      }
      if (ch === '{') depth += 1;
      else if (ch === '}') {
        depth -= 1;
        if (depth === 0) { holes.push({ start: holeStart, text: hole }); continue; }
      }
      hole += ch;
    }
    if (queryIdx === -1) return false;
    const taintedHoles = holes.filter((h) => refs.some((v) => this._lineReferencesVar(h.text, v)));
    if (taintedHoles.length === 0) return false;
    return taintedHoles.every((h) => h.start > queryIdx);
  }

  // Shape 2: `if (!verifyTrackedUrl(emailId, targetUrl, sig)) return …;`
  // somewhere above the sink, inside the same handler. Reads the MASKED
  // lines so a guard quoted in a string or a comment does not count.
  _redirectTargetVerified(masked, lineIdx, varName) {
    const floor = Math.max(0, lineIdx - GUARD_WALK_LIMIT);
    for (let j = lineIdx - 1; j >= floor; j -= 1) {
      const line = masked[j] || '';
      if (HANDLER_HEAD_RE.test(line)) return false;
      const g = REDIRECT_VERIFY_GUARD_RE.exec(line);
      if (!g) continue;
      if (!this._lineReferencesVar(g[1], varName)) continue;
      // The guard has to leave the handler: `return`/`throw` on the guard
      // line itself or on one of the next two lines (the usual
      // `if (!ok) {\n  return res.status(400)…` layout).
      const body = [line, masked[j + 1] || '', masked[j + 2] || ''].join('\n');
      if (GUARD_EXIT_RE.test(body)) return true;
    }
    return false;
  }

  // `if (!list.includes(v))` / `if (!set.has(v))` above the sink, inside the
  // same handler, whose body returns or throws. Same walk and exit rule as
  // _redirectTargetVerified; the guard must name the exact variable.
  _membershipGuarded(lines, lineIdx, varName) {
    const floor = Math.max(0, lineIdx - GUARD_WALK_LIMIT);
    for (let j = lineIdx - 1; j >= floor; j -= 1) {
      const line = this._stripComments(lines[j] || '');
      if (HANDLER_HEAD_RE.test(line)) return false;
      const g = MEMBERSHIP_GUARD_RE.exec(line);
      if (!g || g[1] !== varName) continue;
      const body = [line, lines[j + 1] || '', lines[j + 2] || ''].join('\n');
      if (GUARD_EXIT_RE.test(body)) return true;
    }
    return false;
  }

  // Escapers by BODY (src/core/escape-sanitisers.js), resolved through this
  // run's import graph (`_resolve` + each file's `lines`). Memoised per file.
  _escapeInfo(abs, fileData) {
    this._escapeMemo = this._escapeMemo || new Map();
    if (!this._escapeMemo.has(abs)) {
      const d = fileData.get(abs);
      const src = d ? d.lines.join('\n') : ((this._runFiles && this._runFiles.has(abs) && readFileTextSafe(abs)) || '');
      this._escapeMemo.set(abs, analyseEscapers(src));
    }
    return this._escapeMemo.get(abs);
  }

  // Is `name` declared (const/let/var/function) in the file's masked text? Memoised
  // per file and name: a line of n calls asks n times, and each scan reads the file.
  _declaredLocally(info, name) {
    if (!info.declared) info.declared = new Map();
    if (!info.declared.has(name)) {
      info.declared.set(name, info.sk.includes(name) && new RegExp(String.raw`(?:const|let|var|function)\s+${name.replace(/\$/g, '\\$')}\b`).test(info.sk));
    }
    return info.declared.get(name);
  }

  // { inRepo, kinds }: the contexts the callable `name`, as seen from file
  // `abs`, escapes for. inRepo is false for a package import or an unknown name.
  _escapeKinds(abs, name, fileData, seen = new Set()) {
    const none = { inRepo: false, judged: false, kinds: new Set() };
    const unjudged = { inRepo: true, judged: false, kinds: new Set() };
    const key = `${abs}\u0000${name}`;
    if (seen.has(key) || seen.size > 12) return unjudged;
    seen.add(key);
    const info = this._escapeInfo(abs, fileData);
    const local = info.defs.get(name);
    if (local) return { inRepo: true, judged: local.judged, kinds: functionKinds(local, (n) => this._escapeKinds(abs, n, fileData, seen).kinds) };
    const imp = info.imports.get(name);
    if (!imp) return this._declaredLocally(info, name) ? unjudged : none;
    if (!imp.spec.startsWith('.') || !this._runFiles) return none;
    const target = this._resolve(imp.spec, path.dirname(abs), this._runFiles);
    if (!target) return none;
    const exported = this._escapeInfo(target, fileData).exports.get(imp.name);
    return exported ? this._escapeKinds(target, exported, fileData, seen) : unjudged;
  }

  // A DOM-inject hit is cleared when every reference to a tainted value on the
  // sink line sits inside a call to a function that escapes for the sink's
  // context. ignoreEscapeName: every `escape…(` call near the sink resolves
  // inside the repo, so the name alone must not suppress (the body decides).
  _domEscapeVerdict(hit, vars, abs, fileData) {
    const verdict = { cleared: false, ignoreEscapeName: false };
    if (hit.sink !== 'dom-inject') return verdict;
    const kindsOf = (n) => this._escapeKinds(abs, n, fileData).kinds;
    const named = [...String(hit.contextLines || '').matchAll(/(?<![\w$.])(escape[\w$]*)\s*\(/g)].map((m) => m[1]);
    verdict.ignoreEscapeName = named.length > 0 && named.every((n) => { const k = this._escapeKinds(abs, n, fileData); return k.inRepo && k.judged; });
    const above = String(hit.contextLines || '');
    const head = above.endsWith(hit.rawLine) ? above.slice(0, above.length - hit.rawLine.length) : '';
    const blanked = blankCalls(hit.rawLine, (name, before) => {
      const text = head.slice(-1600) + before;
      const kinds = kindsOf(name);
      // A function that escapes for no context never clears the hit (kindFits is false
      // for an empty set in every context): skip the per-call context scan of a long line.
      return kinds.size > 0 && kindFits(kinds, sinkContext(text, hit.rawLine), text);
    });
    const list = Array.from(vars);
    // Every tainted operand is judged: a request source left on the line (a
    // second operand next to the escaped one) keeps the hit.
    const left = list.some((v) => this._lineReferencesVar(blanked, v)) || TAINT_SOURCE_RES.some((re) => re.test(blanked));
    verdict.cleared = blanked !== hit.rawLine && list.length > 0 && !left;
    return verdict;
  }

  _hasSanitiser(rawLine, contextLines, sinkName, ignoreEscapeName = false) {
    // Strip comments BEFORE matching — a `// uses sql\`...\` here` doc
    // comment shouldn't falsely suppress a real injection finding.
    // At a SQL sink the table's sanitising calls were already judged
    // structurally (which name they cover); the generic `escape…(` pattern
    // must not let `escapeIdentifier(a)` vouch for a neighbouring `${b}`.
    const clean = sinkName === 'sql-query' ? (l) => blankSanitiserCalls(l) : (l) => l;
    const stripped = this._stripComments(clean(rawLine));
    const ctxStripped = (contextLines || '')
      .split(/\r?\n/)
      .map((l) => this._stripComments(clean(l)))
      .join('\n');
    let combined = ctxStripped + '\n' + stripped;
    if (ignoreEscapeName) combined = combined.replace(/(?<![\w$.])escape[\w$]*\s*\(/g, '0(');
    return SANITISE_RES.some((re) => re.test(combined));
  }

  _stripComments(line) {
    // Strip // line comments
    const idx = line.indexOf('//');
    return idx >= 0 ? line.slice(0, idx) : line;
  }

  _collectFiles(root) {
    return super._collectFiles(root, Array.from(JS_EXTS), Array.from(EXCLUDE_DIRS));
  }

  _resolve(spec, fromDir, fileSet) {
    return resolveRelativeFile(spec, fromDir, fileSet);
  }
}

module.exports = CrossFileTaintModule;
