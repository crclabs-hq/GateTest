'use strict';

/**
 * Statement readers for src/core/migration-analysis.js: each reads one destructive statement (or one that can
 * excuse it) from the token stream at `i` and pushes an event. Names follow SQL case rules (migration-tokens.js).
 */

const { qname, isWord, isPunct, spendBudget } = require('./migration-tokens');

const CREATE_MODS = new Set(['OR', 'REPLACE', 'UNIQUE', 'TEMP', 'TEMPORARY', 'UNLOGGED', 'GLOBAL', 'LOCAL', 'CONCURRENTLY', 'MATERIALIZED', 'RECURSIVE']);

function readAlter(toks, j) {
  let i = j;
  if (isWord(toks[i], 'IF') && isWord(toks[i + 1], 'EXISTS')) i += 2;
  if (isWord(toks[i], 'ONLY')) i += 1;
  const q = qname(toks, i);
  return q ? q.key : '';
}

function readSetNotNull(toks, i, alter, out) {
  let j = i + 1;
  if (isWord(toks[j], 'COLUMN')) j += 1;
  const col = qname(toks, j);
  if (!col) return;
  const k = col.next;
  if (isWord(toks[k], 'SET') && isWord(toks[k + 1], 'NOT') && isWord(toks[k + 2], 'NULL')) {
    out.destructive.push({ rule: 'set-notnull', line: toks[i].line, pos: i, table: alter || '', col: col.last, excused: false });
  }
}

// After `ALTER TABLE ... ADD`, these start something that is not a column (MySQL / T-SQL / Oracle may omit the COLUMN keyword).
const NOT_A_COLUMN = new Set(['COLUMN', 'CONSTRAINT', 'PRIMARY', 'FOREIGN', 'UNIQUE', 'CHECK', 'INDEX', 'KEY', 'FULLTEXT', 'SPATIAL', 'PARTITION', 'EXCLUDE', 'PERIOD', 'SYSTEM', 'IF']);
// Unambiguous top-level statement starters that never belong inside an ADD COLUMN definition at depth 0
// (unless immediately naming a referenced table, constraint, or collation).
const ADD_COLUMN_END_WORDS = new Set([
  'CREATE', 'ALTER', 'DROP', 'TRUNCATE', 'GRANT', 'REVOKE',
  'INSERT', 'SELECT', 'MERGE', 'COPY', 'LOAD', 'EXEC', 'EXECUTE', 'CALL',
  'RENAME', 'REPLACE',
]);
const IDENT_LEAD_WORDS = new Set(['REFERENCES', 'CONSTRAINT', 'COLLATE']);

/** Does token `k` at depth 0 start a new statement, ending an unterminated ADD COLUMN definition? */
function endsAddColumn(toks, k) {
  const t = toks[k];
  if (!t || t.t !== 'w') return false;
  const prev = toks[k - 1];
  if (prev && prev.t === 'w' && IDENT_LEAD_WORDS.has(prev.u)) return false;
  if (ADD_COLUMN_END_WORDS.has(t.u)) return true;
  if (t.u === 'COMMENT' && isWord(toks[k + 1], 'ON')) return true;
  if (!isStatementStartKeyword(toks, k)) return false;
  // Context-sensitive statement starters that can also appear inside column definitions when wrapped across lines:
  // ON DELETE / ON UPDATE, ON DELETE|UPDATE SET NULL|DEFAULT, CHARACTER SET, TIME[STAMP] WITH TIME ZONE / WITH (...).
  if ((t.u === 'DELETE' || t.u === 'UPDATE') && isWord(prev, 'ON')) return false;
  if (t.u === 'SET' && isWord(prev, 'DELETE', 'UPDATE', 'CHARACTER', 'CHAR')) return false;
  if (t.u === 'WITH' && (isWord(toks[k + 1], 'TIME') || isPunct(toks[k + 1], '('))) return false;
  return true;
}

