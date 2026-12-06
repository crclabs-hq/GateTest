'use strict';

/**
 * SQL reading, step two: what a migration file DOES, in token order, under every dialect reading, unioned
 * (src/core/migration-tokens.js). Destructive events carry `excused` when a TOP-LEVEL statement of the same file
 * earns the exemption. Statement readers live in src/core/migration-readers.js.
 */

const { tokenize, qname, isWord, isPunct, READINGS, spendBudget } = require('./migration-tokens');
const {
  emptyNewTable, isStatementStartKeyword, readAlter, readSetNotNull, readAddColumn, readDrop, readTruncate, readCreate, readUpdate, readNotNullCheck, readValidateConstraint,
} = require('./migration-readers');

const ROUTINE_KINDS = new Set(['FUNCTION', 'PROCEDURE', 'TRIGGER', 'EVENT']);
// An ACCEPT list: a table is provably empty at ADD COLUMN only if EVERY top-level statement since its creation is
// positively one of these. Anything else (INSERT anywhere, SELECT, CALL, EXECUTE, DO, COPY, a backslash meta-command,
// CREATE FUNCTION / TRIGGER / RULE / VIEW, DROP, an unclassified statement) may fill it, directly or by a trigger.
const HARMLESS_SIMPLE = new Set(['COMMENT', 'GRANT', 'REVOKE', 'SET', 'RESET', 'BEGIN', 'COMMIT', 'END', 'START', 'ROLLBACK', 'ABORT', 'SAVEPOINT', 'RELEASE']);
const HARMLESS_CREATE = new Set(['INDEX', 'TYPE', 'EXTENSION', 'SEQUENCE', 'SCHEMA', 'POLICY']);

/**
 * What a migration file DOES, in token order, under every reading, unioned: destructive events (each with
 * `excused`) and DROP INDEX events. An excuse is earned only by a TOP-LEVEL statement of the same file: not one inside a
 * DO block, a dollar-quoted body, a routine body, a conditional or an EXECUTE string.
 * { destructive: [{ rule, line, excused, ... }], dropIndexes: [{ line, excused, ... }] }
 */
function analyzeSql(text) {
  const merged = { destructive: new Map(), dropIndexes: new Map(), tempTables: null };
  const keep = (map, key, ev) => {
    const prior = map.get(key);
    if (!prior) map.set(key, ev);
    else if (!ev.excused) map.set(key, { ...prior, ...ev, excused: false });
  };
  for (const reading of READINGS) {
    const an = analyzeTokens(tokenize(text, reading));
    for (const ev of an.destructive) keep(merged.destructive, `${ev.rule}:${ev.line}`, ev);
    for (const di of an.dropIndexes) keep(merged.dropIndexes, `${di.line}`, di);
    const rt = new Map();
    for (const c of an.creates) {
      if (c.top && c.kind === 'table' && c.temporary && c.last) {
        const k = c.last.toLowerCase();
        if (!rt.has(k) || c.line < rt.get(k)) rt.set(k, c.line);
      }
    }
    if (merged.tempTables === null) merged.tempTables = rt;
    else {
      for (const [k, line] of merged.tempTables) {
        if (!rt.has(k)) merged.tempTables.delete(k);
        else if (rt.get(k) > line) merged.tempTables.set(k, rt.get(k));
      }
    }
  }
  return { destructive: [...merged.destructive.values()], dropIndexes: [...merged.dropIndexes.values()], tempTables: merged.tempTables || new Map() };
}

