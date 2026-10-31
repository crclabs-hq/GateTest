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
 *                     document.write(, insertAdjacentHTML(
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
 * Competitors:
 *   - Semgrep Pro has inter-procedural taint (enterprise, $20k+/yr).
 *     Misses cross-FILE propagation via module exports.
 *   - CodeQL does full data-flow (GitHub-only, complex query language,
 *     requires compiled artifact, 45-min CI jobs).
 *   - SonarQube has taint analysis for Java (not JS/TS cross-file).
 *   - Snyk Code does it in their cloud (not gate-native, SaaS).
 *   Nothing ships as a local, zero-dependency, gate-native
 *   cross-file taint scanner for JS/TS.
 */

'use strict';

const BaseModule = require('./base-module');
const fs = require('fs');
const path = require('path');
const { repoRelative } = require('../core/repo-path');
const { splitTopLevel } = require('../core/source-strip');
const { taintReachesSqlText, blankSanitised, blankSanitiserCalls, sanitisedKind, sqlStateBefore, slotAllows } = require('../core/sql-sanitizers');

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
  /\.trim\s*\(\s*\)|\.slice\s*\(|\.substring\s*\(/,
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
  /\bcreateHmac\s*\(|\btimingSafeEqual\s*\(|\bcreateHash\s*\(|verifySignature|verifyHmac|checkSignature/i,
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
// Hash-bound target (Tallrig email/tracking.ts:350, ccantynz/gatetest#17805):
//   const targetHash = await sha256Hex(targetUrl);
//   if (!looked.targetHash || !constantTimeEqual(looked.targetHash, targetHash)) return …;
//   return c.redirect(targetUrl, 302);
// The stored hash came from the DB row the token selects, so the target is the
// one the server stored; the guard must negate a constant-time compare and one
// of its arguments must be a hash computed from the redirect target.
const CONSTANT_TIME_GUARD_RE =
  /\bif\s*\([^&]*!\s*(?:await\s+)?(?:[\w$]+\s*\.\s*)*(?:constantTime\w*|timingSafe\w*|safeEqual\w*|secureCompare\w*)\s*\(([^()]*)\)/i;
const MEMBERSHIP_GUARD_RE = /\bif\s*\(\s*!\s*(?:await\s+)?[\w$.]+(?:\([^)]*\))?\.(?:includes|has)\s*\(\s*([\w$]+)\s*\)\s*\)/;
// Where the backward walk for the guard stops: the enclosing route
// registration or function head. `.catch(() => {` / `.then(` are not
// handler heads and do not stop it (tracking.ts has a fire-and-forget
// `.catch` between the guard and the redirect).
const HANDLER_HEAD_RE =
  /\.\s*(?:get|post|put|patch|delete|all|use|route|on|head|options)\s*\(|^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\b|^\s*(?:export\s+)?(?:const|let|var)\s+[\w$]+\s*=\s*(?:async\s+)?(?:\([^)]*\)|[\w$]+)\s*=>/;
const GUARD_WALK_LIMIT = 80;

// An argument that is the request itself (or a whole request part): a call handed
// one returns what the request made it.
const REQUEST_OBJECT_ARG_RE = /^(?:req|request|ctx|c|event)(?:\s*\.\s*(?:req|query|body|headers|params|searchParams|cookies))*$/;

const HASH_KEY_RE = /hash|token|sig|signature|digest|secret|mac/i;

const SQL_REASSIGN_RE = (v) => new RegExp(`(?<![\\w$.])${v}\\s*(?:\\*\\*|<<|>>>?|&&|\\|\\||\\?\\?|[-+*/%&|^])?=(?!=)`);
const SQL_DECL_RE = (v) => new RegExp(`\\b(?:const|let|var)\\s+${v}\\b`);

const SUPPRESS_TAINT_OK_RE = /\/\/\s*taint-ok\b/;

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

// ---------------------------------------------------------------------------
// Module
// ---------------------------------------------------------------------------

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
    const projectRoot = (config && config.projectRoot) || process.cwd();

    const files = this._collectFiles(projectRoot);
    if (files.length === 0) {
      result.addCheck('cross-file-taint:no-files', true, {
        severity: 'info',
        message: 'No JS/TS source files to scan',
      });
      return;
    }

    // Phase 1: build import graph and per-file analysis
    const fileData = new Map();  // absPath → { taintedExports, importedBindings, sinkHits }
    const importGraph = new Map(); // importer → Set<importee>

    for (const abs of files) {
      const data = this._analyseFile(abs, projectRoot, files);
      fileData.set(abs, data);
      importGraph.set(abs, data.importedFrom);
    }

    // Phase 2a: report local taint → local sink (same-file, direct path).
    // ssrf.js covers HTTP sinks; this module covers ALL sinks (eval, exec,
    // file-read, spawn, DOM-inject, path-join, redirect, sql-query).
    const findings = [];
    let totalSourcesFound = 0;
    let totalCrossHops = 0;

    for (const [abs, data] of fileData) {
      totalSourcesFound += data.localTaintedVars.size;

      const rel = repoRelative(projectRoot, abs);
      const isTest = this._isTestPath(rel);

      for (const hit of data.sinkHits) {
        if (SUPPRESS_TAINT_OK_RE.test(hit.rawLine)) continue;
        if (this._hasSanitiser(hit.rawLine, hit.contextLines, hit.sink)) continue;

        // Find which tainted var triggered this sink hit
        const triggerVar = Array.from(data.localTaintedVars).find(
          (v) => this._lineReferencesVar(hit.rawLine, v),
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

      // Phase 2b: cross-file — imported binding from a tainted-export file used at a sink here.
      for (const [importee, bindings] of data.importedBindings) {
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
            if (this._lineReferencesVar(hit.rawLine, binding)) {
              if (!this._hasSanitiser(hit.rawLine, hit.contextLines, hit.sink)) {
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

    result.addCheck('cross-file-taint:summary', true, {
      severity: 'info',
      message: `${files.length} file(s) scanned, ${totalSourcesFound} taint source(s), ${seen.size} taint path(s) found (${totalCrossHops} cross-file)`,
      fileCount: files.length,
      localSources: totalSourcesFound,
      crossFilePaths: seen.size,
      crossFileHops: totalCrossHops,
    });
  }

  // ---------------------------------------------------------------------------
  // Per-file analysis
  // ---------------------------------------------------------------------------

  _analyseFile(abs, projectRoot, allFiles) {
    const allFilesSet = new Set(allFiles);
    const data = {
      localTaintedVars: new Set(),  // vars tainted in THIS file
      taintedExports: new Set(),    // exported names that carry taint
      importedBindings: new Map(),  // importee absPath → Set<binding name>
      importedFrom: new Set(),      // which files this file imports
      sinkHits: [],                 // { line, rawLine, sink, contextLines }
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
    if (text.length > MAX_FILE_SIZE) return data;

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
    let blankedLine = '';
    let curRaw = '';
    const markTainted = (name, line) => {
      tainted.add(name);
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
            const t = part.trim().split(':')[0].trim(); // handle { id: userId }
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
        if (!sink.re.test(sinkSafeLine)) continue;
        if (sink.not && sink.not.test(sinkSafeLine)) continue;
        // GT-03 (#771): a redirect whose tainted value can only land in the
        // query string, or whose target was verified by a negated guard
        // earlier in the same handler, is not an open redirect.
        let paramOnlyRedirect = false;
        if (sink.name === 'redirect') {
          const allRefs = Array.from(tainted).filter((v) => this._lineReferencesVar(sinkSafeLine, v));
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
        for (const v of tainted) {
          if (isSql && this._sqlSafeHere(raw, sinkSafeLine, sink, v, sqlSafe.get(v))) continue;
          if (this._lineReferencesVar(sinkSafeLine, v)) {
            const contextLines = lines.slice(Math.max(0, i - 3), i + 1).join('\n');
            data.sinkHits.push({
              line: i + 1,
              rawLine: raw,
              sink: sink.name,
              contextLines,
              paramOnly: paramOnlyRedirect,
            });
            break; // one hit per line per sink type is enough
          }
        }
      }
    }

    data.localTaintedVars = tainted;
    data.lines = lines;
    data.paramTaintFunctions = this._analyseFunctionParamTaint(lines, masked);
    return data;
  }

  // ---------------------------------------------------------------------------
  // Function-parameter taint (own pass over the same masked lines) — finds
  // functions whose OWN parameter reaches a dangerous sink internally, e.g.
  // `function findOrderById(orderId) { ...conn.query(\`...${orderId}\`)... }`.
  // Consumed by phase 2c in run() to catch a caller in another file passing
  // a tainted argument into that parameter.
  // ---------------------------------------------------------------------------

  _analyseFunctionParamTaint(lines, masked) {
    const funcs = new Map();
    const FUNC_DEF_RE = /^\s*(?:export\s+)?(?:async\s+)?function\s+(\w+)\s*\(([^)]*)\)/;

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
        const m = FUNC_DEF_RE.exec(codeLine);
        if (!m) continue;
        const params = m[2]
          .split(',')
          .map((p) => p.trim().split(/[=:]/)[0].trim().replace(/^\.\.\./, ''))
          .filter((p) => /^[A-Za-z_$][\w$]*$/.test(p));
        if (params.length === 0) continue;
        const origin = new Map();
        params.forEach((p, idx) => origin.set(p, idx));
        activeFn = { name: m[1], hits: [], origin, paramNames: params };
        depth = 0;
        everOpened = false;
      }

      // Propagate parameter taint through simple reassignment:
      // const sql = `...${orderId}...` — 'sql' inherits orderId's origin index.
      const assign = TAINT_ASSIGN_RE.exec(codeLine);
      if (assign && /^\w+$/.test(assign[1]) && !activeFn.origin.has(assign[1])) {
        const rhs = assign[2] || '';
        for (const [name, idx] of activeFn.origin) {
          if (this._lineReferencesVar(rhs, name)) {
            activeFn.origin.set(assign[1], idx);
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
          if (!sink.re.test(codeLine)) continue;
          if (sink.not && sink.not.test(codeLine)) continue;
          if (sink.name === 'sql-query') {
            const refs = Array.from(activeFn.origin.keys()).filter((v) => this._lineReferencesVar(codeLine, v));
            if (refs.length > 0 && this._sqlTaintIsBound(raw, codeLine, sink, refs)) continue;
          }
          for (const [name, idx] of activeFn.origin) {
            if (!this._lineReferencesVar(codeLine, name)) continue;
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

      if (everOpened && depth <= 0) {
        if (activeFn.hits.length > 0) funcs.set(activeFn.name, activeFn.hits);
        activeFn = null;
      }
    }

    return funcs;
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
    const re = new RegExp(`(?<![\\w$.])${name}(?![\\w$])`, 'g');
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
    const re = new RegExp(`(?<![\\w$.])${varName}(?![\\w$])`);
    return re.test(line);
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
      if (!g) {
        if (this._hashBoundGuard(masked, j, line, varName, lineIdx)) return true;
        continue;
      }
      if (!this._lineReferencesVar(g[1], varName)) continue;
      // The guard has to leave the handler: `return`/`throw` on the guard
      // line itself or on one of the next two lines (the usual
      // `if (!ok) {\n  return res.status(400)…` layout).
      const body = [line, masked[j + 1] || '', masked[j + 2] || ''].join('\n');
      if (GUARD_EXIT_RE.test(body) && !this._reassignedBetween(masked, j + 1, lineIdx, varName)) return true;
    }
    return false;
  }

  // `name` is written (`=`, `+=`, `++`) on any of lines [from, to] (masked).
  _reassignedBetween(masked, from, to, name) {
    const w = `(?<![\\w$.])${name}`;
    const re = new RegExp(`${w}\\s*(?:\\*\\*|<<|>>>?|&&|\\|\\||\\?\\?|[-+*/%&|^])?=(?!=)|${w}\\s*(?:\\+\\+|--)|(?:\\+\\+|--)\\s*${name}(?![\\w$])`);
    for (let l = Math.max(0, from); l <= to && l < masked.length; l += 1) if (re.test(masked[l] || '')) return true;
    return false;
  }

  // Lines [from, to) (masked), starting at column `col` of the first: no `}`
  // closes a block that was open at the start, i.e. what is declared or
  // guarded at `from` is still in scope at `to`.
  _scopeStaysOpen(masked, from, col, to) {
    let depth = 0;
    for (let l = from; l < to && l < masked.length; l += 1) {
      const text = l === from ? (masked[l] || '').slice(col) : (masked[l] || '');
      for (const ch of text) {
        if (ch === '{') depth += 1;
        else if (ch === '}' && --depth < 0) return false;
      }
    }
    return true;
  }

  // `init` hashes exactly `target`: `sha256Hex(target)`, `hash(salt, target)`,
  // `createHash("sha256").update(target).digest("hex")`. A hash of part of the
  // target (`target.slice(0, 1)`) or of something else binds nothing.
  _isHashOf(init, target) {
    const e = init.trim().replace(/^await\s+/, '');
    if (new RegExp(`^createHash\\s*\\([^()]*\\)\\s*\\.\\s*update\\s*\\(\\s*${target}\\s*\\)`).test(e)) return true;
    const call = /^(?:[\w$]+\.)*[\w$]*(?:sha\d*|hash|digest|hmac)[\w$]*\s*\(/i.exec(e);
    if (!call) return false;
    const open = call[0].length - 1;
    let depth = 0;
    let close = -1;
    for (let k = open; k < e.length; k += 1) {
      if (e[k] === '(') depth += 1;
      else if (e[k] === ')' && --depth === 0) { close = k; break; }
    }
    if (close === -1) return false;
    return splitTopLevel(e.slice(open + 1, close), ',').some((a) => a.trim() === target);
  }

  // The OTHER side of the compare must be stored data: not request input, not
  // a value derived from the target or its hash, and, when it is a local, the
  // result of a lookup (`const looked = await lookupToken(...)`). A name this
  // handler never declares (a module constant, a parameter) is stored data
  // unless it is the request itself.
  _isStoredSide(masked, j, other, target, hashVar) {
    if (TAINT_SOURCE_RES.some((re) => re.test(other))) return false;
    const root = (/^[A-Za-z_$][\w$]*/.exec(other) || [])[0];
    if (!root || /^(?:req|request|ctx|c|event|body|query|params|headers)$/.test(root)) return false;
    if (this._lineReferencesVar(other, target) || this._lineReferencesVar(other, hashVar)) return false;
    const isProperty = /^[A-Za-z_$][\w$]*\s*(?:\.|\[)/.test(other);
    const decl = new RegExp(`\\b(const|let|var)\\s+(?:${root}\\b|\\{[^}]*\\b${root}\\b[^}]*\\})\\s*(?::[^=]+)?=\\s*(?:await\\s+)?([^;]*)`);
    for (let k = j - 1; k >= Math.max(0, j - GUARD_WALK_LIMIT); k -= 1) {
      if (HANDLER_HEAD_RE.test(masked[k] || '')) break;
      const d = decl.exec(masked[k] || '');
      if (!d) continue;
      const init = d[2].trim();
      // By data flow: only a PROPERTY of a query result is stored data (the
      // request merely selects the row). The call's own return value, or a
      // call handed the whole request, is whatever the request made it.
      if (!isProperty || d[1] !== 'const') return false;
      if (this._lineReferencesVar(init, target) || this._lineReferencesVar(init, hashVar)) return false;
      const call = /^((?:[\w$]+\.)*[\w$]*(?:lookup|find|get|fetch|load|select|read|query|retrieve|resolve)[\w$]*)\s*\(/i.exec(init);
      if (!call) return false;
      const open = call[0].length - 1;
      let depth = 0;
      let close = -1;
      for (let m = open; m < init.length; m += 1) {
        if (init[m] === '(') depth += 1;
        else if (init[m] === ')' && --depth === 0) { close = m; break; }
      }
      if (close === -1) return false;
      const args = splitTopLevel(init.slice(open + 1, close), ',').map((a) => a.trim());
      return !args.some((a) => this._lookupArgIsRequestControlled(masked, k, a))
        && this._rowUntouched(masked, k + 1, j, root);
    }
    return !this._reassignedBetween(masked, Math.max(0, j - GUARD_WALK_LIMIT), j, root);
  }

  // A lookup argument the request controls beyond choosing a row: the whole
  // request or a part of it (also behind ONE alias, `const q = req.query`), a
  // spread of either, or an object literal that puts a request value under a
  // hash/token/signature/digest key (the attacker filters on the hash field).
  // `{ id: req.query.id }` and a bare `req.query.id` only select.
  _lookupArgIsRequestControlled(masked, k, arg, aliasDepth = 1) {
    const a = arg.trim();
    const isRequestValue = (v) => TAINT_SOURCE_RES.some((re) => re.test(v)) || REQUEST_OBJECT_ARG_RE.test(v.trim());
    const resolve = (name) => {
      if (aliasDepth < 1) return null;
      const d = new RegExp(`\\b(?:const|let|var)\\s+${name}\\b\\s*(?::[^=]+)?=\\s*([^;]*)`);
      for (let l = k - 1; l >= Math.max(0, k - GUARD_WALK_LIMIT); l -= 1) {
        const m = d.exec(masked[l] || '');
        if (m) return m[1].trim();
        if (HANDLER_HEAD_RE.test(masked[l] || '')) break;
      }
      return null;
    };
    if (REQUEST_OBJECT_ARG_RE.test(a)) return true;
    if (a.startsWith('{')) {
      const inner = a.replace(/^\{/, '').replace(/\}$/, '');
      return splitTopLevel(inner, ',').some((entry) => {
        const e = entry.trim();
        if (!e) return false;
        if (e.startsWith('...')) return this._lookupArgIsRequestControlled(masked, k, e.slice(3), aliasDepth);
        const kv = /^([A-Za-z_$][\w$]*)\s*:\s*([\s\S]*)$/.exec(e);
        const key = kv ? kv[1] : e;
        const val = kv ? kv[2].trim() : e;
        if (!HASH_KEY_RE.test(key)) return false;
        const init = /^[A-Za-z_$][\w$]*$/.test(val) ? resolve(val) : null;
        return isRequestValue(val) || (init !== null && isRequestValue(init));
      });
    }
    if (/^[A-Za-z_$][\w$]*$/.test(a)) {
      const init = resolve(a);
      return init !== null && (REQUEST_OBJECT_ARG_RE.test(init) || (init.startsWith('{') && this._lookupArgIsRequestControlled(masked, k, init, aliasDepth - 1)));
    }
    return false;
  }

  // `row` (a const holding a query result) is only ever READ between its
  // lookup and the compare: no write to it or its properties, no spread, no
  // alias, and it is never handed to a function (a mutator) as a bare value.
  _rowUntouched(masked, from, to, root) {
    const w = `(?<![\\w$.])${root}(?![\\w$])`;
    const write = new RegExp(`${w}\\s*(?:\\.\\s*[\\w$]+|\\[[^\\]]*\\])*\\s*(?:\\*\\*|<<|>>>?|&&|\\|\\||\\?\\?|[-+*/%&|^])?=(?!=)|${w}[^;]*(?:\\+\\+|--)|delete\\s+${root}\\b|\\.\\.\\.\\s*${root}\\b`);
    const bare = new RegExp(`${w}(?!\\s*(?:\\?\\.|\\.|\\[))`);
    for (let l = Math.max(0, from); l < to && l < masked.length; l += 1) {
      const text = masked[l] || '';
      if (!new RegExp(`${w}|\\.\\.\\.\\s*${root}\\b`).test(text)) continue;
      // Existence tests (`if (!row)`, `row == null`) read nothing out of it.
      const tested = text
        .replace(new RegExp(`!\\s*${root}\\b(?!\\s*[.\\[(])`, 'g'), ' ')
        .replace(new RegExp(`\\b(?:if|while)\\s*\\(\\s*${root}\\s*\\)`, 'g'), ' ')
        .replace(new RegExp(`${w}\\s*(?:===?|!==?)\\s*(?:null|undefined)\\b`, 'g'), ' ');
      if (write.test(text) || bare.test(tested)) return false;
    }
    return !this._reassignedBetween(masked, from, to, root);
  }

  // `if (… || !constantTimeEqual(stored, H)) return` where `H` was computed
  // from `varName` above the guard in the same handler. Both arguments must be
  // different values (comparing a hash with itself proves nothing), and the
  // guard leaves the handler. Control pair: tests/cross-file-taint-sanitizers.test.js.
  _hashBoundGuard(masked, j, line, varName, sinkIdx) {
    const g = CONSTANT_TIME_GUARD_RE.exec(line);
    if (!g || line.includes('&&')) return false;
    const args = splitTopLevel(g[1], ',').map((a) => a.trim());
    if (args.length !== 2 || args[0] === args[1]) return false;
    if (!GUARD_EXIT_RE.test([line, masked[j + 1] || '', masked[j + 2] || ''].join('\n'))) return false;
    if (!this._scopeStaysOpen(masked, j, 0, sinkIdx)) return false;
    const floor = Math.max(0, j - GUARD_WALK_LIMIT);
    for (const [hi, oi] of [[0, 1], [1, 0]]) {
      const h = args[hi];
      if (!/^[A-Za-z_$][\w$]*$/.test(h)) continue;
      const decl = new RegExp(`\\b(?:const|let|var)\\s+${h}\\b[^=]*=\\s*(?:await\\s+)?([^;]*)`);
      for (let k = j - 1; k >= floor; k -= 1) {
        if (HANDLER_HEAD_RE.test(masked[k] || '')) break;
        const d = decl.exec(masked[k] || '');
        if (!d) continue;
        if (this._isHashOf(d[1], varName)
          && this._scopeStaysOpen(masked, k, d.index, sinkIdx)
          && !this._reassignedBetween(masked, k + 1, sinkIdx, varName)
          && !this._reassignedBetween(masked, k + 1, j, h)
          && this._isStoredSide(masked, j, args[oi], varName, h)) return true;
        break;
      }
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

  _hasSanitiser(rawLine, contextLines, sinkName) {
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
    const combined = ctxStripped + '\n' + stripped;
    return SANITISE_RES.some((re) => re.test(combined));
  }

  _stripComments(line) {
    // Strip // line comments
    const idx = line.indexOf('//');
    return idx >= 0 ? line.slice(0, idx) : line;
  }

  _collectFiles(root) {
    const out = [];
    const walk = (dir) => {
      let entries;
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        if (EXCLUDE_DIRS.has(e.name)) continue;
        if (e.name.startsWith('.') && e.name !== '.') continue;
        const full = path.join(dir, e.name);
        if (e.isDirectory()) {
          walk(full);
        } else if (e.isFile() && JS_EXTS.has(path.extname(e.name).toLowerCase())) {
          out.push(full);
        }
      }
    };
    walk(root);
    // Same size ceiling as BaseModule._collectFiles (one definition).
    return this._sizeLimits(root).filter(out, root);
  }

  _resolve(spec, fromDir, fileSet) {
    const exts = ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts'];
    const base = path.resolve(fromDir, spec);

    // Try exact
    if (fileSet.has(base)) return base;

    // Try adding extensions
    for (const ext of exts) {
      const candidate = base + ext;
      if (fileSet.has(candidate)) return candidate;
    }

    // Try index file
    for (const ext of exts) {
      const candidate = path.join(base, `index${ext}`);
      if (fileSet.has(candidate)) return candidate;
    }

    return null;
  }
}

module.exports = CrossFileTaintModule;