function readAddColumn(toks, i, alter, out) {
  let j = i + 2;
  if (!isWord(toks[i + 1], 'COLUMN')) {
    // `ADD c INT NOT NULL` (the COLUMN keyword omitted) inside an ALTER TABLE statement.
    const nx = toks[i + 1];
    if (!alter || !nx || (nx.t !== 'w' && nx.t !== 'i') || (nx.t === 'w' && NOT_A_COLUMN.has(nx.u))) return;
    j = i + 1;
  }
  if (isWord(toks[j], 'IF') && isWord(toks[j + 1], 'NOT') && isWord(toks[j + 2], 'EXISTS')) j += 3;
  const col = qname(toks, j);
  if (!col) return;
  const topDefn = [];
  let depth = 0;
  for (let k = col.next; k < toks.length; k += 1) {
    const t = toks[k];
    if (isPunct(t, '(')) {
      if (depth === 0) topDefn.push(t);
      depth += 1;
      continue;
    }
    if (isPunct(t, ')')) {
      if (depth === 0) break;
      depth -= 1;
      continue;
    }
    if (depth === 0 && (isPunct(t, ',') || isPunct(t, ';') || isWord(t, 'ADD') || endsAddColumn(toks, k))) break;
    if (depth === 0) topDefn.push(t);
  }
  const has = (...seq) => topDefn.some((t, x) => seq.every((s, y) => isWord(topDefn[x + y], s)));
  // Column constraint `NOT NULL` at depth 0 — never the SQL predicate `IS NOT NULL` (e.g. WHERE or CHECK).
  const hasNotNull = topDefn.some((t, x) => isWord(t, 'NOT') && isWord(topDefn[x + 1], 'NULL') && !isWord(topDefn[x - 1], 'IS'));
  // serial types, identity columns, and GENERATED ALWAYS AS (...) STORED/VIRTUAL columns compute their own values for every row.
  let implicit = topDefn.some((t) => isWord(t) && /^(?:SMALL|BIG)?SERIAL[248]?$/.test(t.u))
    || has('GENERATED', 'ALWAYS', 'AS')
    || has('GENERATED', 'BY', 'DEFAULT', 'AS', 'IDENTITY');
  // The COLUMN keyword omitted (MySQL / T-SQL): computed (`GENERATED ... STORED`, `AS (expr)`) and `IDENTITY(1,1)` columns need no
  // default either.
  if (!isWord(toks[i + 1], 'COLUMN')) implicit = implicit || has('GENERATED') || has('IDENTITY') || topDefn.some((t) => isWord(t, 'AS'));
  if (hasNotNull && !has('DEFAULT') && !implicit) {
    out.destructive.push({ rule: 'add-notnull-no-default', line: toks[i].line, pos: i, table: alter || '', excused: false });
  }
}

function readDrop(toks, i, out) {
  if (isWord(toks[i + 1], 'COLUMN')) {
    out.destructive.push({ rule: 'drop-column', line: toks[i].line, pos: i, excused: false });
    return;
  }
  if (isWord(toks[i + 1], 'TABLE')) {
    let j = i + 2;
    let ifExists = false;
    if (isWord(toks[j], 'IF') && isWord(toks[j + 1], 'EXISTS')) { ifExists = true; j += 2; }
    const q = qname(toks, j) || { parts: [], key: '', last: '', next: j }; // a templated name still drops
    out.destructive.push({ rule: 'drop-table', line: toks[i].line, pos: i, name: q, ifExists, excused: false });
    return;
  }
  if (isWord(toks[i + 1], 'INDEX')) {
    let j = i + 2;
    if (isWord(toks[j], 'CONCURRENTLY')) j += 1;
    if (isWord(toks[j], 'IF') && isWord(toks[j + 1], 'EXISTS')) j += 2;
    const q = qname(toks, j);
    if (!q) return;
    const on = isWord(toks[q.next], 'ON') ? qname(toks, q.next + 1) : null;
    out.dropIndexes.push({ line: toks[i].line, pos: i, name: q.key, table: on ? on.key : '', excused: false });
  }
}

// Words that put TRUNCATE in a trigger's event list or a privilege list: `BEFORE|AFTER|INSTEAD OF|OR TRUNCATE`, `GRANT|REVOKE
// TRUNCATE ON t`, `GRANT SELECT, TRUNCATE`. There it names an event or a privilege; nothing is emptied.
const TRUNCATE_NAMES_AN_EVENT = new Set(['BEFORE', 'AFTER', 'OF', 'OR', 'GRANT', 'REVOKE']);