function analyzeTokens(toks) {
  const out = { destructive: [], creates: [], updates: [], dropIndexes: [], others: [], nnChecks: [], validates: [] }; // others: positions of top-level statements not on the accept list
  let depth = 0;
  let alter = null; // the table named by the ALTER statement being read
  let alterTop = false;
  const tags = []; // open dollar quotes
  let routine = 0; // BEGIN/CASE nesting inside a routine body that has no dollar quote (MySQL)
  let routineOpen = false;
  let prev = null;
  let txn = { creates: 0, updates: 0, nnChecks: 0, validates: 0 }; // where the current (uncommitted) transaction began
  const ctx = { steps: 0, max: 60 * toks.length + 100000 }; // shared budget for the readers' lookahead
  for (let i = 0; i < toks.length; i += 1) {
    const tk = toks[i];
    const wasAtStart = prev === null || isPunct(prev, ';');
    // A statement keyword that starts a line at depth 0 starts a new statement even without `;` (a T-SQL or MySQL batch): it is
    // classified for the accept list, unless it only continues an ALTER TABLE statement (ALTER COLUMN, DROP COLUMN, SET DEFAULT ...).
    const lineStart = tk.t === 'w' && !wasAtStart && depth === 0 && tags.length === 0 && !routineOpen && !tk.e
      && isStatementStartKeyword(toks, i) && !continuesAlter(toks, i, alter);
    if (lineStart) { alter = null; alterTop = false; }
    if (wasAtStart && !isPunct(tk, ';') && tags.length === 0 && !routineOpen && !tk.e && tk.t !== 'w') out.others.push(i); // `\copy`, `(`, a string: unclassified
    if (tk.t === 'p') {
      if (tk.v === '(') depth += 1;
      else if (tk.v === ')') depth = Math.max(0, depth - 1);
      else if (tk.v === ';') { depth = 0; alter = null; alterTop = false; } else if (tk.v === '$$') {
        if (tags.length && tags[tags.length - 1] === tk.tag) tags.pop(); else tags.push(tk.tag);
      }
      prev = tk;
      continue;
    }
    if (tk.t !== 'w') { prev = tk; continue; }
    const top = wasAtStart && tags.length === 0 && !routineOpen && !tk.e;
    if ((top || lineStart) && !harmlessStatement(toks, i, ctx)) out.others.push(i);
    if (routineOpen) routine = trackRoutine(toks, i, routine, () => { routineOpen = false; });
    if (top) {
      const kind = txnKind(toks, i);
      if (kind === 'begin' || kind === 'commit') txn = { creates: out.creates.length, updates: out.updates.length, nnChecks: out.nnChecks.length, validates: out.validates.length };
      else if (kind === 'rollback') {
        // Everything since the last commit point was undone: it earns no exemption.
        for (let k = txn.creates; k < out.creates.length; k += 1) out.creates[k].top = false;
        for (let k = txn.updates; k < out.updates.length; k += 1) out.updates[k].top = false;
        for (let k = txn.nnChecks; k < out.nnChecks.length; k += 1) out.nnChecks[k].top = false;
        for (let k = txn.validates; k < out.validates.length; k += 1) out.validates[k].top = false;
      }
    }
    if (tk.u === 'ALTER' && isWord(toks[i + 1], 'TABLE')) { alter = readAlter(toks, i + 2); alterTop = top || lineStart; } else if (tk.u === 'ALTER') readSetNotNull(toks, i, alter, out);
    else if (tk.u === 'ADD') { readAddColumn(toks, i, alter, out); readNotNullCheck(toks, i, alter, out, alterTop); } else if (tk.u === 'VALIDATE') readValidateConstraint(toks, i, alter, out, alterTop);
    else if (tk.u === 'DROP') readDrop(toks, i, out);
    else if (tk.u === 'TRUNCATE') readTruncate(toks, i, out);
    else if (tk.u === 'CREATE') {
      readCreate(toks, i, out, top, ctx);
      if (top && startsRoutineWithBody(toks, i, ctx)) { routineOpen = true; routine = 0; }
    } else if (tk.u === 'UPDATE' && depth === 0) readUpdate(toks, i, out, top);
    prev = tk;
  }
  applyExcuses(out);
  return out;
}

/** Is the top-level statement starting at `i` positively one that cannot put rows in a table? */
function harmlessStatement(toks, i, ctx) {
  const u = toks[i].u;
  // Anything that changes how an unqualified name resolves is not harmless: after it `t` may be another, populated table.
  if ((u === 'SET' || u === 'RESET') && changesNameResolution(toks, i)) return false;
  if (HARMLESS_SIMPLE.has(u)) return true;
  if (u === 'CREATE') {
    let j = i + 1;
    while (isWord(toks[j]) && ['UNIQUE', 'CONCURRENTLY', 'UNLOGGED', 'GLOBAL', 'LOCAL', 'TEMP', 'TEMPORARY'].includes(toks[j].u)) j += 1;
    if (isWord(toks[j]) && HARMLESS_CREATE.has(toks[j].u)) return true;
    if (!isWord(toks[j], 'TABLE')) return false;
    j += 1;
    if (isWord(toks[j], 'IF') && isWord(toks[j + 1], 'NOT') && isWord(toks[j + 2], 'EXISTS')) j += 3;
    const q = qname(toks, j);
    return Boolean(q) && emptyNewTable(toks, q.next, ctx); // a plain creation with a column list holds no rows
  }
  if (u === 'ALTER' && isWord(toks[i + 1], 'TABLE')) {
    // The whole statement is read, one pass (no lookahead cap): a long ADD COLUMN list does not hide a later ATTACH PARTITION.
    // Table swaps (RENAME TO, EXCHANGE / SWAP, MERGE / SPLIT / REORGANIZE PARTITION) change which table a name means.
    for (let k = i + 2; k < toks.length && !isPunct(toks[k], ';'); k += 1) {
      spendBudget(ctx, 1);
      if (isStatementStartKeyword(toks, k) && !continuesAlter(toks, k, true)) break; // the next statement of a batch
      if (isWord(toks[k], 'ATTACH', 'INHERIT', 'EXCHANGE', 'SWAP', 'REORGANIZE') || (isWord(toks[k], 'ENABLE') && isWord(toks[k + 1], 'TRIGGER', 'ALWAYS', 'REPLICA'))
        || (isWord(toks[k], 'SET') && isWord(toks[k + 1], 'SCHEMA')) || (isWord(toks[k], 'RENAME') && isWord(toks[k + 1], 'TO', 'AS'))
        || (isWord(toks[k], 'MERGE', 'SPLIT') && isWord(toks[k + 1], 'PARTITION', 'PARTITIONS'))) return false;
    }
    return true;
  }
  return false;
}

