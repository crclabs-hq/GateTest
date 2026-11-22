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

const fs = require('fs');
const { repoRelative } = require('../core/repo-path');
const BaseModule = require('./base-module');
const { reasonedMarkerAt } = require('../core/inline-markers');
const { HARNESS_DIR_RE } = require('../core/scan-scope');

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

// ---- Per-item values: UNKNOWN MEANS PER-ITEM ---------------------------------------------------
// Inside a candidate loop (`while`, `do`, `for (;;)`), a value is SAFE only when it is positively one of:
// a literal; a variable the loop never assigns (loop-invariant); a variable the loop assigns only from safe
// values (the page-advance variable `skip += 50`, a cursor taken from the fetched batch, the batch itself
// and whatever is derived from it). ANY other value assigned in the loop body or its condition is per-item:
// a helper call result (`await nextUser()`), `it.next().value`, `q.dequeue()`, `rows.slice(n, n + 1)[0]`,
// `rows[i]`, a destructuring of any of them. The fixed point is computed ONCE per loop (one scan of its
// assignments, a Set, bounded sweeps) and every query in the loop reuses it; past the caps nothing is
// proven and the finding stays an error.
// `_walk` stops a loop's body at 200 lines, so a loop region is at most that long unless its header itself
// spans lines; the cap is that same 200 (a region past it is never proven: the finding stays an error).
const LOOP_REGION_MAX_LINES = 200;
const LOOP_ASSIGN_MAX = 400;
// Bracket matching is linear per bracket: past this many characters (a minified line) nothing is proven.
const LOOP_REGION_MAX_CHARS = 24000;
const LOOP_SWEEP_MAX = 12;
const EXPR_KEYWORDS = new Set(['await', 'new', 'typeof', 'void', 'in', 'of', 'instanceof', 'true', 'false', 'null', 'undefined', 'NaN', 'Infinity', 'async', 'function', 'return', 'as']);
const PURE_FREE_CALLS = new Set(['Math', 'Number', 'String', 'Boolean', 'parseInt', 'parseFloat', 'BigInt', 'Date', 'Array', 'Object', 'JSON',
  'eq', 'ne', 'gt', 'gte', 'lt', 'lte', 'and', 'or', 'not', 'inArray', 'notInArray', 'like', 'ilike', 'between', 'isNull', 'isNotNull', 'sql', 'desc', 'asc']);
const PURE_METHODS = new Set(['map', 'filter', 'flatMap', 'some', 'every', 'join', 'includes', 'concat', 'toISOString', 'getTime', 'toString',
  'trim', 'toLowerCase', 'toUpperCase', 'floor', 'ceil', 'round', 'abs', 'min', 'max', 'keys', 'values', 'sql', 'raw', 'isArray', 'from']);
// Builder methods of a query CHAIN (`db.select().from(t).where(...).limit(n)`): the chain is judged by its
// arguments, never by these names.
const CHAIN_METHODS = new Set(['from', 'where', 'and', 'or', 'limit', 'offset', 'orderBy', 'groupBy', 'having', 'innerJoin', 'leftJoin', 'rightJoin',
  'fullJoin', 'join', 'select', 'set', 'values', 'returning', 'execute', 'then', 'catch', 'finally', 'onConflictDoUpdate', 'onConflictDoNothing', 'distinct',
  'whereIn', 'whereNotIn', 'andWhere', 'orWhere', 'orderByRaw', 'skip', 'take', 'lean', 'exec', 'with', 'for', 'all', 'get', 'first']);
// What a method may do to the object it is called on. A mutator makes its base per-item; a method that is
// neither a mutator nor a reader is UNKNOWN and does the same (an iterator's `next()`, `hasNext()`).
const MUTATING_METHODS = new Set(['pop', 'shift', 'splice', 'sort', 'reverse', 'fill', 'copyWithin', 'delete', 'clear', 'assign']);
// `list.push(v)`, `unshift`, `add`, `set(k, v)`, `append` on a bare name add what they are GIVEN: judged by the value pushed
// (PUSH_RE), so `frontier.push(kid.id)` of a fetched batch stays safe and `ids.push(users[k++].id)` is per-item.
// Anything deeper than `base.push(` (`state.items.push(…)`) is a write to the base.
const VALUE_WRITES = new Set(['push', 'unshift', 'add', 'set', 'append']);
const READ_METHODS = new Set([...PURE_METHODS, 'slice', 'at', 'find', 'findLast', 'findIndex', 'findLastIndex', 'indexOf', 'lastIndexOf', 'forEach', 'entries', 'has',
  'get', 'reduce', 'reduceRight', 'flat', 'toSorted', 'toReversed', 'toSpliced', 'with', 'startsWith', 'endsWith', 'split', 'replace', 'replaceAll', 'match',
  'substring', 'substr', 'charAt', 'padStart', 'padEnd', 'toFixed', 'localeCompare', 'toLocaleString', 'valueOf']);
const GLOBAL_BASES = new Set(['Math', 'JSON', 'Object', 'Array', 'Number', 'String', 'Date', 'console', 'Promise', 'process', 'Reflect', 'BigInt', 'Boolean',
  'Symbol', 'Buffer', 'Intl', 'Set', 'Map', 'WeakMap', 'globalThis', 'window', 'document']);
const CALL_KEYWORDS = new Set(['if', 'for', 'while', 'switch', 'catch', 'function', 'return', 'typeof', 'await', 'void', 'super', 'import', 'delete', 'throw',
  'in', 'of', 'else', 'do', 'async', 'yield', 'case', 'knex', 'db', 'getRepository']);

