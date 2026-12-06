/**
 * N+1 Query Module — database queries inside loops.
 *
 * The N+1 query is the single most common performance bug in every
 * backend codebase we've scanned. Fetch a list of 100 users, then
 * iterate and load each user's orders with a separate query = 101
 * round-trips. Fine on 100 users in staging, catastrophic on 10k
 * users in prod. ORMs make this worse because the `await
 * user.orders` syntax hides the SQL completely.
 *
 * Every competitor either:
 *   a) Profiles at runtime (New Relic, Datadog) — too late, already
 *      in prod.
 *   b) Ships an ORM-specific linter (e.g. prisma-lint-find-many) —
 *      catches one ORM, misses the rest.
 *
 * We scan source statically, ORM-agnostic, zero-dep. Catches every
 * major ORM surface + raw SQL driver calls.
 *
 * Approach (line-heuristic, no AST):
 *
 *   1. Walk JS/TS files. For each file, find the start and end of
 *      every loop block (simple brace-matching, string-aware).
 *   2. Inside each loop body, look for a line that both:
 *        a) uses `await` (or a `.then(` chain), AND
 *        b) calls a known query-shaped method.
 *   3. Flag each occurrence with the loop's start line too.
 *
 * Query-shaped methods recognised:
 *
 *   Prisma:    `prisma.<model>.(findUnique|findMany|findFirst|create|update|delete|upsert|count)(`
 *   Sequelize: `<Model>.(findOne|findAll|findByPk|create|update|destroy|count)(`
 *              `sequelize.query(`
 *   TypeORM:   `<repo>.(findOne|findOneBy|find|save|remove|update|count)(`
 *              `getRepository(`, `.manager.(save|remove|find)(`
 *   Mongoose:  `<Model>.(findOne|find|create|updateOne|updateMany|deleteOne|deleteMany|countDocuments|aggregate)(`
 *   Knex:      `knex(`, `db(`, `.where(...).first()`, `.where(...).select()`
 *   node-pg:   `client.query(`, `pool.query(`, `db.query(`
 *   MySQL:     `connection.execute(`, `connection.query(`, `pool.execute(`
 *   Drizzle:   `db.select().from(`, `db.insert(`, `db.update(`, `db.delete(`
 *   Generic:   `db.<anything>(`, `orm.<anything>(`, `repo.<anything>(`
 *
 * Rules:
 *
 *   error:   A query-shaped `await` occurs inside a `for`, `while`,
 *            `do...while`, `for..of`, `for..in`, `.map(`, `.forEach(`,
 *            `.filter(`, `.reduce(`, `.some(`, `.every(` loop body.
 *            Severity error because the runtime cost is linear in
 *            the input size and usually hits prod exactly when it
 *            hurts.
 *            (rule: `n-plus-one:query-in-loop:<rel>:<line>`)
 *
 *   info:    Loop body uses `await Promise.all(...)` over an array
 *            .map that itself contains a query — this is the fix
 *            shape, recorded for dashboard confidence.
 *            (rule: `n-plus-one:batched-ok:<rel>:<line>`)
 *
 * TODO(gluecron): Once Gluecron ships a first-party ORM, add its
 * method signatures to the query-method table.
 */

const { safeReadTextFile, resolveProjectRoot, ensureResult, recordFileNotChecked } = require('../core/module-file-guard');
const { repoRelative } = require('../core/repo-path');
const BaseModule = require('./base-module');
const { reasonedMarkerAt } = require('../core/inline-markers');
const { HARNESS_DIR_RE } = require('../core/scan-scope');
const { buildFileIndex } = require('./n-plus-one/loop-state');
const { analyseLoop, argsAreSafe, PAGE_MARK_RE, pageSizeExprs, literalAbove1, advances, endsOnBatch, resultVarOf, setBasedBatchArg, TAKES_ELEMENT_RE, loopVars, writesRowData, isIsolatedTransactionLoop } = require('./n-plus-one/loop-analysis');

// Excludes beyond BaseModule._collectFiles' defaults (KI #104).
const EXTRA_EXCLUDES = ['.terraform'];

const SOURCE_EXTS = ['.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx', '.mts', '.cts'];