/**
 * `SET [LOCAL|SESSION] <target>` or `RESET <target>` where the target, unquoted and lower-cased, is search_path, schema or
 * current_schema (also `CURRENT SCHEMA`), or RESET ALL: the name a bare `t` means can change. SET ROLE and the like stay.
 */
function changesNameResolution(toks, i) {
  let j = i + 1;
  if (isWord(toks[j], 'LOCAL', 'SESSION')) j += 1;
  const w = toks[j];
  if (!w || (w.t !== 'w' && w.t !== 'i')) return false;
  const name = w.v.toLowerCase();
  if (name === 'search_path' || name === 'schema' || name === 'current_schema') return true;
  if (name === 'current' && isWord(toks[j + 1], 'SCHEMA')) return true;
  return toks[i].u === 'RESET' && name === 'all';
}

const OBJECTS = new Set(['TABLE', 'INDEX', 'SEQUENCE', 'TYPE', 'VIEW', 'SCHEMA', 'ROLE', 'DATABASE', 'FUNCTION', 'EXTENSION', 'DOMAIN', 'POLICY', 'SYSTEM', 'USER', 'PROCEDURE', 'TRIGGER']);
const DROP_CLAUSES = new Set(['COLUMN', 'CONSTRAINT', 'INDEX', 'DEFAULT', 'NOT', 'PRIMARY', 'FOREIGN', 'UNIQUE', 'CHECK', 'KEY', 'PARTITION', 'IF', 'IDENTITY', 'EXPRESSION']);
const SET_CLAUSES = new Set(['DEFAULT', 'NOT', 'NULL', 'SCHEMA', 'DATA', 'STORAGE', 'STATISTICS', 'TABLESPACE', 'WITH', 'WITHOUT', 'LOGGED', 'UNLOGGED', 'ACCESS', 'COMPRESSION']);

/** Does the line-start keyword at `i` only continue the ALTER TABLE statement in progress (ALTER COLUMN, DROP COLUMN, SET DEFAULT ...)? */
function continuesAlter(toks, i, alter) {
  if (!alter) return false;
  const u = toks[i].u;
  const nx = toks[i + 1];
  if (u === 'ALTER') return !(nx && nx.t === 'w' && OBJECTS.has(nx.u));
  if (u === 'DROP') return Boolean(nx) && nx.t === 'w' && DROP_CLAUSES.has(nx.u);
  if (u === 'SET') return Boolean(nx) && nx.t === 'w' && SET_CLAUSES.has(nx.u);
  return false;
}

/** A top-level transaction control statement: 'begin' | 'commit' | 'rollback' | ''. */
function txnKind(toks, i) {
  const t = toks[i];
  if (t.u === 'BEGIN' || (t.u === 'START' && isWord(toks[i + 1], 'TRANSACTION'))) return 'begin';
  if (t.u === 'COMMIT' || t.u === 'END') return 'commit';
  if (t.u === 'ROLLBACK' || t.u === 'ABORT') return 'rollback';
  return '';
}

/** CREATE [DEFINER=..] FUNCTION|PROCEDURE|TRIGGER|EVENT whose body opens with BEGIN before any `;` or `$$` (a MySQL body). */
function startsRoutineWithBody(toks, i, ctx) {
  let kind = false;
  for (let k = i + 1; k < toks.length; k += 1) { // to the first `;` or `$$`, however long the parameter list
    spendBudget(ctx, 1);
    const t = toks[k];
    if (isPunct(t, ';') || isPunct(t, '$$')) return false;
    if (!kind) {
      if (isWord(t, 'TABLE', 'VIEW', 'INDEX')) return false;
      if (t.t === 'w' && ROUTINE_KINDS.has(t.u)) kind = true;
    } else if (isWord(t, 'BEGIN')) return true;
  }
  return false;
}

