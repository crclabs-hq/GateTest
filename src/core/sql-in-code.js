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

// Any call whose name says SQL: query, exec, execute, runSql, execInDatabase, this.pool.query, and a
// tagged template (postgres.js `sql`...``).
const SQL_CALLEE_RE = /(?:^|[.\s(])[\w$]*(?:sql|query|exec|unsafe)[\w$]*\s*[(`]/i;
// 'CREATE ROLE ' + role + ' LOGIN'  ->  'CREATE ROLE ${role} LOGIN' (so the value it names is a key).
const CONCAT_MID_RE = /(['"])\s*\+\s*([A-Za-z_$][\w$.]*)\s*\+\s*(['"])/g;
const CONCAT_END_RE = /(['"])\s*\+\s*([A-Za-z_$][\w$.]*)(?=\s*[,)])/g;
const SQL_WORD_RE = /\b(?:CREATE|DROP|ALTER|GRANT|REVOKE|SELECT|INSERT|SET)\b/i;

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
function sqlInStatement(masked, raw) {
  if (!SQL_CALLEE_RE.test(masked)) return [];
  const joined = raw.replace(CONCAT_MID_RE, '${$2}').replace(CONCAT_END_RE, '${$2}$1');
  return literals(joined)
    .filter((l) => SQL_WORD_RE.test(l.body))
    .map((l) => ({ sql: l.body, keys: keysOf(l.body) }));
}

/** Every SQL string in a file's raw lines, with its 1-based line. */
function sqlInSource(masked, raw, statements) {
  const out = [];
  for (const st of statements) {
    for (const s of sqlInStatement(st.m, st.r)) out.push({ ...s, line: st.line + 1 });
  }
  return out;
}

module.exports = { sqlInStatement, sqlInSource, keysOf, literals };
