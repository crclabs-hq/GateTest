'use strict';

/**
 * SQL reading, step two: what a migration file DOES, in token order, under every dialect reading, unioned
 * (src/core/migration-tokens.js). Destructive events carry `excused` when a TOP-LEVEL statement of the same file
 * earns the exemption. Statement readers live in src/core/migration-readers.js.
 */

const { tokenize, isWord, isPunct, READINGS } = require('./migration-tokens');
const {
  readAlter, readSetNotNull, readAddColumn, readDrop, readTruncate, readCreate, readUpdate,
} = require('./migration-readers');

const ROUTINE_KINDS = new Set(['FUNCTION', 'PROCEDURE', 'TRIGGER', 'EVENT']);

/**
 * What a migration file DOES, in token order, under every reading, unioned: destructive events (each with
 * `excused`) and DROP INDEX events. An excuse is earned only by a TOP-LEVEL statement of the same file: not one inside a
 * DO block, a dollar-quoted body, a routine body, a conditional or an EXECUTE string.
 * { destructive: [{ rule, line, excused, ... }], dropIndexes: [{ line, excused, ... }] }
 */
function analyzeSql(text) {
  const merged = { destructive: new Map(), dropIndexes: new Map() };
  const keep = (map, key, ev) => {
    const prior = map.get(key);
    if (!prior) map.set(key, ev);
    else if (!ev.excused) map.set(key, { ...prior, ...ev, excused: false });
  };
  for (const reading of READINGS) {
    const an = analyzeTokens(tokenize(text, reading));
    for (const ev of an.destructive) keep(merged.destructive, `${ev.rule}:${ev.line}`, ev);
    for (const di of an.dropIndexes) keep(merged.dropIndexes, `${di.line}`, di);
  }
  return { destructive: [...merged.destructive.values()], dropIndexes: [...merged.dropIndexes.values()] };
}

function analyzeTokens(toks) {
  const out = { destructive: [], creates: [], updates: [], dropIndexes: [] };
  let depth = 0;
  let alter = null; // the ALTER TABLE target of the statement being read
  const tags = []; // open dollar quotes
  let routine = 0; // BEGIN/CASE nesting inside a routine body that has no dollar quote (MySQL)
  let routineOpen = false;
  let prev = null;
  let txn = { creates: 0, updates: 0 }; // where the current (uncommitted) transaction began
  for (let i = 0; i < toks.length; i += 1) {
    const tk = toks[i];
    if (tk.t === 'p') {
      if (tk.v === '(') depth += 1;
      else if (tk.v === ')') depth = Math.max(0, depth - 1);
      else if (tk.v === ';') { depth = 0; alter = null; } else if (tk.v === '$$') {
        if (tags.length && tags[tags.length - 1] === tk.tag) tags.pop(); else tags.push(tk.tag);
      }
      prev = tk;
      continue;
    }
    if (tk.t !== 'w') { prev = tk; continue; }
    const atStart = prev === null || isPunct(prev, ';');
    const top = atStart && tags.length === 0 && !routineOpen && !tk.e;
    if (routineOpen) routine = trackRoutine(toks, i, routine, () => { routineOpen = false; });
    if (top) {
      const kind = txnKind(toks, i);
      if (kind === 'begin' || kind === 'commit') txn = { creates: out.creates.length, updates: out.updates.length };
      else if (kind === 'rollback') {
        // Everything since the last commit point was undone: it earns no exemption.
        for (let k = txn.creates; k < out.creates.length; k += 1) out.creates[k].top = false;
        for (let k = txn.updates; k < out.updates.length; k += 1) out.updates[k].top = false;
      }
    }
    if (tk.u === 'ALTER' && isWord(toks[i + 1], 'TABLE')) alter = readAlter(toks, i + 2);
    else if (tk.u === 'ALTER') readSetNotNull(toks, i, alter, out);
    else if (tk.u === 'ADD') readAddColumn(toks, i, alter, out);
    else if (tk.u === 'DROP') readDrop(toks, i, out);
    else if (tk.u === 'TRUNCATE') readTruncate(toks, i, out);
    else if (tk.u === 'CREATE') {
      readCreate(toks, i, out, top);
      if (top && startsRoutineWithBody(toks, i)) { routineOpen = true; routine = 0; }
    } else if (tk.u === 'UPDATE' && depth === 0) readUpdate(toks, i, out, top);
    prev = tk;
  }
  applyExcuses(out);
  return out;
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
function startsRoutineWithBody(toks, i) {
  let kind = false;
  for (let k = i + 1; k < toks.length && k < i + 240; k += 1) {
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
 *  - ADD COLUMN NOT NULL: an earlier plain CREATE TABLE of the same qualified name;
 *  - DROP TABLE: a LATER plain CREATE [MATERIALIZED] VIEW of the same qualified name;
 *  - DROP INDEX: the same index recreated later on the same qualified table.
 */
function applyExcuses(an) {
  const tables = new Map();
  const views = new Map();
  const indexes = new Map();
  for (const c of an.creates) {
    if (!c.top) continue;
    if (c.kind === 'table' && c.plain && !tables.has(c.key)) tables.set(c.key, c.pos);
    else if (c.kind === 'view' && c.plain) views.set(c.key, c.pos);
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
  const before = (m, key, pos) => m.has(key) && m.get(key) < pos;
  for (const ev of an.destructive) {
    if (ev.rule === 'set-notnull' && ev.table) {
      ev.excused = before(backfill, `${ev.table}|${ev.col}|none`, ev.pos) || before(backfill, `${ev.table}|${ev.col}|isnull`, ev.pos);
    } else if (ev.rule === 'add-notnull-no-default' && ev.table) ev.excused = before(tables, ev.table, ev.pos);
    else if (ev.rule === 'drop-table' && ev.name.key) ev.excused = views.has(ev.name.key) && views.get(ev.name.key) > ev.pos;
  }
  for (const di of an.dropIndexes) di.excused = indexRecreated(indexes.get(di.name), di);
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