function trackRoutine(toks, i, depth, close) {
  const tk = toks[i];
  let d = depth;
  if (tk.u === 'BEGIN' || tk.u === 'CASE') d += 1;
  else if (tk.u === 'END') {
    const nx = toks[i + 1];
    if (!isWord(nx, 'IF', 'LOOP', 'WHILE', 'REPEAT')) d -= 1;
  }
  if (d <= 0 && depth > 0) close();
  return d;
}


/**
 * Marks the events a TOP-LEVEL statement of the same file excuses, by Map lookup (linear in the file):
 *  - SET NOT NULL: an earlier UPDATE with no WHERE (or exactly `<col> IS NULL`) of that column on the same qualified table;
 *  - ADD COLUMN NOT NULL: an earlier plain table creation (with a column list) of the same qualified name, and EVERY
 *    top-level statement between the two on the accept list (HARMLESS_SIMPLE / HARMLESS_CREATE / ALTER TABLE without
 *    ATTACH PARTITION, INHERIT or ENABLE TRIGGER); anything else, on any table, cancels it;
 *  - DROP TABLE: never excused by a view (only DROP VIEW is a recreate, and it is not a destructive event);
 *  - DROP INDEX: the same index recreated later on the same qualified table.
 */
function applyExcuses(an) {
  const tables = new Map();
  const indexes = new Map();
  for (const c of an.creates) {
    if (!c.top) continue;
    if (c.kind === 'table' && c.plain && !tables.has(c.key)) tables.set(c.key, c.pos);
    else if (c.kind === 'index') {
      const per = indexes.get(c.key) || new Map();
      const t = per.get(c.table) || { first: c.pos, last: c.pos };
      t.last = c.pos;
      per.set(c.table, t);
      indexes.set(c.key, per);
    }
  }
  const backfill = new Map();
  for (const u of an.updates) {
    if (!u.top) continue;
    for (const col of u.cols) {
      const kind = u.where === 'none' ? 'none' : (u.where === `isnull:${col}` ? 'isnull' : '');
      const key = `${u.table}|${col}|${kind}`;
      if (kind && !backfill.has(key)) backfill.set(key, u.pos);
    }
  }
  const validatedChecks = new Map();
  const nnByKey = new Map();
  for (const c of an.nnChecks || []) if (c.top && !nnByKey.has(`${c.table}|${c.name}`)) nnByKey.set(`${c.table}|${c.name}`, c);
  for (const v of an.validates || []) {
    const c = v.top && nnByKey.get(`${v.table}|${v.name}`);
    if (c && c.pos < v.pos) for (const col of c.cols) if (!validatedChecks.has(`${v.table}|${col}`)) validatedChecks.set(`${v.table}|${col}`, v.pos);
  }
  const before = (m, key, pos) => m.has(key) && m.get(key) < pos;
  for (const ev of an.destructive) {
    if (ev.rule === 'set-notnull' && ev.table) {
      ev.excused = before(backfill, `${ev.table}|${ev.col}|none`, ev.pos)
        || before(backfill, `${ev.table}|${ev.col}|isnull`, ev.pos)
        || before(validatedChecks, `${ev.table}|${ev.col}`, ev.pos);
    } else if (ev.rule === 'add-notnull-no-default' && ev.table) {
      ev.excused = before(tables, ev.table, ev.pos) && !populatedBetween(an.others, tables.get(ev.table), ev.pos);
    } else if (ev.rule === 'drop-table' && ev.name && ev.name.key) {
      // Dropping a plain table created earlier in the same migration (without IF NOT EXISTS / LIKE / INHERITS)
      // destroys only scratch rows inserted by this migration, never pre-existing data.
      ev.excused = before(tables, ev.name.key, ev.pos);
    }
  }
  for (const di of an.dropIndexes) di.excused = indexRecreated(indexes.get(di.name), di);
}

/** Is there a position strictly between `from` and `to` in the ascending list? (binary search) */
function populatedBetween(list, from, to) {
  if (!list) return false;
  let lo = 0;
  let hi = list.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (list[mid] <= from) lo = mid + 1; else hi = mid; }
  return lo < list.length && list[lo] < to;
}

function indexRecreated(per, di) {
  if (!per) return false;
  if (di.table) { const t = per.get(di.table); return Boolean(t) && t.last > di.pos; }
  // `DROP INDEX name` names no table: the file itself must show the index on a table before the drop AND on that table after it.
  if (per.size > 50) return false;
  for (const [table, t] of per) if (table && t.first < di.pos && t.last > di.pos) return true;
  return false;
}

module.exports = { analyzeSql, analyzeTokens };