/** Is the TRUNCATE word at `i` an event or privilege name (trigger event list, GRANT/REVOKE) rather than a statement? */
function truncateIsEventName(toks, i) {
  const prev = toks[i - 1];
  if (prev && ((prev.t === 'w' && TRUNCATE_NAMES_AN_EVENT.has(prev.u)) || isPunct(prev, ','))) return true;
  return isWord(toks[i + 1], 'ON'); // `TRUNCATE ON t` can only be a privilege or event: ON is reserved, never a table
}

function readTruncate(toks, i, out) {
  if (truncateIsEventName(toks, i)) return;
  let j = i + 1;
  if (isWord(toks[j], 'TABLE')) j += 1;
  if (isWord(toks[j], 'ONLY')) j += 1;
  if (isPunct(toks[j], '(')) return; // MySQL TRUNCATE(x, d) is a function
  const q = qname(toks, j) || { parts: [], key: '', last: '', next: j };
  out.destructive.push({ rule: 'truncate', line: toks[i].line, pos: i, name: q, excused: false });
}

function readCreate(toks, i, out, top, ctx) {
  let j = i + 1;
  const mods = [];
  while (isWord(toks[j]) && CREATE_MODS.has(toks[j].u)) { mods.push(toks[j].u); j += 1; }
  const kind = toks[j] && toks[j].t === 'w' ? toks[j].u : '';
  if (!['TABLE', 'INDEX'].includes(kind)) return;
  j += 1;
  let ifNotExists = false;
  if (isWord(toks[j], 'IF') && isWord(toks[j + 1], 'NOT') && isWord(toks[j + 2], 'EXISTS')) { ifNotExists = true; j += 3; }
  const q = qname(toks, j);
  if (!q) return;
  const temporary = mods.includes('TEMP') || mods.includes('TEMPORARY');
  const rec = { kind: kind.toLowerCase(), key: q.key, last: q.last, pos: i, line: toks[i].line, top, plain: !ifNotExists && !temporary, temporary, table: '' };
  if (kind === 'INDEX') {
    // Cap 64 tokens for `ON <table>`: past it the table stays unknown, and an index with an unknown table never excuses a DROP INDEX (the firing side).
    for (let k = q.next; k < toks.length && k < q.next + 64 && !isPunct(toks[k], ';'); k += 1) {
      if (isWord(toks[k], 'CREATE')) break;
      if (isWord(toks[k], 'ON')) { const on = qname(toks, k + (isWord(toks[k + 1], 'ONLY') ? 2 : 1)); if (on) rec.table = on.key; break; }
    }
  }
  if (kind === 'TABLE' && !emptyNewTable(toks, q.next, ctx)) rec.plain = false; // not provably an empty table
  out.creates.push(rec);
}

/**
 * A table creation that is provably EMPTY when it ends: a column list, and nothing that copies rows or shape from elsewhere
 * (`AS SELECT`, `AS TABLE`, `LIKE x`), attaches existing data (`PARTITION OF`) or takes a parent's (`INHERITS`).
 */
// Keywords that begin a statement. At the start of a line, at depth 0, one of these ends the statement before it (a T-SQL or
// MySQL batch written without `;`): the next statement is then classified on its own.
const STMT_START = new Set(['INSERT', 'UPDATE', 'DELETE', 'MERGE', 'SELECT', 'WITH', 'ALTER', 'DROP', 'CREATE', 'TRUNCATE', 'COPY', 'LOAD', 'EXEC', 'EXECUTE', 'CALL', 'GRANT', 'REVOKE', 'SET', 'USE', 'BEGIN', 'COMMIT', 'DECLARE', 'IF', 'WHILE', 'PRINT', 'BULK', 'RENAME', 'REPLACE']);
const isStatementStartKeyword = (toks, k) => k > 0 && toks[k].t === 'w' && toks[k - 1].line < toks[k].line
  && (STMT_START.has(toks[k].u) || (toks[k].u === 'COMMENT' && isWord(toks[k + 1], 'ON'))); // `COMMENT ON` is a statement, `COMMENT 'x'` a table option