// Source text with comments and string contents removed; a template literal keeps only its `${…}` expressions.
function codeOnly(src) {
  let out = '';
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (ch === '/' && src[i + 1] === '/') { while (i < src.length && src[i] !== '\n') i += 1; out += '\n'; continue; }
    if (ch === '/' && src[i + 1] === '*') { const e = src.indexOf('*/', i + 2); i = e < 0 ? src.length : e + 1; out += ' '; continue; }
    if (ch === '\'' || ch === '"') {
      for (i += 1; i < src.length && src[i] !== ch && src[i] !== '\n'; i += 1) if (src[i] === '\\') i += 1;
      out += ' 0 ';
      continue;
    }
    if (ch === '`') {
      out += ' 0 ';
      for (i += 1; i < src.length && src[i] !== '`'; i += 1) {
        if (src[i] === '\\') { i += 1; continue; }
        if (src[i] === '$' && src[i + 1] === '{') {
          let depth = 1;
          const from = i + 2;
          for (i += 2; i < src.length && depth > 0; i += 1) { if (src[i] === '{') depth += 1; else if (src[i] === '}') depth -= 1; }
          out += ` ( ${codeOnly(src.slice(from, i - 1))} ) `;
          i -= 1;
        }
      }
      continue;
    }
    out += ch;
  }
  return out;
}
const TOKEN_RE = /[A-Za-z_$][\w$]*|\d[\w.]*|\.\.\.|\?\.|=>|\S/g;

// True when EVERY value the expression reads is safe: no unsafe variable, no `this`, no call to an unknown
// function or method, no index other than a literal or `x[x.length - 1]`.
function exprIsSafe(rawExpr, unsafe, self, chain = false) {
  const text = codeOnly(rawExpr);
  const local = new Set();
  for (const m of text.matchAll(/\(([^()]*)\)\s*=>|([A-Za-z_$][\w$]*)\s*=>|\bfunction\s*[\w$]*\s*\(([^()]*)\)/g)) {
    for (const n of (m[1] || m[2] || m[3] || '').match(/[A-Za-z_$][\w$]*/g) || []) local.add(n);
  }
  const toks = text.match(TOKEN_RE) || [];
  for (let k = 0; k < toks.length; k += 1) {
    const v = toks[k];
    const prev = toks[k - 1];
    const next = toks[k + 1];
    if (/^[A-Za-z_$]/.test(v)) {
      if (prev === '.' || prev === '?.') {
        if (next === '(' && !PURE_METHODS.has(v) && !(chain && CHAIN_METHODS.has(v)) && !(v === 'at' && toks[k + 2] === '-' && toks[k + 3] === '1')) return false;
      } else if (v === 'this') return false; // the receiver's state is unknowable from here
      else if (EXPR_KEYWORDS.has(v)) continue;
      else if (next === ':' && (prev === '{' || prev === ',')) continue;
      else if (next === '(' && !local.has(v)) { if (!PURE_FREE_CALLS.has(v)) return false; }
      else if (unsafe.has(v) && v !== self && !local.has(v)) return false;
    } else if (v === '[' && prev !== undefined && (/^[\w$]/.test(prev) || prev === ')' || prev === ']') && !EXPR_KEYWORDS.has(prev)) {
      let depth = 1;
      let j = k + 1;
      for (; j < toks.length && depth > 0; j += 1) { if (toks[j] === '[') depth += 1; else if (toks[j] === ']') depth -= 1; }
      const inner = toks.slice(k + 1, j - 1);
      const literal = inner.length === 1 && /^\d/.test(inner[0]);
      const last = inner.length >= 4 && inner[inner.length - 1] === '1' && inner[inner.length - 2] === '-' && inner[inner.length - 3] === 'length' && inner[inner.length - 4] === '.';
      if (!literal && !last) return false;
      if (last && inner.slice(0, -4).some((t) => unsafe.has(t) && t !== self)) return false;
      k = j - 1;
    }
  }
  return true;
}

