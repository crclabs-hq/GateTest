// =============================================================================
// NEON -> OWN POSTGRES MIGRATION, END TO END ON A REAL SERVER
// =============================================================================
// Builds the REAL schema (every CREATE TABLE / INDEX / ADD COLUMN the website's
// stores and /api/db/init run, lifted from the source files) in a scratch
// source database, fills each table with NULLs, unicode, jsonb, arrays and
// dates plus one fixture table with a 600 KB text and bytea, then runs
// scripts/migrate/neon-to-local.js source -> target and asserts:
//   - verification passes and names every table
//   - dry run reports and writes nothing
//   - control: a row changed on the target after the restore -> exit 1, table named
//   - control: a non-empty target is refused (exit 2), nothing overwritten
//   - control: an extension the target cannot provide is refused
// When no PostgreSQL 16+ with pg_dump is installed the suite says NOT CHECKED.
// =============================================================================

'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const CLI = path.join(ROOT, 'scripts', 'migrate', 'neon-to-local.js');
const { startLocalPg } = require('../helpers/pg-local');

const pg = startLocalPg();
const hasDump = spawnSync('sh', ['-c', 'command -v pg_dump && command -v pg_restore'], { encoding: 'utf8' }).status === 0;
const skip = !pg.available ? `NOT CHECKED — ${pg.reason}` : (!hasDump ? 'NOT CHECKED — pg_dump/pg_restore not on PATH' : false);
if (skip) process.stdout.write(`# neon-to-local-migrate-pg: ${skip}\n`);

// The schema has one home (ADR-003): website/migrations/schema. Stores converted in stage 3 carry no
// DDL, so the source walk alone no longer sees their tables; the baseline's statements come first.
function ddlFromSource() {
  const { parseBlocks } = require(path.join(ROOT, 'website', 'app', 'lib', 'migrate', 'runner'));
  const baseline = parseBlocks(fs.readFileSync(path.join(ROOT, 'website', 'migrations', 'schema', '0001_baseline.sql'), 'utf8')).blocks;
  const found = [];
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      if (e.name === 'node_modules' || e.name === '.next') continue;
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.(js|ts|cjs|mjs)$/.test(e.name)) found.push(fs.readFileSync(p, 'utf8'));
    }
  };
  walk(path.join(ROOT, 'website', 'app'));
  const re = /`\s*((?:CREATE (?:UNIQUE )?(?:TABLE|INDEX) IF NOT EXISTS|ALTER TABLE \w+ ADD COLUMN IF NOT EXISTS)[^`]*)`/g;
  const out = new Set(baseline.map((b) => String(b).trim()).filter(Boolean));
  for (const text of found) for (const m of text.matchAll(re)) if (!m[1].includes('${')) out.add(m[1].trim());
  return [...out];
}

/** Round after round, so a table that references a later one lands once it exists. */
async function materialise(db) {
  let pending = ddlFromSource();
  const total = pending.length;
  for (let round = 0; round < 6 && pending.length; round += 1) {
    const next = [];
    for (const stmt of pending) {
      const r = await pg.runScript(`${stmt.replace(/;\s*$/, '')};\n`, ['-d', db]);
      if (r.code !== 0) next.push(stmt);
    }
    if (next.length === pending.length) break;
    pending = next;
  }
  return { total, failed: pending.length };
}

const LITERAL = {
  N: (s) => String(s), B: () => 'true', D: (s) => `2026-01-0${s} 10:20:30+00`,
  S: (s) => `é☃日本'q"${s}`,
};

async function fill(db) {
  const cols = (await pg.runScript(`SELECT c.relname, a.attname, format_type(a.atttypid, a.atttypmod) AS ft, t.typcategory AS cat, a.attnotnull AS nn, t.typname, (SELECT typcategory FROM pg_type e WHERE e.oid = t.typelem) AS ecat
    FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace JOIN pg_type t ON t.oid = a.atttypid
    WHERE n.nspname = 'public' AND c.relkind = 'r' AND a.attnum > 0 AND NOT a.attisdropped AND a.attidentity = '' AND a.attgenerated = ''
      AND NOT EXISTS (SELECT 1 FROM pg_attrdef d WHERE d.adrelid = c.oid AND d.adnum = a.attnum AND pg_get_expr(d.adbin, d.adrelid) LIKE 'nextval%')
    ORDER BY 1, a.attnum`, ['-d', db])).out;
  const { parseCsv } = require('../helpers/pg-local');
  const [, ...rows] = parseCsv(cols);
  const byTable = {};
  for (const [t, col, ft, cat, nn, typname, ecat] of rows) (byTable[t] = byTable[t] || []).push({ col, ft, cat, nn: nn === 't', typname, ecat });
  let populated = 0;
  for (const [table, cs] of Object.entries(byTable)) {
    let ok = false;
    for (let seed = 1; seed <= 3; seed += 1) {
      const vals = cs.map((c, i) => valueFor(c, seed, i));
      const stmt = `INSERT INTO "${table}" (${cs.map((c) => `"${c.col}"`).join(',')}) VALUES (${vals.join(',')}) ON CONFLICT DO NOTHING`;
      if ((await pg.runScript(`${stmt};\n`, ['-d', db])).code === 0) ok = true;
    }
    if (ok) populated += 1;
  }
  return populated;
}

