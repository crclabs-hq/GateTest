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
  const defn = [];
  let depth = 0;
  for (let k = col.next; k < toks.length; k += 1) {
    const t = toks[k];
    if (isPunct(t, '(')) depth += 1;
    else if (isPunct(t, ')')) { if (depth === 0) break; depth -= 1; } else if (depth === 0 && (isPunct(t, ',') || isPunct(t, ';') || isWord(t, 'ADD'))) break;
    defn.push(t);
  }
  const has = (...seq) => defn.some((t, x) => seq.every((s, y) => isWord(defn[x + y], s)));
  // serial types and identity columns carry their own default (a sequence backfills every row).
  const implicit = defn.some((t) => isWord(t) && /^(?:SMALL|BIG)?SERIAL[248]?$/.test(t.u)) || has('GENERATED', 'ALWAYS', 'AS', 'IDENTITY') || has('GENERATED', 'BY', 'DEFAULT', 'AS', 'IDENTITY');
  if (has('NOT', 'NULL') && !has('DEFAULT') && !implicit) {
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

function readTruncate(toks, i, out) {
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
  const rec = { kind: kind.toLowerCase(), key: q.key, pos: i, line: toks[i].line, top, plain: !ifNotExists && !mods.includes('TEMP') && !mods.includes('TEMPORARY'), table: '' };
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
function emptyNewTable(toks, from, ctx) {
  if (!isPunct(toks[from], '(') || isWord(toks[from + 1], 'LIKE')) return false;
  let depth = 0;
  // The whole statement is read (no lookahead cap): it ends at `;` or at a depth-0 CREATE (a T-SQL batch without `;`).
  // The shared budget bounds the total; past it the analysis gives up and the line-anchored fallback still blocks.
  for (let k = from; k < toks.length; k += 1) {
    spendBudget(ctx, 1);
    const t = toks[k];
    if (isPunct(t, ';') || (depth === 0 && k > from && isWord(t, 'CREATE'))) return true;
    if (isPunct(t, '(')) { depth += 1; if (isWord(toks[k + 1], 'LIKE')) return false; } else if (isPunct(t, ')')) depth -= 1;
    else if (isWord(t, 'INHERITS') || (isWord(t, 'PARTITION') && isWord(toks[k + 1], 'OF'))) return false;
    else if (depth === 0 && isWord(t, 'AS') && (isWord(toks[k + 1], 'SELECT', 'TABLE', 'WITH', 'VALUES') || isPunct(toks[k + 1], '('))) return false;
  }
  return true;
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
    if (isPunct(t, ';') || (depth === 0 && isWord(t, 'UPDATE'))) break;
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
  if (isWord(a, 'IS') && isWord(b, 'NULL') && (!end || isPunct(end, ';'))) return `isnull:${q.last}`;
  return 'other';
}

module.exports = { emptyNewTable, readAlter, readSetNotNull, readAddColumn, readDrop, readTruncate, readCreate, readUpdate };