// What may follow the closing parenthesis of a column list and still be a plain, empty table: table options. A word that is not
// one of these (and not the value of an option) means the reader cannot classify the tail, and UNKNOWN IS NEVER EMPTY.
const OPTION_WORDS = new Set(['ENGINE', 'DEFAULT', 'CHARSET', 'CHARACTER', 'SET', 'COLLATE', 'COMMENT', 'AUTO_INCREMENT', 'ROW_FORMAT', 'TABLESPACE', 'WITH', 'WITHOUT', 'OIDS',
  'ON', 'COMMIT', 'DELETE', 'ROWS', 'PRESERVE', 'DROP', 'PARTITION', 'BY', 'RANGE', 'LIST', 'HASH', 'KEY', 'LINEAR', 'SUBPARTITION', 'SUBPARTITIONS', 'PARTITIONS', 'USING', 'STORAGE', 'DISK',
  'MEMORY', 'DATA', 'DIRECTORY', 'INDEX', 'MAX_ROWS', 'MIN_ROWS', 'AVG_ROW_LENGTH', 'CHECKSUM', 'DELAY_KEY_WRITE', 'PACK_KEYS', 'STATS_PERSISTENT', 'COMPRESSION', 'ENCRYPTION',
  'STRICT', 'WITHOUT', 'ROWID', 'LOGGED', 'UNLOGGED', 'TEMPORARY', 'FILEGROUP', 'TEXTIMAGE_ON', 'INMEMORY', 'LESS', 'THAN', 'MAXVALUE', 'IN', 'COLUMNS']);

/**
 * A table creation that is provably EMPTY when it ends: a column list, and nothing that copies rows or shape from elsewhere
 * (`AS SELECT`, MySQL `... SELECT`, `IGNORE|REPLACE SELECT`, `AS TABLE`, `LIKE x`), attaches existing data (`PARTITION OF`) or
 * takes a parent's (`INHERITS`). After the closing parenthesis only table options may follow; anything else, and any SELECT, EXECUTE,
 * VALUES or subquery, means NOT empty. The statement ends at `;` or at a depth-0 statement keyword that starts a line.
 */
function emptyNewTable(toks, from, ctx) {
  if (!isPunct(toks[from], '(') || isWord(toks[from + 1], 'LIKE')) return false;
  let depth = 0;
  let afterColumns = false;
  let value = false; // the next token is an option's value (`ENGINE = InnoDB`, `COLLATE utf8`)
  // The whole statement is read (no lookahead cap). The shared budget bounds the total; past it the analysis gives up and the
  // line-anchored fallback still blocks.
  for (let k = from; k < toks.length; k += 1) {
    spendBudget(ctx, 1);
    const t = toks[k];
    if (isPunct(t, ';')) return afterColumns; // a column list that never closed is malformed: unknown is never empty
    if (afterColumns && depth === 0 && isStatementStartKeyword(toks, k)) return true;
    if (isPunct(t, '(')) { depth += 1; if (!afterColumns && isWord(toks[k + 1], 'LIKE')) return false; } else if (isPunct(t, ')')) {
      depth -= 1;
      if (depth === 0) afterColumns = true;
    } else if (isWord(t, 'INHERITS') || (isWord(t, 'PARTITION') && isWord(toks[k + 1], 'OF'))) return false;
    else if (afterColumns && t.t === 'w') {
      if (isWord(t, 'SELECT', 'EXECUTE', 'EXEC', 'TABLE', 'AS', 'LIKE')) return false;
      if (depth === 0) {
        if (value) value = false;
        else if (OPTION_WORDS.has(t.u)) value = isWord(t, 'ENGINE', 'CHARSET', 'COLLATE', 'COMMENT', 'TABLESPACE', 'USING', 'ROW_FORMAT', 'COMPRESSION', 'ENCRYPTION', 'FILEGROUP', 'TEXTIMAGE_ON', 'STORAGE');
        else return false; // unknown is never empty
      }
    } else if (afterColumns && depth === 0 && isPunct(t, '=')) value = true;
    else if (afterColumns && depth === 0 && value && t.t !== 'p') value = false;
  }
  return afterColumns;
}

