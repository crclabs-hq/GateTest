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
const HTTP_HANDLER_RE = /\bexport\s+(?:async\s+)?function\s+(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS|handler)\b|\bexport\s+(?:const|let)\s+(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS|handler)\b|\bexport\s+default\s+(?:async\s+)?(?:function\b[^(]*)?\(\s*(?:req|request|_req)\b|\b(?:NextRequest|NextApiRequest|NextApiResponse)\b|\b(?:router|app|server)\s*\.\s*(?:get|post|put|patch|delete|use|all)\s*\(|\bmodule\.exports\s*=\s*(?:async\s*)?\(\s*req\b/;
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

// The text of the call whose `(` is at `open`, balanced on the MASKED lines (so a paren in a
// string cannot unbalance it) but read from the RAW ones (a `${x.id}` in a template, a SQL
// literal). At most 60 lines.
function callText(masked, lines, line, open) {
  let depth = 0;
  let out = '';
  for (let i = line; i < masked.length && i < line + 60; i += 1) {
    const text = masked[i];
    const raw = lines[i] || '';
    for (let j = i === line ? open : 0; j < text.length; j += 1) {
      out += raw[j] === undefined ? text[j] : raw[j];
      if (text[j] === '(') depth += 1;
      else if (text[j] === ')') { depth -= 1; if (depth === 0) return out; }
    }
    out += '\n';
  }
  return out;
}

// ---- Per-item values ----------------------------------------------------------------------
// A query is per-item when it READS a value that came from an element of a collection inside
// the loop: the loop variable, `rows[i]`, `queue.shift()/pop()`, or anything derived from them.
const INDEXED_RE = /[\w$)\]]\s*\[(?=\s*[^\]\s])(?!\s*\d+\s*\])(?![^\]]*\.length\s*-\s*1\s*\])/;
const TAKES_ELEMENT_RE = new RegExp(`\\.(?:shift|pop|splice)\\s*\\(|\\.at\\s*\\((?!\\s*-1\\s*\\))|${INDEXED_RE.source}`);
function bindingNames(lhs) { return lhs.match(/[A-Za-z_$][\w$]*/g) || []; }
function perItemVars(masked, loop, seeds) {
  const tainted = new Set(seeds);
  const body = masked.slice(loop.headerStart, loop.end + 1);
  for (let pass = 0; pass < 3; pass += 1) {
    for (let k = 0; k < body.length; k += 1) {
      const m = /^\s*(?:(?:const|let|var)\s+)?(\{[^}]*\}|\[[^\]]*\]|[A-Za-z_$][\w$]*)\s*(?::[^=]+?)?=(?![=>])\s*(.*)$/.exec(body[k]);
      if (!m) continue;
      const rhs = `${m[2]}\n${body[k + 1] || ''}\n${body[k + 2] || ''}`.split(';')[0];
      if (TAKES_ELEMENT_RE.test(rhs) || [...tainted].some((v) => wordRe(v).test(rhs))) bindingNames(m[1]).forEach((n) => tainted.add(n));
    }
  }
  return tainted;
}
function readsPerItem(callSrc, tainted) {
  return INDEXED_RE.test(callSrc) || [...tainted].some((v) => wordRe(v).test(callSrc));
}
// Identifiers the loop assigns, per assignment line (`x = …`, `x += …`, `x++`).
function assignsTo(masked, loop, name) {
  const re = new RegExp(`(?<![\\w$.])${name.replace(/\$/g, '\\$')}\\s*(?:\\+\\+|--|[-+*/%]?=(?![=>]))`);
  return masked.slice(loop.start, loop.end + 1).some((l) => re.test(l));
}
// Variables that receive an awaited query result in the loop body, and variables assigned from them.
function batchVars(masked, loop) {
  const out = new Set();
  const body = masked.slice(loop.start, loop.end + 1);
  for (const l of body) {
    const m = /^\s*(?:(?:const|let|var)\s+)?([A-Za-z_$][\w$]*)\s*(?::[^=]+?)?=\s*await\b/.exec(l);
    if (m) out.add(m[1]);
  }
  for (let pass = 0; pass < 3; pass += 1) {
    for (const l of body) {
      const m = /^\s*(?:(?:const|let|var)\s+)?([A-Za-z_$][\w$]*)\s*(?::[^=]+?)?=(?![=>])\s*(.*)$/.exec(l);
      if (m && [...out].some((v) => wordRe(v).test(m[2]))) out.add(m[1]);
      // `for (const child of children) … frontier.push(child.id)`: the loop variable of a loop over a batch.
      const each = /\bfor\s*\(\s*(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s+of\s+([A-Za-z_$][\w$]*)\s*\)/.exec(l);
      if (each && out.has(each[2])) out.add(each[1]);
      const push = /^\s*([A-Za-z_$][\w$]*)\s*\.\s*(?:push|add)\s*\((.*)\)/.exec(l);
      if (push && [...out].some((v) => wordRe(v).test(push[2]))) out.add(push[1]);
    }
  }
  return out;
}

// ---- Paging loops --------------------------------------------------------------------------
// A loop with no collection to walk (`while`, `do`, `for (;;)`) is a PAGING loop only by structure:
//   (1) the page fetch does not read a per-item value, and its page size is not one;
//   (2) the loop ADVANCES what the fetch reads (`skip`/`offset`/`cursor`/`OFFSET`/`gt:` names a variable
//       the loop assigns), or ENDS on the fetched batch (`R.length` tested next to a `break`/`return`/
//       `hasMore`, or `R` in the loop condition, for the result `R` of the fetch).
// `take: 1` alone proves nothing. A set-based write (`id: { in: batch }`) counts only
// when it names a batch fetched in THIS loop (or a variable derived from one) and reads no per-item value.
const CURSOR_EXPR_RES = [
  /\b(?:skip|offset|cursor|after|gt|gte)\s*:\s*([^,}\n]+)/g,
  /\b(?:skip|offset|cursor)\s*(?=[,}])/g,
  /\.(?:skip|offset)\s*\(([^)]*)\)/g,
  /\bOFFSET\s+\$?\{?([\w$.]+)/g,
];
const PAGE_MARK_RE = /\b(?:take|skip|cursor|limit|offset)\b|\.(?:limit|take|skip|offset)\s*\(|\bLIMIT\b|\bOFFSET\b/;
function pageSizeIsOne(call) {
  return /\b(?:take|limit)\s*:\s*1\b(?!\d)|\.(?:limit|take)\s*\(\s*1\s*\)|\bLIMIT\s+1\b/i.test(call);
}
function advances(call, masked, loop) {
  for (const re of CURSOR_EXPR_RES) {
    for (const m of call.matchAll(re)) {
      const names = (m[1] === undefined ? m[0] : m[1]).match(/[A-Za-z_$][\w$]*/g) || [];
      if (names.some((n) => assignsTo(masked, loop, n))) return true;
    }
  }
  return false;
}
function endsOnBatch(callSrc, resultVar, masked, lines, loop) {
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
  const written = `${blockAfter(callSrc, 'data')} ${blockAfter(callSrc, 'update')} ${blockAfter(callSrc, 'create')}`;
  return vars.some((v) => new RegExp(`(?<![\\w$.])${v.replace(/\$/g, '\\$')}(?![\\w$])`).test(written));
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
      // Ancestors: loops around this one. A retry, a poll, a parent walk or a paging loop is a constant or
      // a per-pass cost ONLY when nothing around it multiplies it: inside a per-row loop it is N times that.
      const ancestors = loopRanges.filter((r) => !r.barrier && r !== loop && r.headerStart <= loop.headerStart && r.end >= loop.end);
      const aloneInLoops = ancestors.every((r) => iterableEvidence(masked, r, rel) === 'bounded');
      const iterable = loopIterable(masked, loop);
      const ownCall = masked[i][end - 1] === '(' ? callText(masked, lines, i, end - 1) : this._templateText(lines, i);
      const tainted = perItemVars(masked, loop, loopVars(masked.slice(loop.headerStart, loop.start + 1).join('\n')));
      const perItem = readsPerItem(ownCall, tainted);
      const retry = (() => {
        const m = /\bfor\s*\(\s*let\s+([\w$]+)\s*=\s*\d+\s*;\s*\1\s*<=?\s*(?:\d{1,2}|[\w$.]*(?:RETR|ATTEMPT|TRIES)\w*)\s*(;|&&)/i.exec(header)
          || /\bwhile\s*\(\s*([\w$]+)\s*<=?\s*[A-Z_$.]*(?:RETR|ATTEMPT|TRIES)\w*\s*(\)|&&)/i.exec(header);
        // `i < MAX_RETRIES && rows[i]` is indexed by the data, not a retry count.
        return Boolean(m) && !(m[2] === '&&' && /\[|\.length/.test(header.slice(m.index + m[0].length).split(/[;)]/)[0]));
      })();
      const bounded = retry && aloneInLoops;
      // A paging loop, proven by structure (see `advances` / `endsOnBatch`): the loop IS the batching.
      let paged = false;
      if (iterable == null && aloneInLoops && !perItem) {
        const pageFetch = PAGE_MARK_RE.test(ownCall) && !pageSizeIsOne(ownCall)
          && (advances(ownCall, masked, loop) || endsOnBatch(ownCall, resultVarOf(masked, i), masked, lines, loop));
        const batches = batchVars(masked, loop);
        const setOfBatch = setBasedBatchArg(ownCall).some((n) => batches.has(n) && !tainted.has(n));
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
      const chases = [...masked.slice(loop.start, loop.end + 1).join('\n')
        .matchAll(/(?<![\w$.])([\w$]+(?:\??\.[\w$]+)*)\s*=\s*[\w$.?!]*\bparent\w*/g)];
      const parentWalk = iterable == null && aloneInLoops && chases.some((m) => wordRe(m[1]).test(ownCall));
      const rowWrite = /\.(?:update|upsert|updateOne)\($/.test(matched) && writesRowData(ownCall, loopVars(masked.slice(loop.headerStart, loop.start + 1).join('\n')));
      const loopBody = masked.slice(loop.start, loop.end + 1).join('\n');
      const poll = iterable == null && aloneInLoops && !perItem && !TAKES_ELEMENT_RE.test(loopBody)
        && /\bawait\s+(?:delay|sleep|wait|setTimeout)\w*\s*\(|\bnew\s+Promise\s*\([^)]*setTimeout/.test(loopBody);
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

  _flag(result, name, details) {
    result.addCheck(name, false, details);
    return 1;
  }
}

module.exports = NPlusOneModule;
