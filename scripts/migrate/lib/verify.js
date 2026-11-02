'use strict';

/**
 * Verification for the Neon-to-own-Postgres migration. Per user table: row
 * count, index count and a content fingerprint (sha256 of every row's text in
 * C-collation order, streamed from COPY so no table has to fit in memory).
 * Per sequence: the next value must exceed the column's maximum. Any
 * difference is returned by table name; nothing here ever "passes" a table it
 * could not read.
 */

const crypto = require('node:crypto');
const { run, stream } = require('./pg-tools');

const USER_TABLES = `SELECT n.nspname || '.' || c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE c.relkind IN ('r','p') AND n.nspname NOT IN ('pg_catalog','information_schema') AND n.nspname NOT LIKE 'pg_toast%'
  AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = c.oid AND d.deptype = 'e') ORDER BY 1`;

const q = (ident) => `"${String(ident).replace(/"/g, '""')}"`;
const qualified = (name) => name.split('.').map(q).join('.');

function sqlOut(bin, env, sql) {
  const r = run(bin, ['-X', '-A', '-t', '-v', 'ON_ERROR_STOP=1', '-c', sql], env);
  if (r.status !== 0) throw new Error(`query failed: ${r.err.trim().split('\n')[0]}`);
  return r.out.split('\n').filter((l) => l !== '');
}

function listTables(psql, env) { return sqlOut(psql, env, USER_TABLES); }

async function fingerprint(psql, env, table) {
  const hash = crypto.createHash('sha256');
  const copy = `COPY (SELECT t::text FROM ${qualified(table)} t ORDER BY t::text COLLATE "C") TO STDOUT`;
  const r = await stream(psql, ['-X', '-q', '-v', 'ON_ERROR_STOP=1', '-c', copy], env, (d) => hash.update(d));
  if (r.status !== 0) throw new Error(`fingerprint of ${table} failed: ${r.err.trim().split('\n')[0]}`);
  return hash.digest('hex');
}

async function tableFacts(psql, env, table) {
  const [rows] = sqlOut(psql, env, `SELECT count(*) FROM ${qualified(table)}`);
  const [idx] = sqlOut(psql, env, `SELECT count(*) FROM pg_indexes WHERE schemaname || '.' || tablename = '${table.replace(/'/g, "''")}'`);
  return { rows: Number(rows), indexes: Number(idx), fingerprint: await fingerprint(psql, env, table) };
}

async function factsFor(psql, env) {
  const out = {};
  for (const t of listTables(psql, env)) out[t] = await tableFacts(psql, env, t);
  return out;
}

/** Pure: compare two facts maps; returns [{table, why}], empty when identical. */
function compareFacts(source, target) {
  const bad = [];
  for (const t of Object.keys(source)) {
    const a = source[t];
    const b = target[t];
    if (!b) { bad.push({ table: t, why: 'missing on target' }); continue; }
    if (a.rows !== b.rows) bad.push({ table: t, why: `row count ${a.rows} vs ${b.rows}` });
    else if (a.indexes !== b.indexes) bad.push({ table: t, why: `index count ${a.indexes} vs ${b.indexes}` });
    else if (a.fingerprint !== b.fingerprint) bad.push({ table: t, why: 'content fingerprint differs' });
  }
  for (const t of Object.keys(target)) if (!source[t]) bad.push({ table: t, why: 'extra on target' });
  return bad;
}

/** Pure: a sequence is safe when its next value is above the column maximum. */
function nextIsSafe(seq) {
  if (seq.max === null) return true;
  const big = (x) => BigInt(x);
  const next = seq.last === null ? big(seq.start) : big(seq.last) + big(seq.inc);
  return next > big(seq.max);
}

const SEQS = `SELECT s.schemaname || '.' || s.sequencename, n.nspname || '.' || c.relname, a.attname,
  coalesce(s.last_value::text,''), s.start_value, s.increment_by
  FROM pg_sequences s JOIN pg_class sc ON sc.oid = format('%I.%I', s.schemaname, s.sequencename)::regclass
  JOIN pg_depend d ON d.objid = sc.oid AND d.deptype IN ('a','i') AND d.refobjsubid > 0
  JOIN pg_class c ON c.oid = d.refobjid JOIN pg_namespace n ON n.oid = c.relnamespace
  JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = d.refobjsubid ORDER BY 1`;