function readUpdate(toks, i, out, top) {
  let j = i + 1;
  if (isWord(toks[j], 'ONLY')) j += 1;
  const tbl = qname(toks, j);
  if (!tbl || !isWord(toks[tbl.next], 'SET')) return;
  const cols = new Set();
  let depth = 0;
  let expectCol = true;
  let where = 'none';
  let limited = false; // LIMIT / ORDER BY / OFFSET / FETCH: the UPDATE does not reach every row
  for (let k = tbl.next + 1; k < toks.length; k += 1) {
    const t = toks[k];
    if (isPunct(t, ';') || (depth === 0 && (isWord(t, 'UPDATE') || isStatementStartKeyword(toks, k)))) break;
    if (isPunct(t, '(')) depth += 1;
    else if (isPunct(t, ')')) depth -= 1;
    if (depth > 0) continue;
    if (isWord(t, 'LIMIT', 'ORDER', 'OFFSET', 'FETCH')) limited = true;
    if (isWord(t, 'WHERE')) { where = whereKind(toks, k + 1); break; }
    if (expectCol && (t.t === 'w' || t.t === 'i')) {
      const q = qname(toks, k);
      if (q && isPunct(toks[q.next], '=')) { cols.add(q.last); k = q.next; expectCol = false; continue; }
    }
    if (isPunct(t, ',')) expectCol = true;
  }
  out.updates.push({ pos: i, table: tbl.key, cols, where: limited ? 'other' : where, top });
}

/** The WHERE clause's meaning: `isnull:<col>` for exactly `<col> IS NULL`, otherwise `other`. */
function whereKind(toks, k) {
  const q = qname(toks, k);
  if (!q) return 'other';
  const a = toks[q.next];
  const b = toks[q.next + 1];
  const end = toks[q.next + 2];
  if (isWord(a, 'IS') && isWord(b, 'NULL') && (!end || isPunct(end, ';') || isStatementStartKeyword(toks, q.next + 2))) return `isnull:${q.last}`;
  return 'other';
}

function readNotNullCheck(toks, i, alter, out, top) {
  if (!alter || !isWord(toks[i + 1], 'CONSTRAINT')) return;
  const cname = qname(toks, i + 2);
  if (!cname || !isWord(toks[cname.next], 'CHECK') || !isPunct(toks[cname.next + 1], '(')) return;
  const cols = new Set();
  let depth = 0;
  for (let k = cname.next + 2; k < toks.length; k += 1) {
    const t = toks[k];
    if (isPunct(t, '(')) { depth += 1; continue; }
    if (isPunct(t, ')')) { if (depth === 0) { if (cols.size > 0) out.nnChecks.push({ table: alter, name: cname.key, cols, pos: i, top }); return; } depth -= 1; continue; }
    if (depth > 0) continue;
    if (isWord(t, 'OR', 'CASE', 'WHEN', 'ELSE') || (isWord(t, 'NOT') && !isWord(toks[k - 1], 'IS'))) return;
    if ((t.t === 'w' || t.t === 'i') && !isWord(t, 'AND', 'NOT', 'IS', 'NULL')) {
      const q = qname(toks, k);
      if (q && isWord(toks[q.next], 'IS') && isWord(toks[q.next + 1], 'NOT') && isWord(toks[q.next + 2], 'NULL')) { cols.add(q.last); k = q.next + 2; }
    }
  }
}

function readValidateConstraint(toks, i, alter, out, top) {
  const cname = alter && isWord(toks[i + 1], 'CONSTRAINT') ? qname(toks, i + 2) : null;
  if (cname) out.validates.push({ table: alter, name: cname.key, pos: i, top });
}

module.exports = { emptyNewTable, isStatementStartKeyword, STMT_START, readAlter, readSetNotNull, readAddColumn, readDrop, readTruncate, readCreate, readUpdate, readNotNullCheck, readValidateConstraint };