function valueFor(c, seed, i) {
  // Nullable columns alternate NULL / value so NULL handling is exercised.
  if (!c.nn && (seed + i) % 3 === 0) return 'NULL';
  const q = (s) => `'${String(s).replace(/'/g, "''")}'::${c.ft}`;
  if (c.typname === 'jsonb' || c.typname === 'json') return q(`{"k":["é",null,1.5,{"n":"${seed}"}],"u":"日本"}`);
  if (c.typname === 'uuid') return q(`00000000-0000-4000-8000-00000000000${seed}`);
  if (c.cat === 'A') return q(c.ecat === 'N' ? '{1,2}' : '{"é","b,c"}');
  if (c.cat === 'N') return q(seed);
  if (c.cat === 'B') return q('true');
  if (c.cat === 'D') return q(LITERAL.D(seed));
  if (c.cat === 'S') return q(`${LITERAL.S(seed)}-${i}`.slice(0, 10));
  return c.nn ? q(seed) : 'NULL';
}

function runCli(args, env) {
  const r = spawnSync(process.execPath, [CLI, ...args], { env: { PATH: process.env.PATH, ...env }, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

describe('neon-to-local on a real PostgreSQL', { skip }, () => {
  let schema;
  let populated;
  const src = () => ({ SOURCE_DATABASE_URL: pg.urlFor('gt_src') });
  before(async () => {
    await pg.runScript('CREATE DATABASE gt_src;\nCREATE DATABASE gt_tgt;\nCREATE DATABASE gt_tgt_dirty;\nCREATE DATABASE gt_tgt_ext;\n');
    schema = await materialise('gt_src');
    populated = await fill('gt_src');
    await pg.runScript(`CREATE TABLE gt_fixture (id BIGSERIAL PRIMARY KEY, note TEXT, doc JSONB, blob BYTEA, big TEXT, tags TEXT[], at TIMESTAMPTZ);
      INSERT INTO gt_fixture (note, doc, blob, big, tags, at) VALUES
        (NULL, NULL, NULL, NULL, NULL, NULL),
        ('héllo ☃ 日本語 ''quoted'' "dq" \\\\ back', '{"a":[1,2,{"b":null}],"é":"☃"}', '\\xdeadbeef', repeat('lorem ipsum é ', 43000), '{"x,y","é"}', '2026-02-03 04:05:06.789+00');
      CREATE EXTENSION IF NOT EXISTS pgcrypto;
      CREATE SEQUENCE gt_standalone; SELECT setval('gt_standalone', 500);`, ['-d', 'gt_src']);
  });
  after(() => { if (pg.available) pg.stop(); });

  it('the real schema was materialised (positive control for the walk)', () => {
    assert.ok(schema.total > 100, `found ${schema.total} DDL statements`);
    assert.ok(populated >= 30, `populated ${populated} tables`);
  });

  it('dry run reports version, extensions and every table, and writes nothing', () => {
    const r = runCli(['--dry-run'], src());
    assert.equal(r.code, 0, r.err + r.out);
    assert.match(r.out, /PostgreSQL 1\d/);
    assert.match(r.out, /pgcrypto/);
    assert.match(r.out, /public\.gt_fixture: 2 rows/);
    assert.match(r.out, /nothing was written/);
  });

  it('dump -> restore -> verify passes and names every table', async () => {
    const r = runCli([], { ...src(), TARGET_DATABASE_URL: pg.urlFor('gt_tgt') });
    assert.equal(r.code, 0, r.err + r.out);
    assert.match(r.out, /VERIFIED: (\d+) table/);
    assert.match(r.out, /public\.gt_fixture: 2 rows {2}ok/);
    const n = Number(/VERIFIED: (\d+)/.exec(r.out)[1]);
    assert.ok(n >= 50, `verified ${n} tables`);
    assert.ok(!r.out.includes(pg.urlFor('gt_src')) && !r.err.includes('host='), 'no URL in output');
    // the big text and bytea really arrived intact
    const q = await pg.runScript("SELECT length(big), encode(blob,'hex') FROM gt_fixture WHERE big IS NOT NULL;", ['-d', 'gt_tgt']);
    assert.match(q.out, /602000/);
    assert.match(q.out, /deadbeef/);
  });

  it('sequences continue above the data on the target', async () => {
    const r = await pg.runScript("INSERT INTO gt_fixture (note) VALUES ('after cutover') RETURNING id;\nDELETE FROM gt_fixture WHERE note = 'after cutover';", ['-d', 'gt_tgt']);
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /^id\n3\n/m);
    // Writes advanced the sequence past the source's state; put it back so the later controls isolate one cause each.
    await pg.runScript("SELECT setval('gt_fixture_id_seq', 2);", ['-d', 'gt_tgt']);
  });

  it('CONTROL: a reset standalone sequence fails verification naming it (exit 1)', async () => {
    assert.match((await pg.runScript("SELECT last_value FROM gt_standalone;", ['-d', 'gt_tgt'])).out, /500/);
    await pg.runScript('ALTER SEQUENCE gt_standalone RESTART 1;', ['-d', 'gt_tgt']);
    const r = runCli(['--verify-only'], { ...src(), TARGET_DATABASE_URL: pg.urlFor('gt_tgt') });
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /public\.gt_standalone: sequence state differs/);
    await pg.runScript("SELECT setval('gt_standalone', 500);", ['-d', 'gt_tgt']);
    const again = runCli(['--verify-only'], { ...src(), TARGET_DATABASE_URL: pg.urlFor('gt_tgt') });
    assert.equal(again.code, 0, again.out + again.err);
  });

  it('CONTROL: a row changed on the target after the restore fails verification, naming the table (exit 1)', async () => {
    const plant = await pg.runScript("UPDATE gt_fixture SET note = 'tampered' WHERE id = 2;", ['-d', 'gt_tgt']);
    assert.equal(plant.code, 0);
    const r = runCli(['--verify-only'], { ...src(), TARGET_DATABASE_URL: pg.urlFor('gt_tgt') });
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /VERIFICATION FAILED/);
    assert.match(r.out, /public\.gt_fixture: content fingerprint differs/);
    assert.ok(!/VERIFIED:/.test(r.out));
  });

  it('CONTROL: a deleted row is a row-count mismatch naming the table', async () => {
    await pg.runScript("DELETE FROM gt_fixture WHERE id = 1;", ['-d', 'gt_tgt']);
    const r = runCli(['--verify-only'], { ...src(), TARGET_DATABASE_URL: pg.urlFor('gt_tgt') });
    assert.equal(r.code, 1);
    assert.match(r.out, /public\.gt_fixture: row count/);
  });

  it('CONTROL: a non-empty target is refused (exit 2) and left as it was', async () => {
    const before = (await pg.runScript('SELECT count(*) FROM gt_fixture;', ['-d', 'gt_tgt'])).out;
    const r = runCli([], { ...src(), TARGET_DATABASE_URL: pg.urlFor('gt_tgt') });
    assert.equal(r.code, 2);
    assert.match(r.err, /target is not empty/);
    assert.equal((await pg.runScript('SELECT count(*) FROM gt_fixture;', ['-d', 'gt_tgt'])).out, before);
  });

  it('CONTROL: an old pg_dump is refused (exit 2) before anything is written', async () => {
    const fakeBin = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'gt-fakebin-'));
    try {
      for (const n of ['psql', 'pg_restore']) fs.symlinkSync(spawnSync('sh', ['-c', `command -v ${n}`], { encoding: 'utf8' }).stdout.trim(), path.join(fakeBin, n));
      fs.writeFileSync(path.join(fakeBin, 'pg_dump'), '#!/bin/sh\necho "pg_dump (PostgreSQL) 9.6.1"\n', { mode: 0o755 });
      const r = runCli([], { ...src(), TARGET_DATABASE_URL: pg.urlFor('gt_tgt_dirty'), PG_BIN_DIR: fakeBin });
      assert.equal(r.code, 2);
      assert.match(r.err, /pg_dump is major 9/);
      const t = (await pg.runScript("SELECT count(*) FROM pg_tables WHERE schemaname='public';", ['-d', 'gt_tgt_dirty'])).out;
      assert.match(t, /\b0\b/);
    } finally { fs.rmSync(fakeBin, { recursive: true, force: true }); }
  });

  it('CONTROL: an extension the target cannot provide is refused naming it', () => {
    const { missingExtensions } = require(CLI);
    assert.deepEqual(missingExtensions(['pgcrypto', 'no_such_ext_zz'], ['pgcrypto']), ['no_such_ext_zz']);
  });

  it('a source extension is recreated on the target (pgcrypto round trip)', async () => {
    const r = await pg.runScript("SELECT extname FROM pg_extension WHERE extname='pgcrypto';", ['-d', 'gt_tgt']);
    assert.match(r.out, /pgcrypto/);
  });
});