// Names bound by an assignment target: `x`, `{ id: uid, name }`, `[a, b]` (a key before `:` is not a binding).
function bindingNames(lhs) {
  const t = lhs.trim();
  if (!/^[{[]/.test(t)) return [t];
  return [...t.matchAll(/([A-Za-z_$][\w$]*)(\s*:)?/g)].filter((m) => !m[2]).map((m) => m[1]);
}
const ASSIGN_RE = /(?<![\w$.])(?:(?:const|let|var)\s+)?(\{[^{}]*\}|\[[^[\]]*\]|[A-Za-z_$][\w$]*)\s*(?::\s*[\w$.<>[\]| ]+?\s*)?(\+=|-=|\*=|\/=|%=|\*\*=|\?\?=|\|\|=|&&=|=)(?![=>])|(?<![\w$.])([A-Za-z_$][\w$]*)\s*(\+\+|--)|(?:\+\+|--)\s*([A-Za-z_$][\w$]*)/g;
const FOR_VAR_RE = /\bfor\s*(?:await\s*)?\(\s*(?:(?:const|let|var)\s+)?(\{[^{}]*\}|\[[^[\]]*\]|[A-Za-z_$][\w$]*)\s+(of|in)\s+/g;
const PUSH_RE = /(?<![\w$.])([A-Za-z_$][\w$]*)\s*\.\s*(?:push|add|unshift|set|append)\s*\(/g;

// The end of a call's arguments: the unmatched `)` after `from`.
function argsEnd(text, from) {
  let depth = 0;
  for (let j = from; j < text.length; j += 1) {
    if ('([{'.includes(text[j])) depth += 1;
    else if (')]}'.includes(text[j])) { depth -= 1; if (depth < 0) return j; }
  }
  return text.length;
}

// The expression an assignment writes: from `from` to a `;`, an unmatched `)`/`}`/`]`, or a line end at depth 0.
function rhsEnd(text, from) {
  let depth = 0;
  for (let j = from; j < text.length; j += 1) {
    const ch = text[j];
    if ('([{'.includes(ch)) depth += 1;
    else if (')]}'.includes(ch)) { depth -= 1; if (depth < 0) return j; }
    else if (ch === ';' && depth === 0) return j;
    else if (ch === ',' && depth === 0) return j;
    else if (ch === '\n' && depth === 0) {
      const before = text.slice(from, j).trimEnd();
      const after = text.slice(j + 1).trimStart();
      if (!/[=+\-*/&|?:,(]$/.test(before) && !/^[.?:+\-*/&|,)]/.test(after)) return j;
    }
  }
  return text.length;
}

// ---- State a loop changes without assigning a bare name (ASSIGN_RE cannot see these) ---------------------
// Inside the loop region ANY of these makes the BASE identifier per-item for the whole loop, wherever it is
// read, `x[0]` and `x.at(-1)` included: a write to a member or element (`s.cur = …`, `o['k'] = …`, `ids[0] = …`,
// `a.b += …`, `a.b++`, `delete a.b`); a mutator (`q.shift()`, `pop`, `splice`, `sort`, `reverse`, `fill`, `delete`…; `push`/`unshift`/`add`/`set` by the value given);
// a method that is neither a mutator nor a reader (`it.next()`); `Object.assign(a, …)`; destructuring with a
// default (see analyseLoop); passing the bare name to an unknown free call (`advance(state)`). A query result
// (`batch`) is spared the last two, never the mutators and writes.
const WRITE_TAIL_RE = /^\s*(?:(?:\*\*|\?\?|\|\||&&|>>>|<<|>>|[-+*/%&|^])?=(?![=>])|\+\+|--)/;
const IDENT_AT_RE = /[A-Za-z_$#][\w$]*/y;
const ASSIGN_CALL_RE = /\b(?:Object\.(?:assign|defineProperty|defineProperties|setPrototypeOf)|Reflect\.(?:set|defineProperty|deleteProperty))\s*\(\s*([A-Za-z_$][\w$]*)/g;
// Index just past the bracket that closes the one at `open`; the text's length when it never closes. With
// `pairs` (bracketPairs of the same text) it is one lookup, not a scan: a line of unclosed `x[x[x[` cannot cost
// a pass to the end of the region per bracket.
function bracketPairs(m) {
  const pairs = new Int32Array(m.length).fill(-1);
  const stack = [];
  for (let j = 0; j < m.length; j += 1) {
    if ('([{'.includes(m[j])) stack.push(j);
    else if (')]}'.includes(m[j]) && stack.length) pairs[stack.pop()] = j;
  }
  return pairs;
}
function balancedEnd(m, open, pairs) {
  if (pairs) return pairs[open] < 0 ? m.length : pairs[open] + 1;
  let depth = 0;
  for (let j = open; j < m.length; j += 1) {
    if ('([{'.includes(m[j])) depth += 1;
    else if (')]}'.includes(m[j])) { depth -= 1; if (depth === 0) return j + 1; }
  }
  return m.length;
}
// Walks the member chain after `base` (`.a`, `?.a`, `[…]`, `(…)`); returns what it does to `base`.
function memberChain(m, base, at, ops, pairs) {
  let j = at + base.length;
  let segs = 0;
  let name = null;
  let lastWasCall = false;
  const skipWs = (k) => { let x = k; while (/\s/.test(m[x] || '')) x += 1; return x; };
  for (;;) {
    let k = skipWs(j);
    let member = false;
    if (m[k] === '?' && m[k + 1] === '.' && !/\d/.test(m[k + 2] || '')) { member = true; k = skipWs(k + 2); } else if (m[k] === '.' && m[k + 1] !== '.') { member = true; k = skipWs(k + 1); }
    if (member && m[k] !== '[' && m[k] !== '(') {
      IDENT_AT_RE.lastIndex = k;
      const id = IDENT_AT_RE.exec(m);
      if (!id) break;
      name = id[0]; segs += 1; lastWasCall = false; j = k + id[0].length;
    } else if (m[k] === '[') {
      segs += 1; name = null; lastWasCall = false; j = balancedEnd(m, k, pairs);
    } else if (m[k] === '(' && segs > 0) {
      if (name !== null && VALUE_WRITES.has(name)) { if (segs > 1) ops.writes.add(base); }
      else if (name !== null && MUTATING_METHODS.has(name)) ops.writes.add(base);
      else if (name === null || !READ_METHODS.has(name)) ops.unknown.add(base);
      name = null; lastWasCall = true; j = balancedEnd(m, k, pairs);
    } else break;
  }
  if (segs === 0 || lastWasCall) return;
  if (WRITE_TAIL_RE.test(m.slice(j, j + 12)) || /(?:\+\+|--|\bdelete)\s*$/.test(m.slice(Math.max(0, at - 10), at))) ops.writes.add(base);
}
function scanMemberOps(m) {
  const ops = { writes: new Set(), unknown: new Set(), passed: new Set() };
  const pairs = bracketPairs(m);
  for (const b of m.matchAll(/(?<![\w$.#])([A-Za-z_$][\w$]*)(?=\s*(?:\?\.(?!\d)|\.(?!\.)|\[))/g)) {
    if (!GLOBAL_BASES.has(b[1]) && !EXPR_KEYWORDS.has(b[1])) memberChain(m, b[1], b.index, ops, pairs);
  }
  for (const x of m.matchAll(ASSIGN_CALL_RE)) ops.writes.add(x[1]);
  // `for (state.cur of users)`: the loop variable is a member of `state`.
  for (const x of m.matchAll(/\bfor\s*(?:await\s*)?\(\s*([A-Za-z_$][\w$]*)\s*(?:\??\.\s*[\w$]+|\[[^\]]*\])+\s+(?:of|in)\s/g)) ops.writes.add(x[1]);
  for (const c of m.matchAll(/(?<![\w$.#])(?<!\bfunction\s+)([A-Za-z_$][\w$]*)\s*\(/g)) {
    if (CALL_KEYWORDS.has(c[1]) || PURE_FREE_CALLS.has(c[1])) continue;
    const open = c.index + c[0].length - 1;
    const body = m.slice(open + 1, balancedEnd(m, open, pairs) - 1);
    let depth = 0;
    let from = 0;
    for (let i = 0; i <= body.length; i += 1) {
      if (i < body.length && '([{'.includes(body[i])) depth += 1;
      else if (i < body.length && ')]}'.includes(body[i])) depth -= 1;
      else if (i === body.length || (body[i] === ',' && depth === 0)) {
        const id = /^\s*(?:\.\.\.)?\s*([A-Za-z_$][\w$]*)\s*$/.exec(body.slice(from, i));
        if (id && !EXPR_KEYWORDS.has(id[1])) ops.passed.add(id[1]);
        from = i + 1;
      }
    }
  }
  return ops;
}
// Module-level `let` / `var` names (column 0): another function may reassign them at any time.
function moduleMutables(masked) {
  const out = new Set();
  for (const line of masked) {
    const d = /^(?:export\s+)?(?:let|var)\s+(.*)/.exec(line);
    if (!d) continue;
    let depth = 0;
    let from = 0;
    for (let i = 0; i <= d[1].length; i += 1) {
      const ch = d[1][i];
      if (ch !== undefined && '([{'.includes(ch)) depth += 1;
      else if (ch !== undefined && ')]}'.includes(ch)) depth -= 1;
      else if (ch === undefined || (ch === ',' && depth === 0)) {
        const id = /^\s*([A-Za-z_$][\w$]*)/.exec(d[1].slice(from, i));
        if (id) out.add(id[1]);
        from = i + 1;
      }
    }
  }
  return out;
}

// ---- The page-advance variable: safe ONLY in a paging position ---------------------------------------
// `skip += 50`, `page++`, `uid++`, `c = c + 1` all advance by arithmetic on themselves. That is a page cursor
// when it sits in `skip`/`offset`/`cursor`/`page`/`after`, a `.skip(…)`/`.offset(…)`, `OFFSET …`, or a comparison on
// the ordering key (`id: { gt: cursor }`, `gt(t.id, cursor)`, `WHERE id > ${cursor}`); the same variable in an
// equality filter (`where: { userId: uid }`, `eq(col, i)`, `= ${i}`) is the id of the row this pass reads: per-item.
// The page SIZE (`take: Math.min(BATCH, MAX - deleted)`, `.limit(n)`, `LIMIT ${n}`) is a paging position too: a count is not a filter.
const PAGING_KEY_RE = /(?<![\w$.])(?:skip|offset|cursor|after|before|page|startAfter|gt|gte|lt|lte|take|limit)\s*:\s*/g;
const PAGING_SHORT_RE = /(?<=[{,]\s*)(?:skip|offset|cursor|after|page)(?=\s*[,}])/g;
const PAGING_CALL_RE = /(?:\.\s*(?:skip|offset|after|cursor|page|startAfter|take|limit)|(?<![\w$.])(?:gt|gte|lt|lte))\s*\(/g;
const PAGING_SQL_RE = /\b(?:OFFSET|LIMIT)\s+(?:\$\{[^}]*\}|[$\w.]+)|[<>]=?\s*\$\{[^}]*\}/gi;
const blank = (text, from, to) => text.slice(0, from) + ' '.repeat(to - from) + text.slice(to);
function blankSqlParams(text) {
  const idx = [...text.matchAll(/(?:\bOFFSET|[<>]=?)\s*\$(\d+)/gi)].map((x) => Number(x[1]) - 1);
  const arr = /,\s*\[/.exec(text);
  if (!idx.length || !arr) return text;
  const open = arr.index + arr[0].length - 1;
  const end = balancedEnd(text, open) - 1;
  let out = text;
  let depth = 0;
  let from = open + 1;
  let n = 0;
  for (let i = open + 1; i <= end; i += 1) {
    if (i < end && '([{'.includes(text[i])) depth += 1;
    else if (i < end && ')]}'.includes(text[i])) depth -= 1;
    else if (i === end || (text[i] === ',' && depth === 0)) {
      if (idx.includes(n)) out = blank(out, from, i);
      n += 1; from = i + 1;
    }
  }
  return out;
}
function withoutPagingPositions(call) {
  let out = blankSqlParams(call);
  for (const re of [PAGING_KEY_RE, PAGING_SHORT_RE, PAGING_CALL_RE, PAGING_SQL_RE]) {
    for (const x of [...out.matchAll(re)]) {
      const from = x.index + x[0].length;
      const open = /\($/.test(x[0]);
      const to = re === PAGING_SQL_RE || re === PAGING_SHORT_RE ? from : open ? balancedEnd(out, from - 1) : rhsEnd(out, from);
      out = blank(out, x.index, to);
    }
  }
  return out;
}
function readsCounterOutsidePaging(call, counters) {
  if (counters.size === 0) return false;
  const toks = codeOnly(withoutPagingPositions(call)).match(TOKEN_RE) || [];
  return toks.some((v, k) => counters.has(v) && toks[k - 1] !== '.' && toks[k - 1] !== '?.' && !(toks[k + 1] === ':' && (toks[k - 1] === '{' || toks[k - 1] === ',')));
}

// Per loop, once: the unsafe-name set, the batch-derived set and the counters.
function analyseLoop(masked, lines, loop, modLets) {
  const a = { capped: false, unsafe: new Set(), seed: new Set(), counters: new Set(), batch: new Set(), assigns: new Map() };
  if (loop.end - loop.headerStart > LOOP_REGION_MAX_LINES) { a.capped = true; return a; }
  const m = masked.slice(loop.headerStart, loop.end + 1).join('\n');
  if (m.length > LOOP_REGION_MAX_CHARS) { a.capped = true; return a; }
  const r = lines.slice(loop.headerStart, loop.end + 1).join('\n');
  const list = [];
  // The text the assignments will be judged over is bounded: past 2x the region size (an assignment whose
  // right-hand side never closes runs to the end of the region, once per assignment) nothing is proven.
  let spent = 0;
  const add = (names, op, from, to) => { spent += (to - from) * names.length; for (const n of names) list.push({ n, op, rhs: r.slice(from, to), rhsM: m.slice(from, to) }); };
  const over = () => list.length > LOOP_ASSIGN_MAX || spent > 2 * LOOP_REGION_MAX_CHARS;
  for (const x of m.matchAll(ASSIGN_RE)) {
    if (over()) { a.capped = true; return a; }
    if (x[2]) {
      add(bindingNames(x[1]), x[2], x.index + x[0].length, rhsEnd(m, x.index + x[0].length));
      // `const { id = users[k].id } = opts`: the default is a value the name can take.
      const at = x.index + x[0].indexOf(x[1]);
      if (/^[{[]/.test(x[1])) {
        for (const d of x[1].matchAll(/([A-Za-z_$][\w$]*)\s*=(?![=>])\s*/g)) {
          const from = at + d.index + d[0].length;
          add([d[1]], '=', from, rhsEnd(m, from));
        }
      }
    } else add([x[3] || x[5]], '++', 0, 0);
  }
  for (const x of m.matchAll(FOR_VAR_RE)) {
    const from = x.index + x[0].length;
    add(bindingNames(x[1]), x[2] === 'of' ? 'of' : 'in', from, rhsEnd(m, from));
  }
  for (const x of m.matchAll(PUSH_RE)) {
    const from = x.index + x[0].length;
    add([x[1]], 'push', from, argsEnd(m, from)); // every argument: `map.set(key, value)`, `q.push(a, b)`
  }
  if (over()) { a.capped = true; return a; }
  for (const e of list) (a.assigns.get(e.n) || a.assigns.set(e.n, []).get(e.n)).push(e);
  const rootOf = (t) => (/^\s*(?:await\s+)?\(?\s*([A-Za-z_$][\w$]*)/.exec(t) || [])[1];
  const queryArgs = (e) => {
    if (!/^\s*\(?\s*await\b/.test(e.rhsM)) return null;
    for (const re of QUERY_METHOD_RES) {
      if (typeof re === 'function') continue;
      const hit = re.exec(e.rhsM);
      if (!hit) continue;
      const at = hit.index + hit[0].length - 1;
      if (e.rhsM[at] !== '(') return '';
      let depth = 0;
      for (let j = at; j < e.rhsM.length; j += 1) {
        if (e.rhsM[j] === '(') depth += 1; else if (e.rhsM[j] === ')') { depth -= 1; if (depth === 0) return e.rhs.slice(at, j + 1); }
      }
      return e.rhs.slice(at);
    }
    return null;
  };
  const safeValue = (e) => {
    if (e.op === 'in') return false;
    if (e.op === '++') return true;
    if (e.op === 'of') return a.batch.has(rootOf(e.rhsM)) && exprIsSafe(e.rhs, a.unsafe, e.n);
    const args = queryArgs(e);
    return exprIsSafe(args == null ? e.rhs : args, a.unsafe, e.n);
  };
  // Names the loop changes without assigning them (see scanMemberOps); a query result is spared the unknown-call rules.
  const ops = scanMemberOps(m);
  const fetched = new Set([...a.assigns].filter(([, es]) => es.some((e) => queryArgs(e) != null)).map(([n]) => n));
  for (const n of ops.writes) a.seed.add(n);
  for (const n of [...ops.unknown, ...ops.passed]) if (!fetched.has(n)) a.seed.add(n);
  for (const n of modLets) if (!a.assigns.has(n)) a.seed.add(n);
  // Counters: advanced by arithmetic on themselves, or assigned from one (and not from a fetched page).
  const selfRe = (n) => new RegExp(`(?<![\\w$.])${n.replace(/\$/g, '\\$')}\\s*[-+*]`);
  for (const [n, es] of a.assigns) {
    if (es.some((e) => ['+=', '-=', '*=', '/=', '%=', '**=', '++'].includes(e.op) || (e.op === '=' && selfRe(n).test(e.rhsM)))) a.counters.add(n);
  }
  for (let changed = true; changed;) {
    changed = false;
    for (const [n, es] of a.assigns) {
      if (a.counters.has(n)) continue;
      if (es.some((e) => e.op === '=' && queryArgs(e) == null && (codeOnly(e.rhsM).match(TOKEN_RE) || []).some((t) => a.counters.has(t)))) { a.counters.add(n); changed = true; }
    }
  }
  // Optimistic batch guess: every awaited-query result and what is derived from one; then settle.
  const deriveBatch = (seed, excluded) => {
    const out = new Set(seed);
    for (let sweep = 0, changed = true; changed && sweep <= LOOP_SWEEP_MAX; sweep += 1) {
      changed = false;
      for (const [name, es] of a.assigns) {
        if (out.has(name) || excluded.has(name)) continue;
        if (es.some((e) => e.op !== '++' && e.op !== 'in' && (queryArgs(e) != null || out.has(rootOf(e.rhsM))))) { out.add(name); changed = true; }
      }
    }
    return out;
  };
  a.batch = deriveBatch([], a.unsafe);
  for (let outer = 0; outer < 4; outer += 1) {
    a.unsafe = new Set(a.seed);
    for (let sweep = 0, changed = true; changed; sweep += 1) {
      if (sweep > LOOP_SWEEP_MAX) { a.capped = true; a.unsafe = new Set([...a.assigns.keys(), ...a.seed]); a.batch = new Set(); return a; }
      changed = false;
      for (const [name, es] of a.assigns) {
        if (a.unsafe.has(name) || es.every(safeValue)) continue;
        a.unsafe.add(name);
        changed = true;
      }
    }
    const settled = deriveBatch([], a.unsafe);
    const same = settled.size === a.batch.size && [...settled].every((n) => a.batch.has(n));
    a.batch = settled;
    if (same) break;
  }
  return a;
}
// `counters: false` for a retry loop: its counter IS the attempt number, bounded by a literal, so reading it is no per-item value.
function argsAreSafe(a, rawCall, counters = true) {
  return !a.capped && exprIsSafe(rawCall, a.unsafe, null, true) && !(counters && readsCounterOutsidePaging(rawCall, a.counters));
}

// ---- Paging loops --------------------------------------------------------------------------
// A loop with no collection to walk is a PAGING loop only when ALL of these hold for the query:
//   (1) every value it reads is safe (above), and it is not nested in a per-row loop;
//   (2) its page size is a numeric literal above 1, or a loop-invariant identifier whose initialiser in
//       the file is a numeric literal above 1 (`take: one`, `TAKE = 1`, an unknown name prove nothing);
//   (3) the loop ADVANCES what the query reads in `skip`/`offset`/`cursor`/`OFFSET`/`gt:`: by arithmetic on
//       itself (`skip += N`, `page++`, `offset = offset + n`) or from the fetched batch
//       (`cursor = batch[batch.length - 1].id`, `batch.at(-1)`), never `skip = 0` or a per-item `cursor = item.id`;
//   OR the loop ENDS on THIS query's result (`R.length` tested beside a break/return/hasMore, or R in the
//       loop condition).
const CURSOR_EXPR_RES = [
  /\b(?:skip|offset|cursor|after|gt|gte)\s*:\s*([^,}\n]+)/g,
  /\b(?:skip|offset|cursor)\s*(?=[,}])/g,
  /\.(?:skip|offset|after|cursor)\s*\(([^)]*)\)/g,
  /\b(?:gt|gte|lt|lte)\s*\(\s*[^,()]+,\s*([^)]*)\)/g,
  /\bOFFSET\s+\$?\{?([\w$.]+)/g,
];
const PAGE_MARK_RE = /\b(?:take|skip|cursor|limit|offset)\b|\.(?:limit|take|skip|offset)\s*\(|\bLIMIT\b|\bOFFSET\b/;
function pageSizeExprs(call) {
  const out = [];
  for (const m of call.matchAll(/\b(?:take|limit)\s*:\s*([^,}]+)/g)) out.push(m[1]);
  for (const m of call.matchAll(/\.(?:limit|take)\s*\(([^)]*)\)/g)) out.push(m[1]);
  for (const m of call.matchAll(/\bLIMIT\s+(?:\$\{\s*([^}]+?)\s*\}|(\d+))/g)) out.push(m[1] || m[2]);
  return out;
}
function literalAbove1(expr, a, src) {
  const t = expr.trim();
  if (/^\d+$/.test(t)) return Number(t) > 1;
  const min = /^Math\.min\s*\(\s*([^,]+?)\s*(?:,|$)/.exec(t);
  if (min) return literalAbove1(min[1], a, src);
  if (!/^[A-Za-z_$][\w$]*$/.test(t) || a.assigns.has(t)) return false;
  const init = new RegExp(`\\b(?:const|let|var)\\s+${t.replace(/\$/g, '\\$')}\\s*(?::[^=]+)?=\\s*(\\d[\\d_]*)\\s*[;,\\n]`).exec(src);
  return Boolean(init) && Number(init[1].replace(/_/g, '')) > 1;
}
function advances(call, a) {
  for (const re of CURSOR_EXPR_RES) {
    for (const m of call.matchAll(re)) {
      const names = (m[1] === undefined ? m[0] : m[1]).match(/[A-Za-z_$][\w$]*/g) || [];
      for (const n of names) {
        const es = a.assigns.get(n);
        if (!es || a.unsafe.has(n)) continue;
        const selfRe = new RegExp(`(?<![\\w$.])${n.replace(/\$/g, '\\$')}\\s*[-+*]`);
        const fromBatch = (e) => a.batch.has((/^\s*(?:await\s+)?\(?\s*([A-Za-z_$][\w$]*)/.exec(e.rhsM) || [])[1]);
        if (es.some((e) => ['+=', '-=', '++'].includes(e.op) || (e.op === '=' && (selfRe.test(e.rhsM) || fromBatch(e))))) return true;
      }
    }
  }
  return false;
}
function endsOnBatch(resultVar, masked, loop) {
  if (!resultVar) return false;
  const body = masked.slice(loop.start, loop.end + 1).join('\n');
  const v = resultVar.replace(/\$/g, '\\$');
  const condition = `${masked[loop.headerStart] || ''}\n${masked[loop.end] || ''}`;
  if (new RegExp(`\\bwhile\\s*\\([^)]*(?<![\\w$.])${v}(?![\\w$])`).test(condition)) return true;
  const tested = new RegExp(`!\\s*${v}\\s*\\??\\.length\\b|(?<![\\w$.])${v}\\s*\\??\\.length\\s*(?:===?|<=?|!==?|>=?)\\s*[\\w$]+`);
  return tested.test(body) && /\b(?:break|return|hasMore)\b/.test(body);
}
function resultVarOf(masked, i) {
  const m = /^\s*(?:(?:const|let|var)\s+)?([A-Za-z_$][\w$]*)\s*(?::[^=]+?)?=\s*await\b/.exec(masked[i] || '');
  return m ? m[1] : null;
}
function setBasedBatchArg(call) {
  const out = [];
  for (const m of call.matchAll(/\b(?:in|notIn)\s*:\s*([A-Za-z_$][\w$]*)/g)) out.push(m[1]);
  for (const m of call.matchAll(/\b(?:inArray|whereIn)\s*\(\s*[^,()]+,\s*([A-Za-z_$][\w$]*)/g)) out.push(m[1]);
  return out;
}
// Poll loops and parent walks must not TAKE an element per pass.
const TAKES_ELEMENT_RE = /\.(?:shift|pop|splice|dequeue|next)\s*\(|\.at\s*\((?!\s*-1\s*\))|[\w$)\]]\s*\[(?=\s*[^\]\s])(?!\s*\d+\s*\])(?![^\]]*\.length\s*-\s*1\s*\])/;

// Identifiers a loop binds per iteration: `for (const [a, b] of …)`,
// `.map(async (x, i) =>`, `.forEach(x =>`, `function (x)`.
function loopVars(header) {
  const names = [];
  const forOf = /\bfor\s*(?:await\s*)?\(\s*(?:const|let|var)\s+([^;]*?)\s+(?:of|in)\s/.exec(header);
  const cb = /\.(?:map|forEach|filter|reduce|some|every|flatMap)\s*\(\s*(?:async\s*)?(?:function\s*[\w$]*\s*)?(?:\(([^)]*)\)|([A-Za-z_$][\w$]*))\s*(?:=>|\{)/.exec(header);
  const counter = /\bfor\s*\(\s*(?:let|var)\s+([\w$]+)\s*=/.exec(header);
  for (const src of [forOf && forOf[1], cb && (cb[1] || cb[2]), counter && counter[1]]) {
    if (src) names.push(...(src.match(/[A-Za-z_$][\w$]*/g) || []));
  }
  return names;
}
// `{ … }` after `key:` in a call's text, balanced; '' when absent.
function blockAfter(text, key) {
  const m = new RegExp(`\\b${key}\\s*:\\s*\\{`).exec(text);
  if (!m) return '';
  let depth = 0;
  for (let at = m.index + m[0].length - 1; at < text.length; at += 1) {
    if (text[at] === '{') depth += 1;
    else if (text[at] === '}') { depth -= 1; if (depth === 0) return text.slice(m.index, at + 1); }
  }
  return text.slice(m.index);
}
// A per-row `update` / `upsert` whose written values come FROM the row (the
// loop variable is named inside `data:` / `update:`) cannot be one statement:
// there is no `updateMany` for N different values. Constant data stays blocking
// (`data: { done: true }` over ids is exactly the `updateMany` fix).
function writesRowData(callSrc, vars) {
  if (!vars.length) return false;
  // A `where` that itself runs a query (`where: { id: await prisma… }`) is a second per-row query.
  if (/\b(?:prisma|db|knex|await)\b|\.(?:find\w*|select|query|count)\s*\(/.test(blockAfter(callSrc, 'where'))) return false;
  // Only VALUES count. `data: { done: true, r: 1 }` names `r` as a KEY: that is constant data.
  const written = `${blockAfter(callSrc, 'data')} ${blockAfter(callSrc, 'update')} ${blockAfter(callSrc, 'create')}`;
  // A value that itself runs a query (`data: { n: await prisma.x.count(…) }`) is a second per-row query.
  if (/\b(?:prisma|db|knex|await)\b|\.(?:find\w*|select|query|count)\s*\(/.test(codeOnly(written))) return false;
  const toks = codeOnly(written).match(TOKEN_RE) || [];
  return toks.some((t, k) => vars.includes(t) && toks[k - 1] !== '.' && toks[k - 1] !== '?.' && !(toks[k + 1] === ':' && (toks[k - 1] === '{' || toks[k - 1] === ',')));
}

const SHAPE_NOTE = {
  offline: ' (a seed, migration or one-shot script at a conventional root that exports no request handler: it runs once, offline — warning)',
  parentWalk: ' (walks a parent chain, one query per level of the tree — warning; a recursive query would make it one)',
  poll: ' (a timed polling loop: one query per cycle, paced by its delay — warning)',
  rowWrite: ' (an update/upsert whose values come from the row: there is no single statement for N different values — warning)',
};

class NPlusOneModule extends BaseModule {
  constructor() {
    super(
      'nPlusOne',
      'N+1 query detector — database calls inside loops across Prisma, Sequelize, TypeORM, Mongoose, Knex, Drizzle, node-pg, MySQL',
    );
  }

  async run(result, config) {
    const projectRoot = config.projectRoot;
    // Shared walk replaced a private readdir sweep so --diff scans shrink the file set (KI #104).
    const files = this._collectFiles(projectRoot, SOURCE_EXTS, EXTRA_EXCLUDES);

    if (files.length === 0) {
      result.addCheck('n-plus-one:no-files', true, {
        severity: 'info',
        message: 'No JS/TS source files found — skipping',
      });
      return;
    }

    result.addCheck('n-plus-one:scanning', true, {
      severity: 'info',
      message: `Scanning ${files.length} JS/TS file(s)`,
    });

    let issues = 0;
    for (const file of files) {
      issues += this._scanFile(file, projectRoot, result);
    }

    result.addCheck('n-plus-one:summary', true, {
      severity: 'info',
      message: `N+1 scan: ${files.length} file(s), ${issues} issue(s)`,
    });
  }

  _scanFile(file, projectRoot, result) {
    let content;
    try { content = fs.readFileSync(file, 'utf-8'); } catch { return 0; }

    const rel = repoRelative(projectRoot, file);
    const lines = content.split(/\r?\n/);
    const masked = this._maskedLines(content);
    let issues = 0;
    const loopInfos = new Map();
    const modLets = moduleMutables(masked);

    // Build a depth-map: for each character index, how many braces
    // deep inside a loop we are. This lets us ask "is line N inside a
    // loop?" without parsing.
    const loopRanges = this._findLoopRanges(masked, this._isTestPath(rel));

    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];      // raw: the SQL literal, the knex table name
      const code = masked[i] || ''; // masked: every pattern match
      if (!code.trim()) continue;

      const loop = this._enclosingLoop(loopRanges, i, masked);
      if (loop == null) continue;
      const loopStart = loop.start;

      // Must be an awaited/chained call (to keep false-positive rate
      // low — synchronous reads of in-memory data aren't N+1).
      const hasAwait = /\bawait\b/.test(code);
      const hasThen = /\.(?:then|catch|finally)\s*\(/.test(code);
      if (!hasAwait && !hasThen) continue;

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
      const info = this._loopInfo(loopInfos, loop, loopRanges, masked, lines, rel, modLets);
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
      // `// n-plus-one-ok: <reason>` on the line or a comment line above vouches for this
      // line only; a bare marker suppresses nothing and is itself a warning.
      const ok = reasonedMarkerAt('n-plus-one-ok', lines, i, masked);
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
      // Offline: a seed, migration or one-shot script that no request reaches (see isOfflinePath). Parent walk:
      // `while (cur) { cur = (await find(cur)).parentId }` is a chain as deep as the tree, not as wide as the
      // data. Row write: an update/upsert whose values come from the row. Poll: a timer-paced loop whose query
      // reads no per-item value and which takes no element per pass.
      const offline = isOfflinePath(rel, content) && !REQUEST_SCALED_RE.test(iterable || '');
      const parentWalk = iterable == null && aloneInLoops && !perItem && info.chases.some((m) => wordRe(m[1]).test(ownCall));
      const rowWrite = /\.(?:update|upsert|updateOne)\($/.test(matched) && writesRowData(ownCall, info.vars);
      const poll = iterable == null && aloneInLoops && !perItem && !info.takesElement && info.timed;
      const shape = offline ? 'offline' : parentWalk ? 'parentWalk' : poll ? 'poll' : rowWrite ? 'rowWrite' : null;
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
  // resolved on the TOKEN stream: the header's parentheses are balanced, and
  // the body is whatever STATEMENT follows: a `{...}` block, or a braceless
  // single statement ending at its own `;`. The old scan took "the first `{`
  // after the header", so `for (x of xs) await q(x);` borrowed the next
  // `try {` or function body and blamed it.
  _findLoopRanges(masked, isTestFile) {
    const ranges = [];
    for (let i = 0; i < masked.length; i += 1) {
      for (const { re, kind } of LOOP_OPENERS) {
        const m = re.exec(masked[i]);
        if (!m) continue;
        // Test registrations defer their body only in test files; in shipped code
        // `test(async () => …)` inside a loop is just a call.
        if (kind === 'barrier' && !isTestFile) continue;
        if (kind === 'block') {
          const isDo = /^do\b/.test(m[0]);
          const col = isDo ? m.index + m[0].length - 1 : m.index + m[0].length - 1;
          const range = this._blockLoopRange(masked, i, col, isDo);
          if (range) ranges.push(range);
        } else if (kind === 'barrier-fn') {
          const range = this._blockLoopRange(masked, i, m.index + m[0].length - 1, false);
          if (range) ranges.push({ ...range, barrier: true, fnName: /([\w$]+)\s*\($/.exec(m[0])[1] });
        } else {
          const end = this._findCallbackEnd(masked, i, m.index + m[0].length - 1);
          if (end < 0) continue;
          ranges.push({ start: i, headerStart: i, end, ...(kind === 'barrier' ? { barrier: true } : {}) });
        }
      }
    }
    return ranges;
  }

  // Walk characters from (line, col). `visit(ch, line, col)` returns true to
  // stop; the walk returns the stop position, or null past the limit.
  _walk(masked, line, col, visit) {
    for (let i = line; i < masked.length && i < line + 200; i += 1) {
      const text = masked[i];
      for (let j = i === line ? col : 0; j < text.length; j += 1) {
        if (visit(text[j], i, j)) return { line: i, col: j };
      }
      if (visit('\n', i, text.length)) return { line: i, col: text.length };
    }
    return null;
  }

  _blockLoopRange(masked, line, col, isDo) {
    let at = { line, col };
    if (!isDo) {
      let depth = 0;
      const close = this._walk(masked, line, col, (ch) => {
        if (ch === '(') depth += 1;
        else if (ch === ')') { depth -= 1; return depth === 0; }
        return false;
      });
      if (!close) return null;
      at = { line: close.line, col: close.col + 1 };
    }
    // The first significant character after the header decides the body form.
    let first = null;
    this._walk(masked, at.line, at.col, (ch, l, c) => {
      if (/\s/.test(ch)) return false;
      first = { ch, line: l, col: c };
      return true;
    });
    if (!first) return null;
    if (first.ch === '{') return this._bracedRange(masked, line, first);
    // `do { } while (c);` closes with an empty body; `for (…);` too.
    if (first.ch === ';' || first.ch === '}') return { start: line, headerStart: line, end: line };
    // Braceless: one statement, ended by `;` at depth 0 or by a block that closes back to depth 0.
    let depth = 0;
    const end = this._walk(masked, first.line, first.col, (ch) => {
      if ('([{'.includes(ch)) depth += 1;
      else if (')]}'.includes(ch)) { depth -= 1; return depth <= 0 && ch === '}'; }
      return ch === ';' && depth === 0;
    });
    return end ? { start: line, headerStart: line, end: end.line } : null;
  }

  _bracedRange(masked, headerLine, open) {
    let depth = 0;
    const end = this._walk(masked, open.line, open.col, (ch) => {
      if (ch === '{') depth += 1;
      else if (ch === '}') { depth -= 1; return depth === 0; }
      return false;
    });
    return end ? { start: open.line, headerStart: headerLine, end: end.line } : null;
  }

  _namedAgain(masked, loop, decl) {
    const re = new RegExp(`(?<![\\w$.])${decl.fnName.replace(/\$/g, '\\$')}(?![\\w$])`, 'g');
    const body = masked.slice(loop.start, loop.end + 1).join('\n');
    return (body.match(re) || []).length > 1;
  }

  _findCallbackEnd(masked, startLine, openParenIdx) {
    let depth = 0;
    const end = this._walk(masked, startLine, openParenIdx, (ch) => {
      if (ch === '(') depth += 1;
      else if (ch === ')') { depth -= 1; return depth === 0; }
      return false;
    });
    return end ? end.line : -1;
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
  _loopInfo(cache, loop, ranges, masked, lines, rel, modLets) {
    const hit = cache.get(loop);
    if (hit) return hit;
    // Ancestors: loops around this one. A retry, a poll, a parent walk or a paging loop is a constant or a
    // per-pass cost ONLY when nothing around it multiplies it: inside a per-row loop it is N times that.
    const ancestors = ranges.filter((r) => !r.barrier && r !== loop && r.headerStart <= loop.headerStart && r.end >= loop.end);
    const header = masked.slice(Math.max(0, loop.headerStart - 1), loop.start + 1).join('\n');
    const body = masked.slice(loop.start, loop.end + 1).join('\n');
    const m = /\bfor\s*\(\s*let\s+([\w$]+)\s*=\s*\d+\s*;\s*\1\s*<=?\s*(?:\d{1,2}|[\w$.]*(?:RETR|ATTEMPT|TRIES)\w*)\s*(;|&&)/i.exec(header)
      || /\bwhile\s*\(\s*([\w$]+)\s*<=?\s*[A-Z_$.]*(?:RETR|ATTEMPT|TRIES)\w*\s*(\)|&&)/i.exec(header);
    const info = {
      aloneInLoops: ancestors.every((r) => iterableEvidence(masked, r, rel) === 'bounded'),
      iterable: loopIterable(masked, loop),
      // `i < MAX_RETRIES && rows[i]` is indexed by the data, not a retry count.
      retry: Boolean(m) && !(m[2] === '&&' && /\[|\.length/.test(header.slice(m.index + m[0].length).split(/[;)]/)[0])),
      vars: loopVars(masked.slice(loop.headerStart, loop.start + 1).join('\n')),
      chases: [...body.matchAll(/(?<![\w$.])([\w$]+(?:\??\.[\w$]+)*)\s*=\s*[\w$.?!]*\bparent\w*/g)],
      takesElement: TAKES_ELEMENT_RE.test(body),
      timed: /\bawait\s+(?:delay|sleep|wait|setTimeout)\w*\s*\(|\bnew\s+Promise\s*\([^)]*setTimeout/.test(body),
      analysis: analyseLoop(masked, lines, loop, modLets),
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