function sequenceProblems(psql, env) {
  const bad = [];
  for (const line of sqlOut(psql, env, SEQS)) {
    const [seq, table, col, last, start, inc] = line.split('|');
    const [m] = sqlOut(psql, env, `SELECT coalesce(max(${q(col)})::text,'') FROM ${qualified(table)}`);
    const s = { max: m === '' ? null : m, last: last === '' ? null : last, start, inc };
    if (!nextIsSafe(s)) bad.push({ table, why: `sequence ${seq} would hand out ${s.last === null ? s.start : BigInt(s.last) + BigInt(s.inc)} but ${col} already reaches ${s.max}` });
  }
  return bad;
}

const SEQ_FACTS = `SELECT schemaname || '.' || sequencename, coalesce(last_value::text, 'not called'), increment_by, start_value, min_value, max_value, cycle
  FROM pg_sequences ORDER BY 1`;

/** Every sequence in every schema, owned or standalone: name -> its full state. */
function sequenceFacts(psql, env) {
  const out = {};
  for (const line of sqlOut(psql, env, SEQ_FACTS)) { const [name, ...rest] = line.split('|'); out[name] = rest.join('|'); }
  return out;
}

function compareSequences(source, target) {
  const bad = [];
  for (const k of new Set([...Object.keys(source), ...Object.keys(target)])) {
    if (source[k] === undefined) bad.push({ table: k, why: 'sequence exists only on target' });
    else if (target[k] === undefined) bad.push({ table: k, why: 'sequence missing on target' });
    else if (source[k] !== target[k]) bad.push({ table: k, why: 'sequence state differs (last_value / increment / bounds / cycle)' });
  }
  return bad;
}

const CATALOG = `SELECT n.nspname, kind, count(*) FROM (
  SELECT connamespace AS ns, 'constraints' AS kind FROM pg_constraint
  UNION ALL SELECT c.relnamespace, 'column defaults' FROM pg_attrdef d JOIN pg_class c ON c.oid = d.adrelid
  UNION ALL SELECT pronamespace, 'functions' FROM pg_proc p WHERE NOT EXISTS (SELECT 1 FROM pg_depend x WHERE x.objid = p.oid AND x.deptype = 'e')
  UNION ALL SELECT relnamespace, CASE relkind WHEN 'v' THEN 'views' WHEN 'm' THEN 'materialized views' WHEN 'S' THEN 'sequences' ELSE 'partitioned tables' END
    FROM pg_class c WHERE relkind IN ('v','m','S','p') AND NOT EXISTS (SELECT 1 FROM pg_depend x WHERE x.objid = c.oid AND x.deptype = 'e')
  UNION ALL SELECT c.relnamespace, 'triggers' FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid WHERE NOT t.tgisinternal
) o JOIN pg_namespace n ON n.oid = o.ns WHERE n.nspname NOT IN ('pg_catalog','information_schema') AND n.nspname NOT LIKE 'pg_toast%'
GROUP BY 1, 2
UNION ALL SELECT '(database)', 'large objects', count(*) FROM pg_largeobject_metadata ORDER BY 1, 2`;

/** Per schema: how many constraints, defaults, functions, views, matviews, sequences, triggers; plus large objects. */
function catalogFacts(psql, env) {
  const out = {};
  for (const line of sqlOut(psql, env, CATALOG)) { const [schema, kind, n] = line.split('|'); out[`${schema} ${kind}`] = n; }
  return out;
}

function compareCatalog(source, target) {
  const bad = [];
  for (const k of new Set([...Object.keys(source), ...Object.keys(target)])) {
    if ((source[k] || '0') !== (target[k] || '0')) bad.push({ table: k, why: `catalog count ${source[k] || 0} vs ${target[k] || 0}` });
  }
  return bad;
}

module.exports = { sequenceFacts, compareSequences, catalogFacts, compareCatalog, listTables, factsFor, compareFacts, nextIsSafe, sequenceProblems, sqlOut };
