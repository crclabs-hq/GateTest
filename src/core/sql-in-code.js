'use strict';

/**
 * The ONE extractor for SQL that lives in application code (Doctrine #4).
 *
 * Tallrig's provisioners run their DDL through `client.query(\`CREATE ROLE
 * ${...}\`)`, `this.exec(...)` and `execInDatabase(db, ...)`, not through a
 * migration directory, so the SQL rules never saw it. This reads the string
 * and template-literal arguments of those calls from a statement's RAW text
 * and returns the SQL, with each `${expr}` kept as text and its last
 * identifier reported as a key (`${client.escapeIdentifier(dbN)}` -> `dbN`),
 * so a CREATE and the DROP / REVOKE that answers it can be paired by the
 * value they name. Everything that reads SQL out of code (the role index, the
 * CONNECT rule, the compensation rule) goes through here.
 */

// Every call path in a statement: `client.query(`, `this.runSql(`, `prisma.$executeRaw`...``.
const CALL_PATH_RE = /(?:^|[\s(!;,=])((?:[\w$]+\??\.)*[\w$]+)\s*([(`])/g;
// A database callee is an ALLOWLIST, not a name that happens to contain "sql" or "exec":
//   - generic verbs (query, execute, exec, raw, unsafe) on a database-looking receiver;
//   - methods whose whole name is the statement runner (runSql, runQuery, execSql, execInDatabase);
//   - prisma's $executeRaw / $queryRaw (and the Unsafe forms), plain or tagged;
//   - the tag `sql` / `postgres` / `pg` (postgres.js, drizzle).
// highlightSql(), querySelector(), execFile(), useQuery(), execa(), RegExp.exec() are not on it.
const GENERIC_VERBS = new Set(['query', 'execute', 'exec', 'raw', 'unsafe']);
const NAMED_RUNNERS_RE = /^(?:run|exec|execute)(?:sql|query)$|^execindatabase$|^\$(?:execute|query)raw(?:unsafe)?$/i;
const SQL_TAGS = new Set(['sql', 'postgres', 'pg']);
// Single letters / short forms are the usual name of the client a withClient(async (c) => ...) callback receives.
const DB_RECEIVER_RE = /^(?:this|c|cx|cn|cl|q|t|client|pool|db|conn|connection|tx|trx|knex|sequelize|prisma|sql|pg|pgpool|database|session|admin|transaction|[\w$]*(?:client|pool|conn|connection|knex|db|datasource|queryrunner|manager))$/i;

/** Is the call path (`a.b.c`) one that runs SQL? `delim` is '(' or '`'. */
function isDbCallee(path, delim, extraTags) {
  const segs = path.replace(/\?/g, '').split('.');
  const last = segs[segs.length - 1];
  if (NAMED_RUNNERS_RE.test(last)) return true;
  if (delim === '`' && (SQL_TAGS.has(last.toLowerCase()) || (extraTags && extraTags.has(last)))) return true;
  if (GENERIC_VERBS.has(last.toLowerCase())) return segs.length > 1 && DB_RECEIVER_RE.test(segs[segs.length - 2]);
  return false;
}

// A string is SQL when, after whitespace and comments, it starts with a SQL verb.
const SQL_START_RE = /^(?:CREATE|ALTER|DROP|GRANT|REVOKE|INSERT|UPDATE|DELETE|SELECT|SET|RESET|COMMENT|BEGIN)\b/i;
// 'CREATE ROLE ' + role + ' LOGIN'  ->  'CREATE ROLE ${role} LOGIN' (so the value it names is a key).
const CONCAT_MID_RE = /(['"])\s*\+\s*([A-Za-z_$][\w$.]*)\s*\+\s*(['"])/g;
const CONCAT_END_RE = /(['"])\s*\+\s*([A-Za-z_$][\w$.]*)(?=\s*[,)])/g;

/** Does this literal read as SQL: starts, after whitespace / comments, with a SQL verb? */
function isSqlShaped(body) {
  return SQL_START_RE.test(String(body).slice(leadingTriviaEnd(String(body))));
}

/**
 * Index just past the leading whitespace, `/* *\/` blocks and `--` / `//` line comments of `s`.
 * A scanner, not `^(?:\s+|…|--[^\n]*(?:\n|$)|…)+`: that regex split every blank run and every
 * comment body two ways (nested quantifier, exponential when anything follows). Linear here.
 */
function leadingTriviaEnd(s) {
  let i = 0;
  while (i < s.length) {
    if (/\s/.test(s[i])) { i += 1; continue; }
    const two = s.slice(i, i + 2);
    if (two === '/*') {
      const close = s.indexOf('*/', i + 2);
      if (close === -1) break;
      i = close + 2;
    } else if (two === '--' || two === '//') {
      const nl = s.indexOf('\n', i);
      i = nl === -1 ? s.length : nl + 1;
    } else break;
  }
  return i;
}

/** Is there a call to a database runner (allowlist above) in this masked statement? */
function hasSqlCallee(masked, extraTags) {
  CALL_PATH_RE.lastIndex = 0;
  let m;
  while ((m = CALL_PATH_RE.exec(masked)) !== null) {
    if (isDbCallee(m[1], m[2], extraTags)) return true;
  }
  return false;
}

/** The path of the first database runner call in the statement (`pool.query`, `admin`), or null. */
function dbCalleePath(masked, extraTags) {
  CALL_PATH_RE.lastIndex = 0;
  let m;
  while ((m = CALL_PATH_RE.exec(masked)) !== null) if (isDbCallee(m[1], m[2], extraTags)) return m[1];
  return null;
}

/** The runner path when the statement is a tagged template on a database tag, else null. */
function sqlTagPath(masked, extraTags) {
  const m = /^(?:(?:const|let|var)\s+[\w$]+\s*=\s*)?(?:await\s+)?((?:[\w$]+\??\.)*[\w$]+)\s*`/.exec(masked.trim());
  return m && isDbCallee(m[1], '`', extraTags) ? m[1] : null;
}

/** Names bound to a postgres.js instance in this file (`const admin = postgres(url)`), usable as tags. */
function detectSqlTags(text) {
  const tags = new Set();
  for (const m of String(text).matchAll(/(?:const|let|var)\s+([\w$]+)\s*=\s*(?:await\s+)?(?:postgres|pg|neon)\s*\(/g)) tags.add(m[1]);
  return tags;
}

/** Quoted-literal pieces of `text` (', ", `), with their contents. */
function literals(text) {
  const out = [];
  for (let i = 0; i < text.length; i += 1) {
    const q = text[i];
    if (q !== "'" && q !== '"' && q !== '`') continue;
    let j = i + 1;
    let depth = 0;
    for (; j < text.length; j += 1) {
      if (text[j] === '\\') { j += 1; continue; }
      if (q === '`' && text[j] === '$' && text[j + 1] === '{') { depth += 1; j += 1; continue; }
      if (depth > 0) { if (text[j] === '}') depth -= 1; continue; }
      if (text[j] === q) break;
    }
    out.push({ body: text.slice(i + 1, j), at: i });
    i = j;
  }
  return out;
}

/** Last identifier of each `${...}` in `sql`: the value the statement names. */
function keysOf(sql) {
  const keys = new Set();
  for (const m of sql.matchAll(/\$\{([^}]*)\}/g)) {
    const ids = m[1].match(/[A-Za-z_$][\w$]*/g);
    if (ids) keys.add(ids[ids.length - 1]);
  }
  return keys;
}

/**
 * SQL strings passed to a query-like call in one statement.
 * @param {string} masked statement text with literals blanked (to find the callee)
 * @param {string} raw    the same statement, raw
 * @returns {Array<{sql:string, keys:Set<string>}>}
 */
function sqlInStatement(masked, raw, extraTags) {
  if (!hasSqlCallee(masked, extraTags)) return [];
  const joined = raw.replace(CONCAT_MID_RE, '${$2}').replace(CONCAT_END_RE, '${$2}$1');
  return literals(joined)
    .filter((l) => isSqlShaped(l.body))
    .map((l) => ({ sql: l.body, keys: keysOf(l.body) }));
}

/** Every SQL string in a file's raw lines, with its 1-based line. */
function sqlInSource(masked, raw, statements, extraTags) {
  const out = [];
  for (const st of statements) {
    for (const s of sqlInStatement(st.m, st.r, extraTags)) out.push({ ...s, line: st.line + 1 });
  }
  return out;
}

module.exports = { leadingTriviaEnd, sqlInStatement, sqlInSource, keysOf, literals, isSqlShaped, hasSqlCallee, isDbCallee, sqlTagPath, detectSqlTags, dbCalleePath };