// Regexes that, when they match a line INSIDE a loop, signal a
// potential N+1. Any of these matching is sufficient.
const QUERY_METHOD_RES = [
  // Prisma — `prisma.user.findMany(...)`, `prisma.$queryRaw(...)`
  /\bprisma\.[A-Za-z_$][\w$]*\.(?:findUnique|findFirst|findMany|create|update|updateMany|upsert|delete|deleteMany|count|aggregate|groupBy)\s*\(/,
  /\bprisma\.\$(?:queryRaw|executeRaw|queryRawUnsafe|executeRawUnsafe)\s*[`(]/,
  // Sequelize / TypeORM / Mongoose — `Model.findOne(...)` with capitalised identifier
  /\b[A-Z][\w$]*\.(?:findOne|findAll|findByPk|findOneBy|find|create|update|updateOne|updateMany|destroy|deleteOne|deleteMany|remove|save|count|countDocuments|aggregate)\s*\(/,
  // TypeORM repository / Sequelize sequelize.query
  /\bsequelize\.query\s*\(/,
  /\bgetRepository\s*\(/,
  /\.manager\.(?:save|remove|find|findOne|update|delete|count)\s*\(/,
  /\brepo(?:sitory)?\.(?:findOne|findOneBy|find|save|remove|update|count|delete)\s*\(/,
  // Raw drivers — client/pool/db/connection
  /\b(?:client|pool|db|connection|conn)\.(?:query|execute|prepare|run|get|all|each)\s*[`(]/,
  // Knex — typical `knex('table').where(...).first()` or `db('table').select()`
  /\bknex\s*\(/,
  knexTableCall, // `db('table').where(...)` — table name read from the raw line, see below
  // Drizzle — `db.select().from(users)`, `db.insert(users)`, etc.
  /\bdb\.(?:select|insert|update|delete)\s*\(/,
  // Generic ORM-ish
  /\borm\.[A-Za-z_$][\w$]*\s*\(/,
];

// The raw-driver shape above (`client.query(`, `connection.execute(`…) is
// the only one whose ARGUMENT decides whether the loop is an N+1. Measured
// on prisma/prisma @ HEAD (2026-09-05): 25 `query-in-loop` findings, 6 of
// them blocking, and not one a per-row lookup —
//   for (let i = 0; i < count; i++) await client.query(`CREATE DATABASE prisma_rec_${i}`)
//   while (…) { try { await client.query('SELECT 1'); break; } catch … }   (wait-for-db)
//   for (const statement of setupSql) await connection.query(statement)
// DDL, session control and `SELECT 1` cannot be batched into one query —
// there is no "collect the ids first" for CREATE DATABASE — so those are
// not reported. An OPAQUE statement (`query(statement)`, `query(step.sql,
// params)`) is a statement LIST being replayed far more often than a
// per-row lookup, but the line cannot tell, so it is reported as a warning
// that says so (Doctrine §1: three states, and the third is printed).
const RAW_DRIVER_RE = /\b(?:client|pool|db|connection|conn)\.(?:query|execute|prepare|run|get|all|each)\s*[`(]/;
const NOT_N_PLUS_ONE_SQL_RE = /^\s*(?:CREATE|DROP|ALTER|TRUNCATE|GRANT|REVOKE|SET|RESET|BEGIN|START|COMMIT|ROLLBACK|SAVEPOINT|RELEASE|VACUUM|ANALYZE|ANALYSE|USE|PRAGMA|LOCK|UNLOCK|COMMENT|SELECT\s+1\b)/i;
const CALLBACK_ARG_RE = /^\(\s*(?:async\s+)?(?:function\b|\([^)]*\)\s*(?::[^=]+)?=>|[A-Za-z_$][\w$]*\s*=>)/;
const OPAQUE_STATEMENT_RE =/^\s*[A-Za-z_$][\w$]*(?:\s*[.?]\s*[A-Za-z_$][\w$]*|\s*!)*\s*[,)]/;

// Loop-opening patterns. Each entry: regex + hint about whether it's
// a "block-form" loop (needs brace matching) or a "callback-form"
// loop (the callback's body is the loop body).
const LOOP_OPENERS = [
  // Block-form: `for (...)`, `while (...)`, `do {`
  { re: /\bfor\s*(?:await\s*)?\(/, kind: 'block' },
  { re: /\bwhile\s*\(/, kind: 'block' },
  { re: /\bdo\s*\{/, kind: 'block' },
  // Callback-form: `.map(`, `.forEach(`, `.filter(`, `.reduce(`,
  // `.some(`, `.every(`, `.flatMap(`
  { re: /\.(?:map|forEach|filter|reduce|some|every|flatMap)\s*\(/, kind: 'callback' },
  // Function boundaries that DEFER their body (a test registration, a
  // declaration): a query inside one is not run once per iteration of a loop
  // that merely encloses it lexically. Not loops themselves.
  { re: /(?<![.\w$])(?:describe|it|test|before(?:Each|All)|after(?:Each|All))(?:\.\w+)*\s*\(/, kind: 'barrier' },
  { re: /\bfunction\s*\*?\s*[\w$]+\s*\(/, kind: 'barrier-fn' },
];

// Every deciding regex runs on the MASKED line (BaseModule._maskedLines:
// string, regex and comment content blanked, offsets preserved). The raw
// line is read only for text that lives inside quotes: a knex table name,
// and the SQL literal handed to a raw driver.
const KNEX_TABLE_RE = /\bdb\s*\(\s*(['"`]) *\1\s*\)\s*\.(?:where|select|first|insert|update|del|count|returning)/;

// `db('users').where(...)`: the call shape on the masked line, the table
// name — one word between the quotes — on the raw one at the same offset.
function knexTableCall(code, line) {
  const m = KNEX_TABLE_RE.exec(code);
  if (!m) return null;
  const open = m.index + m[0].search(/['"`]/) + 1;
  return /^[\w]+['"`]/.test(line.slice(open)) ? m : null;
}

// The statement a query line belongs to, read RAW (the SQL literal is inside
// quotes): from this line to the first `;`, at most five lines.
function statementText(lines, i) {
  const out = [];
  for (let k = i; k < lines.length && k < i + 5; k += 1) {
    out.push(lines[k]);
    if (lines[k].includes(';')) break;
  }
  return out.join('\n');
}

// One SET-BASED statement per pass: a bulk `.values(list)` insert,
// `inArray(...)`, `= ANY($1)`, `IN (...)` / `whereIn(...)`. Narrow on
// purpose: a per-row `WHERE id = $1` has none of these.
function isSetBasedStatement(lines, i) {
  const text = statementText(lines, i);
  return /\binArray\s*\(|=\s*ANY\s*\(|\bwhereIn\s*\(|\bIN\s*\(|\.values\s*\(\s*[\w$.]+(?:\.slice\([^)]*\))?\s*\)/i.test(text);
}

// What the loop's OWN iterable expression says about how many times it runs.
// 'bounded' only on evidence in that expression: a literal array, a literal
// object's keys, or a literal `.limit(N)` / `.slice(0, N)` / `.take(N)` with
// N <= 100. 'unknown' keeps today's blocking verdict. Request-scaled sources
// (`req.body`, `params`, `query`) are never bounded by where the file lives.
const BOUND_MAX = 100;
const REQUEST_SCALED_RE = /\b(?:req|request|ctx|c)\s*\.\s*(?:body|params|query|json|req)\b|\b(?:body|params|searchParams)\b/;
function loopIterable(masked, loop) {
  const header = masked.slice(loop.headerStart, loop.start + 1).join('\n');
  const forOf = /\bfor\s*(?:await\s*)?\(\s*(?:const|let|var)\s+[^;]*?\s+(?:of|in)\s+/.exec(header);
  if (forOf) {
    let depth = 1;
    let at = forOf.index + forOf[0].length;
    const from = at;
    for (; at < header.length && depth > 0; at += 1) {
      if (header[at] === '(') depth += 1;
      else if (header[at] === ')') depth -= 1;
    }
    return header.slice(from, at - 1);
  }
  const cb = /\.(?:map|forEach|filter|reduce|some|every|flatMap)\s*\(/.exec(header);
  if (!cb) return null;
  const before = header.slice(0, cb.index);
  if (before.trim()) return before;
  const prior = masked.slice(Math.max(0, loop.headerStart - 4), loop.headerStart).join('\n');
  return prior.slice(prior.lastIndexOf(';') + 1);
}
function iterableEvidence(masked, loop, rel) {
  const it = loopIterable(masked, loop);
  // A loop with no iterable (while, for(;;), do) has no evidence of a bound.
  if (it == null) return 'unknown';
  if (REQUEST_SCALED_RE.test(it)) return 'unknown';
  // A spread pulls in a collection of unknown size, array or object alike.
  if (/\.\.\./.test(it)) return 'unknown';
  // The limit must be on the FINAL expression, not somewhere in the chain.
  const lim = /\.(?:limit|take)\s*\(\s*(\d+)\s*\)[\s)]*$|\.slice\s*\(\s*0\s*,\s*(\d+)\s*\)[\s)]*$/.exec(it);
  if (lim && Number(lim[1] || lim[2]) <= BOUND_MAX) return 'bounded';
  if (/^\s*\(?\s*\[/.test(it) && /\]\s*\)?\s*$/.test(it)) return 'bounded';
  if (/^\s*Object\.(?:keys|values|entries)\s*\(\s*\{[^]*\}\s*\)\s*$/.test(it)) return 'bounded';
  if (/^scripts\//.test(rel.replace(/\\/g, '/'))) return 'bounded';
  return 'unknown';
}
// Bounded only if EVERY enclosing loop is: one unknown or unbounded ancestor
// (a pagination `while`, a loop over all users) keeps the verdict blocking.
function allLoopsBounded(ranges, lineIdx, masked, rel) {
  const loops = ranges.filter((r) => !r.barrier && r.start < lineIdx && lineIdx <= r.end);
  return loops.length > 0 && loops.every((r) => iterableEvidence(masked, r, rel) === 'bounded');
}

// ---- Holdout shapes (20 public repos never seen, 2026-11-23: 98 blocking, 0 judged true) ----
// Every exemption below is PROVEN from the code around the query, never from a keyword alone,
// and a shape that is per-item (the query reads a value taken from an element of a collection)
// is never exempted: that is the N+1.

const wordRe = (v) => new RegExp(`(?<![\\w$.])${v.replace(/[$.?]/g, '\\$&')}(?![\\w$])`);

// ---- Offline files (seed, migration, one-shot script) -------------------------------------
// Such a file runs once, in one process, against one database. It is offline only when NOTHING
// says a request reaches it: (1) the offline directory (or a seed-named stem inside a
// database-tooling directory) sits at a CONVENTIONAL root, i.e. the path before it is empty, a
// workspace root + package (`apps/web`, `packages/billing/src`), or a database-tooling
// directory (`db/migrate`, `prisma/migrations`); (2) no segment before it names a request path
// (`api`, `app`, `pages`, `routes`, `controllers`, `handlers`, `server`, …); (3) the file exports no
// HTTP handler shape. Whole path SEGMENTS, never substrings (`seeded-users`, `reseed`).
const OFFLINE_SEGMENT_RE = /^(?:seeds?|seeders?|migrations?|migrate|scripts|[a-z0-9_]+[-_]migrations?|[a-z0-9_]+[-_]seeds?)$/i;
const OFFLINE_STEM_RE = /^(?:seeds?|seeders?|migrate|[\w.-]*[-_.](?:seed|seeds|migrate))(?:[-_.][\w.-]*)?$/i;
const DB_TOOLING_SEGMENT_RE = /^(?:prisma|db|database|databases|drizzle|knex|sequelize|typeorm|mongo|mongoose|sql)$/i;
const REQUEST_SEGMENT_RE = /^(?:api|apis|app|pages|routes?|router|controllers?|handlers?|server|servers|actions|endpoints?|trpc|graphql|functions|lambda|views|middleware)$/i;
const WORKSPACE_ROOT_RE = /^(?:apps|packages|services|libs|modules|projects)$/i;
const HTTP_HANDLER_RE = new RegExp([
  // Next / Remix / Nitro / Lambda entry points
  String.raw`\bexport\s+(?:async\s+)?function\s+(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS|handler|loader|action)\b`,
  String.raw`\bexport\s+(?:const|let)\s+(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS|handler|loader|action)\b`,
  String.raw`\bexport\s+default\s+(?:async\s+)?(?:function\b[^(]*)?\(\s*(?:req|request|_req|event|ctx|c)\b`,
  String.raw`\bexport\s+default\s+(?:defineEventHandler|eventHandler|defineHandler)\b`,
  String.raw`\b(?:defineEventHandler|eventHandler)\s*\(`,
  String.raw`\b(?:NextRequest|NextApiRequest|NextApiResponse)\b`,
  String.raw`\b(?:module\.)?exports\.handler\b`,
  String.raw`\bmodule\.exports\s*=\s*(?:async\s+)?(?:function\b[^(]*)?\(\s*(?:req|request|_req|event|ctx|c)\b`,
  String.raw`\bmodule\.exports\s*=\s*(?:app|router|server|handler|api)\b`,
  // Hono / Elysia / Workers apps: the app object is the export, `app.on(...)` / `app.fetch` its routes
  String.raw`\bexport\s+default\s+(?:app|router|server|api|handler)\b`,
  String.raw`\bexport\s+default\s*\{[^}]*\bfetch\b`,
  String.raw`\b(?:app|router|server|fastify|api|hono)\s*\.\s*(?:on|fetch|request|mount|basePath)\s*\(`,
  String.raw`\bnew\s+(?:Hono|Elysia|Koa)\s*\(|\bexpress\s*\(\s*\)`,
  // express / fastify / hono / koa / elysia route calls: any receiver, a string path first
  String.raw`\.\s*(?:get|post|put|patch|delete|all|route|use)\s*\(\s*['"\`/]`,
  String.raw`\b(?:router|app|server|fastify|api)\s*\.\s*(?:get|post|put|patch|delete|use|all|route)\s*\(`,
  // sockets and servers
  String.raw`\bio\s*\.\s*on\s*\(\s*['"\`]connection['"\`]`,
  String.raw`\bcreateServer\s*\(`,
  String.raw`\.\s*listen\s*\(`,
].join('|'));
function conventionalPrefix(prefix) {
  if (prefix.length === 0) return true;
  if (prefix.some((seg) => REQUEST_SEGMENT_RE.test(seg))) return false;
  if (prefix.length === 1 && DB_TOOLING_SEGMENT_RE.test(prefix[0])) return true;
  if (WORKSPACE_ROOT_RE.test(prefix[0])) return prefix.slice(2).every((seg) => seg === 'src');
  return false;
}
function isOfflinePath(rel, content) {
  const parts = rel.replace(/\\/g, '/').split('/');
  const dirs = parts.slice(0, -1);
  const stem = parts[parts.length - 1].replace(/\.[^.]+$/, '');
  let at = dirs.findIndex((seg) => OFFLINE_SEGMENT_RE.test(seg));
  if (at < 0 && OFFLINE_STEM_RE.test(stem)) at = dirs.findIndex((seg) => DB_TOOLING_SEGMENT_RE.test(seg));
  if (at < 0 && OFFLINE_STEM_RE.test(stem) && dirs.length === 0) at = 0;
  if (at < 0) return false;
  // A file named `route` / `page` / `handler` is a framework entry point, whatever its directory says.
  if (/^(?:route|page|handler|handlers|controller)$/i.test(stem)) return false;
  return conventionalPrefix(dirs.slice(0, at)) && !HTTP_HANDLER_RE.test(content || '');
}

// The text of the STATEMENT CHAIN the call whose `(` is at `open` belongs to: that call and every call chained
// after it (`db.select().from(t).where(eq(t.id, j.id)).limit(5)`), balanced on the MASKED lines (so a paren in a
// string cannot unbalance it) but read from the RAW ones (a `${x.id}` in a template, a SQL literal). The chain
// ends at the first `;`, `,` or unmatched closer at depth 0, or at a line that does not continue with `.`.
// At most 60 lines. Every exemption judges this text, never only the first call's parentheses.
function callText(masked, lines, line, open) {
  let depth = 0;
  let out = '';
  for (let i = line; i < masked.length && i < line + 60; i += 1) {
    const text = masked[i];
    const raw = lines[i] || '';
    for (let j = i === line ? open : 0; j < text.length; j += 1) {
      const ch = text[j];
      if (depth === 0 && j > (i === line ? open : -1) && /[;,)}\]]/.test(ch)) return out;
      out += raw[j] === undefined ? ch : raw[j];
      if ('([{'.includes(ch)) depth += 1;
      else if (')]}'.includes(ch)) depth -= 1;
    }
    out += '\n';
    const next = masked.slice(i + 1, i + 4).find((l) => l.trim());
    if (depth === 0 && !/^\s*(?:\?\.|\.(?!\.))/.test(next || '')) return out;
  }
  return out;
}

const SHAPE_NOTE = {
  offline: ' (a seed, migration or one-shot script at a conventional root that exports no request handler: it runs once, offline — warning)',
  parentWalk: ' (walks a parent chain, one query per level of the tree — warning; a recursive query would make it one)',
  poll: ' (a timed polling loop: one query per cycle, paced by its delay — warning)',
  rowWrite: ' (an update/upsert whose values come from the row: there is no single statement for N different values — warning)',
  isolatedTx: ' (query sits inside a per-iteration transaction callback opened in the loop: each entity keeps its own rollback boundary — warning)',
};

class NPlusOneModule extends BaseModule {
  constructor() {
    super(
      'nPlusOne',
      'N+1 query detector — database calls inside loops across Prisma, Sequelize, TypeORM, Mongoose, Knex, Drizzle, node-pg, MySQL',
    );
  }

  async run(result, config) {
    result = ensureResult(result);
    const projectRoot = resolveProjectRoot(config);
    // Shared walk replaced a private readdir sweep so --diff scans shrink the file set (KI #104).
    const files = this._collectFiles(projectRoot, SOURCE_EXTS, EXTRA_EXCLUDES);

    if (files.length === 0) {
      result.addCheck('n-plus-one:no-files', true, { severity: 'info', message: 'No JS/TS source files found — skipping' });
      return;
    }

    result.addCheck('n-plus-one:scanning', true, { severity: 'info', message: `Scanning ${files.length} JS/TS file(s)` });

    let issues = 0;
    let anyNotChecked = false;
    const tracked = { addCheck: (name, passed, meta) => { if (meta && meta.notChecked) anyNotChecked = true; return result.addCheck(name, passed, meta); } };
    for (const file of files) issues += this._scanFile(file, projectRoot, tracked);

    result.addCheck('n-plus-one:summary', true, { severity: 'info', ...(anyNotChecked ? { notChecked: true } : {}), message: `N+1 scan: ${files.length} file(s), ${issues} issue(s)` });
  }

  _scanFile(file, projectRoot, result) {
    const rel = repoRelative(projectRoot, file);
    const read = safeReadTextFile(file);
    if (!read.ok) { recordFileNotChecked(result, 'n-plus-one', rel, read); return 0; }
    try { return this._scanContent(read.content, file, rel, result); } catch (err) { recordFileNotChecked(result, 'n-plus-one', rel, err); return 0; }
  }

  _scanContent(content, file, rel, result) {
    const lines = content.split(/\r?\n/);
    const masked = this._maskedLines(content);
    let issues = 0;
    const loopInfos = new Map();
    let fileIndex = null;
    const fileCtx = { index: () => fileIndex || (fileIndex = buildFileIndex(masked)) }; // once per file, on first use

    // Build a depth-map: for each character index, how many braces
    // deep inside a loop we are. This lets us ask "is line N inside a
    // loop?" without parsing.
    const loopRanges = this._findLoopRanges(masked, this._isTestPath(rel));

    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];      // raw: the SQL literal, the knex table name
      const code = masked[i] || ''; // masked: every pattern match
      if (!code.trim()) continue;

      // Must be an awaited/chained call (to keep false-positive rate
      // low — synchronous reads of in-memory data aren't N+1).
      const hasAwait = /\bawait\b/.test(code);
      const hasThen = /\.(?:then|catch|finally)\s*\(/.test(code);
      if (!hasAwait && !hasThen) continue;

      const loop = this._enclosingLoop(loopRanges, i, masked);
      if (loop == null) continue;
      const loopStart = loop.start;

      // Check against every query method regex. A call that is itself "not an
      // N+1" (a task-pool wrapper whose argument is a callback, a DDL literal)
      // clears ITSELF only: its text is blanked and the rest of the line is
      // searched again, so `pool.run(async () => db.query(sql))` is judged on
      // the `db.query` inside the callback (review of #6803).
      const found = this._firstJudgedQuery(code, line);
      if (!found) continue;
      const { matched, argKind, end } = found;
      const opaque = argKind === 'opaque';

      // Is this a batched fix shape? `await Promise.all(list.map(...))`
      // — the inner `.map()` creates an array of promises; the DB
      // call happens once per array element in parallel, which is
      // *not* an N+1 in the round-trips-per-request sense.
      // Heuristic: if the enclosing loop opener is a `.map(` and the
      // enclosing context is `Promise.all(` (look up a few lines),
      // classify as batched-ok.
      const enclosingLoop = masked[loopStart] || '';
      const isMap = /\.map\s*\(/.test(enclosingLoop);
      // The statement the `.map(` opens: text since the last `;` in the few lines above (comment
      // lines are blank once masked), so a comment between `Promise.all(` and `.map(` does not hide it.
      const precedingWindow = masked.slice(Math.max(0, loopStart - 5), loopStart + 1).join('\n');
      const sameStatement = precedingWindow.slice(precedingWindow.lastIndexOf(';') + 1);
      // `const jobs = rows.map(async …);` then `await Promise.all(jobs)` after the loop is the same shape.
      const mapVar = /\b(?:const|let|var)\s+([\w$]+)\s*=\s*[^;]*\.map\s*\(/.exec(sameStatement);
      const awaitedAfter = mapVar && new RegExp(`\\bPromise\\.(?:all|allSettled)\\s*\\(\\s*${mapVar[1].replace(/\$/g, '\\$')}\\b`)
        .test(masked.slice(loop.end, loop.end + 6).join('\n'));
      const isBatched = isMap && (/\bPromise\.(?:all|allSettled)\s*\(/.test(sameStatement) || Boolean(awaitedAfter));

      if (isBatched) {
        result.addCheck(`n-plus-one:batched-ok:${rel}:${i + 1}`, true, {
          severity: 'info',
          file: rel,
          line: i + 1,
          loopStart: loop.headerStart + 1,
          message: `${rel}:${i + 1} query inside \`Promise.all(arr.map(...))\` — batched-parallel, not an N+1`,
        });
        continue;
      }

      // The loop's own header says how many round trips it can make.
      // Over chunks (`i += CHUNK`, `chunk(rows, N)`) it IS the batching
      // fix; over a literal bound (`attempt < 5`) it is a retry, a constant
      // number of queries. Neither grows with the data (Gluecron deps.ts,
      // symbols.ts, ledger-import.ts, gists.tsx, 2026-10-03).
      const header = masked.slice(Math.max(0, loop.headerStart - 1), loopStart + 1).join('\n');
      const setBased = isSetBasedStatement(lines, i);
      const chunked = /\+=\s*[\w.]*(?:CHUNK|BATCH|chunk|batch|Chunk|Batch|PAGE_SIZE|pageSize)\w*/.test(header)
        || (/\+=\s*\d{2,}\s*\)/.test(header) && (setBased || /\.slice\s*\(/.test(statementText(lines, i))))
        || (setBased && /\bfor\s*\(\s*(?:const|let|var)\s+[\w$]+\s+of\s+[\w$.]*(?:chunks|batches|slices|pages)\s*\)/i.test(header))
        || (setBased && /\b(?:while|do)\b/.test(header) && /\blimit\b/i.test(statementText(lines, i)))
        || /\bfor\s*\(\s*(?:const|let|var)\s+[\w$]+\s+of\s+(?:await\s+)?(?:[\w$.]+\.)?(?:chunk|chunks|chunked|batches|inChunks|chunkArray)\s*\(/.test(header);
      // Per-loop facts, computed once and reused by every query in the loop (Doctrine 14).
      const info = this._loopInfo(loopInfos, loop, loopRanges, masked, lines, rel, fileCtx);
      const { aloneInLoops, iterable, analysis } = info;
      const ownCall = masked[i][end - 1] === '(' ? callText(masked, lines, i, end - 1) : this._templateText(lines, i);
      const perItem = !argsAreSafe(analysis, ownCall);
      const bounded = info.retry && aloneInLoops && argsAreSafe(analysis, ownCall, false);
      // A paging loop, proven by structure (see the block above `advances`): the loop IS the batching.
      let paged = false;
      if (iterable == null && aloneInLoops && !perItem) {
        const sizes = pageSizeExprs(ownCall);
        const sizeProven = sizes.length > 0 && sizes.every((e) => literalAbove1(e, analysis, content));
        const pageFetch = PAGE_MARK_RE.test(ownCall) && sizeProven
          && (advances(ownCall, analysis) || endsOnBatch(resultVarOf(masked, i), masked, loop));
        const setOfBatch = setBasedBatchArg(ownCall).some((n) => analysis.batch.has(n));
        paged = pageFetch || setOfBatch;
      }
      if (chunked || bounded || paged) {
        result.addCheck(`n-plus-one:batched-ok:${rel}:${i + 1}`, true, {
          severity: 'info',
          file: rel,
          line: i + 1,
          loopStart: loop.headerStart + 1,
          message: `${rel}:${i + 1} query inside a loop over ${chunked ? 'chunks — the batched fix shape' : paged ? 'pages (a paging loop: one page and one set-based write per pass)' : 'a small literal bound (a retry)'}, not an N+1`,
        });
        continue;
      }
      // Over a module constant (`for (const l of DEFAULT_LABELS)`) the count
      // is fixed in source: reported, as a warning.
      const constantList = /\bfor\s*\(\s*(?:const|let|var)\s+[\w$]+\s+of\s+[A-Z][A-Z0-9_]{2,}\s*\)/.test(header);

      // A test or benchmark harness seeding rows in a loop is not a
      // production round-trip. Same split error-swallow makes: `_isTestPath`
      // plus the engine's one definition of a harness dir. Nineteen of
      // prisma's 25 were `db.public.X.create(…)` in test setup. SCOPE
      // changes the severity, never the report — the finding still prints.
      const isHarness = this._isTestPath(rel) || HARNESS_DIR_RE.test(rel.replace(/\\/g, '/'));
      const boundedSet = allLoopsBounded(loopRanges, i, masked, rel);
      // `// n-plus-one-ok: <reason>` on/above the query line OR the loop header vouches
      // for this deliberate loop; a bare marker suppresses nothing and is itself a warning.
      const lineOk = reasonedMarkerAt('n-plus-one-ok', lines, i, masked);
      const ok = lineOk.state !== 'none' ? lineOk : reasonedMarkerAt('n-plus-one-ok', lines, loop.headerStart, masked);
      if (ok.state === 'reasoned') continue;
      if (ok.state === 'bare') {
        issues += this._flag(result, `n-plus-one:ok-no-reason:${rel}:${ok.line}`, {
          severity: 'warning',
          file: rel,
          line: ok.line,
          message: `${rel}:${ok.line} \`n-plus-one-ok\` needs a reason (\`// n-plus-one-ok: <why this loop is bounded>\`); a bare marker suppresses nothing`,
          suggestion: 'Write the reason after a colon, or batch the query',
        });
      }
      const reqScaled = REQUEST_SCALED_RE.test(iterable || '');
      const offline = isOfflinePath(rel, content) && !reqScaled;
      const parentWalk = iterable == null && aloneInLoops && !perItem && info.chases.some((m) => wordRe(m[1]).test(ownCall));
      const rowWrite = /\.(?:update|upsert|updateOne)\($/.test(matched) && writesRowData(ownCall, info.vars);
      const poll = iterable == null && aloneInLoops && !perItem && !info.takesElement && info.timed;
      const isolatedTx = !reqScaled && isIsolatedTransactionLoop(masked, loop, i);
      const shape = offline ? 'offline' : parentWalk ? 'parentWalk' : poll ? 'poll' : rowWrite ? 'rowWrite' : isolatedTx ? 'isolatedTx' : null;
      const severity = isHarness || opaque || constantList || boundedSet || shape ? 'warning' : 'error';
      const why = opaque
        ? `executes a pre-built statement per iteration (loop opens at line ${loop.headerStart + 1}) — a statement list being replayed is not an N+1, a per-row lookup is; the line cannot tell which, so verify`
        : `database query inside a loop body (loop opens at line ${loop.headerStart + 1}) — every iteration hits the database, producing an N+1 pattern that is fast in staging and slow in prod`;
      issues += this._flag(result, `n-plus-one:query-in-loop:${rel}:${i + 1}`, {
        severity,
        file: rel,
        line: i + 1,
        loopStart: loop.headerStart + 1,
        match: matched.slice(0, 60),
        ...(isHarness ? { harness: true } : {}),
        ...(opaque ? { opaque: true } : {}),
        ...(constantList ? { constantList: true } : {}),
        ...(boundedSet ? { boundedSet: true } : {}),
        ...(shape ? { shape } : {}),
        message: `${rel}:${i + 1} ${why}${isHarness ? ' (test/benchmark harness — warning, not a verdict)' : ''}${constantList ? ' (the loop is over a constant list fixed in source, so the count does not grow with data — warning)' : ''}${boundedSet ? ' (the loop iterable is bounded in source: a literal collection, a literal limit of at most 100, or an offline script — warning)' : ''}${SHAPE_NOTE[shape] || ''}`,
        suggestion: 'Batch: collect the IDs first and issue one query (e.g. `prisma.user.findMany({ where: { id: { in: ids } } })`), or wrap with `await Promise.all(list.map(async (x) => ...))` to run queries in parallel. For write-heavy loops, use a bulk insert / `createMany`.',
      });
    }

    return issues;
  }

  /**
   * The first query call on the masked line that is NOT cleared by its own
   * argument, with that argument's verdict; null when every call on the line
   * is cleared (or there is none).
   */
  _firstJudgedQuery(code, line) {
    let probe = code;
    for (;;) {
      let hit = null;
      for (const re of QUERY_METHOD_RES) {
        const m = typeof re === 'function' ? re(probe, line) : probe.match(re);
        if (m) { hit = m; break; }
      }
      if (!hit) return null;
      const matched = hit[0];
      const argStart = hit.index + matched.length;
      const argKind = this._rawDriverArgKind(line, probe, matched, argStart);
      if (argKind !== 'not-n-plus-one') return { matched, argKind, end: argStart };
      probe = probe.slice(0, hit.index) + ' '.repeat(matched.length) + probe.slice(argStart);
    }
  }

  /**
   * For a raw-driver call (`client.query(…)`), what the FIRST ARGUMENT says
   * about the loop: 'not-n-plus-one' for a DDL / session-control / `SELECT 1`
   * literal, 'opaque' for a pre-built statement passed by name, 'lookup'
   * otherwise (and for every ORM shape, whose argument is irrelevant).
   */
  _rawDriverArgKind(line, code, matched, argStart) {
    if (!RAW_DRIVER_RE.test(matched)) return 'lookup';
    // A function as the first argument is never SQL text: `pool.run(() =>
    // app.fetch(…))` is a task pool limiting concurrency (hono ssg.ts:243,
    // :265), not a driver pool. Read on the masked line — the callback's
    // shape is code.
    if (CALLBACK_ARG_RE.test(code.slice(argStart - 1))) return 'not-n-plus-one';
    const arg = line.slice(argStart - 1); // raw, including the `(` or backtick: the SQL text is inside the quotes
    const literal = /^[`(]\s*(['"`])([\s\S]*?)(?:\1|$)/.exec(arg) || /^`([\s\S]*?)(?:`|$)/.exec(arg);
    const sqlText = literal ? (literal[2] !== undefined ? literal[2] : literal[1]) : null;
    if (sqlText != null) return NOT_N_PLUS_ONE_SQL_RE.test(sqlText) ? 'not-n-plus-one' : 'lookup';
    return OPAQUE_STATEMENT_RE.test(code.slice(argStart)) ? 'opaque' : 'lookup';
  }

  // Find all loop ranges in the file. Each is { start, headerStart, end }
  // (line indices; the body is lines start+1..end). Block-form loops are
  // resolved on a precomputed O(N) bracket index so bodies of any length
  // match in O(log L) without quadratic blowup on nested or unclosed input.
  _findLoopRanges(masked, isTestFile) {
    if (!masked.length) return [];
    const idx = this._indexBrackets(masked);
    const ranges = [];
    for (let i = 0; i < masked.length; i += 1) {
      for (const { re, kind } of LOOP_OPENERS) {
        const m = re.exec(masked[i]);
        if (!m || (kind === 'barrier' && !isTestFile)) continue;
        const col = m.index + m[0].length - 1;
        if (kind === 'block') {
          const range = this._blockLoopRange(idx, i, col, /^do\b/.test(m[0]));
          if (range) ranges.push(range);
        } else if (kind === 'barrier-fn') {
          const range = this._blockLoopRange(idx, i, col, false);
          if (range) ranges.push({ ...range, barrier: true, fnName: /([\w$]+)\s*\($/.exec(m[0])[1] });
        } else {
          const end = this._findCallbackEnd(idx, i, col);
          if (end >= 0) ranges.push({ start: i, headerStart: i, end, ...(kind === 'barrier' ? { barrier: true } : {}) });
        }
      }
    }
    return ranges;
  }

  _indexBrackets(masked) {
    const lineStarts = new Int32Array(masked.length);
    for (let i = 0, off = 0; i < masked.length; i += 1) { lineStarts[i] = off; off += masked[i].length + 1; }
    const all = masked.join('\n');
    const pairs = new Int32Array(all.length).fill(-1);
    const p = [], b = [], k = [];
    for (let i = 0; i < all.length; i += 1) {
      const ch = all[i];
      if (ch === '(') p.push(i); else if (ch === ')' && p.length) pairs[p.pop()] = i;
      else if (ch === '{') b.push(i); else if (ch === '}' && b.length) pairs[b.pop()] = i;
      else if (ch === '[') k.push(i); else if (ch === ']' && k.length) pairs[k.pop()] = i;
    }
    return { all, lineStarts, pairs, bracelessEnd: new Map() };
  }

  _lineOf(lineStarts, offset) {
    let lo = 0, hi = lineStarts.length - 1;
    while (lo < hi) { const mid = (lo + hi + 1) >>> 1; if (lineStarts[mid] <= offset) lo = mid; else hi = mid - 1; }
    return lo;
  }

  _bracelessEnd(idx, startPos) {
    const { all, pairs, bracelessEnd } = idx;
    const visited = [];
    let end = -1;
    for (let p = startPos; p < all.length; p += 1) {
      if (bracelessEnd.has(p)) { end = bracelessEnd.get(p); break; }
      const ch = all[p];
      if (ch === ';' || ch === '}') { end = p; break; }
      if (ch === ')' || ch === ']') break;
      if (ch === '(' || ch === '[' || ch === '{') {
        if (ch === '(') visited.push(p);
        const close = pairs[p];
        if (close < 0) break;
        if (ch === '{') { end = close; break; }
        p = close;
      } else if (ch === '\n') visited.push(p);
    }
    for (const v of visited) bracelessEnd.set(v, end);
    return end;
  }

  _blockLoopRange(idx, line, col, isDo) {
    const { all, lineStarts, pairs } = idx;
    let pos = lineStarts[line] + col;
    if (!isDo) { pos = pairs[pos]; if (pos < 0) return null; pos += 1; }
    while (pos < all.length && /\s/.test(all[pos])) pos += 1;
    if (pos >= all.length) return null;
    const ch = all[pos];
    if (ch === '{') {
      const close = pairs[pos];
      return close < 0 ? null : { start: this._lineOf(lineStarts, pos), headerStart: line, end: this._lineOf(lineStarts, close) };
    }
    if (ch === ';' || ch === '}') return { start: line, headerStart: line, end: line };
    const end = this._bracelessEnd(idx, pos);
    return end < 0 ? null : { start: line, headerStart: line, end: this._lineOf(lineStarts, end) };
  }

  _namedAgain(masked, loop, decl) {
    const cache = decl._named || (decl._named = new Map());
    if (cache.has(loop)) return cache.get(loop);
    const re = new RegExp(`(?<![\\w$.])${decl.fnName.replace(/\$/g, '\\$')}(?![\\w$])`, 'g');
    let hits = 0;
    for (let i = loop.start; i <= loop.end && hits < 2; i += 1) hits += (masked[i].match(re) || []).length;
    cache.set(loop, hits > 1);
    return hits > 1;
  }

  _findCallbackEnd(idx, startLine, openParenIdx) {
    const close = idx.pairs[idx.lineStarts[startLine] + openParenIdx];
    return close < 0 ? -1 : this._lineOf(idx.lineStarts, close);
  }

  _enclosingLoop(ranges, lineIdx, masked) {
    // The INNERMOST loop that strictly encloses `lineIdx`, or null.
    let best = null;
    const barriers = ranges.filter((r) => r.barrier && r.headerStart <= lineIdx && lineIdx <= r.end);
    for (const r of ranges) {
      if (r.barrier || !(r.start < lineIdx && lineIdx <= r.end)) continue;
      // A deferred function sits between loop and query. A declaration the
      // same loop also names (calls) is not deferred: it runs per iteration.
      if (barriers.some((b) => b.headerStart > r.start && !(b.fnName && this._namedAgain(masked, r, b)))) continue;
      if (best == null || r.start > best.start) best = r;
    }
    return best;
  }

  // The raw text of a tagged-template statement (`prisma.$executeRaw\`…\``): from the opening line to the line that
  // closes the template, at most 40 lines. The SQL is inside the quotes, so it is read raw.
  _templateText(lines, i) {
    const out = [lines[i]];
    let ticks = (lines[i].match(/`/g) || []).length;
    for (let k = i + 1; k < lines.length && k < i + 40 && ticks % 2 === 1; k += 1) {
      out.push(lines[k]);
      ticks += (lines[k].match(/`/g) || []).length;
    }
    return out.join('\n');
  }

  // Facts about one loop that every query inside it shares; computed on the first query and cached.
  _loopInfo(cache, loop, ranges, masked, lines, rel, file) {
    const hit = cache.get(loop);
    if (hit) return hit;
    // Ancestors: loops around this one. A retry, a poll, a parent walk or a paging loop is a constant or a
    // per-pass cost ONLY when nothing around it multiplies it: inside a per-row loop it is N times that.
    const ancestors = ranges.filter((r) => !r.barrier && r !== loop && r.headerStart <= loop.headerStart && r.end >= loop.end);
    const header = masked.slice(Math.max(0, loop.headerStart - 1), loop.start + 1).join('\n');
    const analysis = analyseLoop(masked, lines, loop, file, QUERY_METHOD_RES);
    const body = analysis.capped ? '' : masked.slice(loop.start, loop.end + 1).join('\n');
    const m = /\bfor\s*\(\s*let\s+([\w$]+)\s*=\s*\d+\s*;\s*\1\s*<=?\s*(?:\d{1,2}|[\w$.]*(?:RETR|ATTEMPT|TRIES)\w*)\s*(;|&&)/i.exec(header)
      || /\bwhile\s*\(\s*([\w$]+)\s*<=?\s*[A-Z_$.]*(?:RETR|ATTEMPT|TRIES)\w*\s*(\)|&&)/i.exec(header);
    const info = {
      aloneInLoops: ancestors.every((r) => iterableEvidence(masked, r, rel) === 'bounded'),
      iterable: loopIterable(masked, loop),
      // `i < MAX_RETRIES && rows[i]` is indexed by the data, not a retry count.
      retry: Boolean(m) && !(m[2] === '&&' && /\[|\.length/.test(header.slice(m.index + m[0].length).split(/[;)]/)[0])),
      vars: loopVars(masked.slice(loop.headerStart, loop.start + 1).join('\n')),
      chases: body ? [...body.matchAll(/(?<![\w$.])([\w$]+(?:\??\.[\w$]+)*)\s*=\s*[\w$.?!]*\bparent\w*/g)] : [],
      takesElement: body ? TAKES_ELEMENT_RE.test(body) : false,
      timed: body ? /\bawait\s+(?:delay|sleep|wait|setTimeout)\w*\s*\(|\bnew\s+Promise\s*\([^)]*setTimeout/.test(body) : false,
      analysis,
    };
    cache.set(loop, info);
    return info;
  }

  _flag(result, name, details) {
    result.addCheck(name, false, details);
    return 1;
  }
}

module.exports = NPlusOneModule;
