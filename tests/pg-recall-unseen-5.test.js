'use strict';

// The Tallrig lead's fifth (final) check: 15 fixtures in tests/fixtures/pg-recall/unseen-5
// (10 negatives, 5 positives) plus three repros, each pinned here:
//   1. an expression-bodied callback argument is deferred (`bus.on('x', async () => await f())`);
//   2. a file with two drivers is judged per receiver, never skipped whole: PG rules apply to
//      receivers built from pg / postgres, mysql2 / sqlite receivers are left alone, and a
//      receiver whose driver cannot be told is NOT CHECKED (info);
//   3. thousands of nested braces neither overflow the stack nor crash the module, and any throw in
//      the SQL-in-code work is that file NOT CHECKED.
// As with unseen-3 and unseen-4, these are TRAINED-ON now.

const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { makeTempDir } = require('./helpers/tmp-dir');
const ErrorSwallowModule = require('../src/modules/error-swallow');
const SqlMigrationsModule = require('../src/modules/sql-migrations');
const { buildTree, flatten } = require('../src/core/code-tree');
const { codeSqlOf, pgFindings } = require('../src/core/pg-checks');

const ROOT = path.join(__dirname, 'fixtures', 'pg-recall', 'unseen-5');

async function findings(root) {
  const out = [];
  for (const M of [ErrorSwallowModule, SqlMigrationsModule]) {
    const checks = [];
    await new M().run({ addCheck: (n, p, d = {}) => checks.push({ n, p, ...d }) }, { projectRoot: root });
    for (const c of checks) {
      if (c.p) continue;
      const m = /^(?:error-swallow:(compensation-[a-z]+)|sql:(pg-[a-z-]+)):(.*):(\d+)$/.exec(c.n);
      if (m) out.push(`${m[1] || m[2]}@${m[3]}:${m[4]}`);
    }
  }
  return out.sort();
}

const EXPECT = {
  N01_nest_datasource_ok: [], N02_entitymanager_tx: [], N03_settimeout_between: [], N04_emitter_between: [],
  N05_typeorm_migration_ok: [], N06_mysql_backtick: [], N07_sqlite: [], N08_sync_between: [],
  N09_datasource_transaction: [], N10_mysql_only_create_db: [],
  P01_typeorm_migration: ['compensation-between@src/migrations/1700000000000-ReportRole.ts:5'],
  P02_nest_datasource_gap: ['compensation-between@src/org/org-db.service.ts:9'],
  P03_withclient_inline: ['compensation-between@src/admin/schemas.ts:10'],
  P04_entitymanager_gap: ['compensation-between@src/svc/scratch.ts:4'],
  P05_pg_and_mysql: ['compensation-between@src/bridge/mirror.ts:7', 'pg-open-connect@src/bridge/mirror.ts:15'],
};

describe('Tallrig unseen fixtures, fifth check (trained-on now)', () => {
  it('every fixture directory has an expectation', () => {
    assert.deepStrictEqual(fs.readdirSync(ROOT).sort(), Object.keys(EXPECT).sort());
  });
  for (const [dir, want] of Object.entries(EXPECT)) {
    it(`${dir}: ${want.length ? want.join(' | ') : 'quiet'}`, async () => {
      assert.deepStrictEqual(await findings(path.join(ROOT, dir)), want.slice().sort());
    });
  }
});

describe('repros', () => {
  async function scan(files) {
    const root = makeTempDir('gt-u5-');
    for (const [rel, body] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
      fs.writeFileSync(path.join(root, rel), body);
    }
    return { root, got: await findings(root) };
  }

  it('1. an expression-bodied arrow passed as an argument is deferred; control: an awaited call with a callback is inline', async () => {
    const body = (mid) => `import { Pool } from 'pg';\nconst pool = new Pool();\nexport async function f(r: string) {\n  await pool.query(\`CREATE ROLE lsn_\${r}\`);\n  ${mid}\n  try { await pool.query(\`GRANT app TO lsn_\${r}\`); } catch (e) { await pool.query(\`DROP ROLE IF EXISTS lsn_\${r}\`); throw e; }\n}\n`;
    assert.deepStrictEqual((await scan({ 'src/a.ts': body("bus.on('ping', async () => await pool.query('SELECT 1'));") })).got, []);
    assert.deepStrictEqual((await scan({ 'src/a.ts': body("await retry(async () => await pool.query('SELECT 1'));") })).got, ['compensation-between@src/a.ts:4']);
  });

  it('2. pg + mysql2 in one file: the pg receiver is judged, the mysql2 one is left alone', async () => {
    const { got } = await scan({ 'src/a.ts': "import { Pool } from 'pg';\nimport mysql from 'mysql2/promise';\nconst pg = new Pool();\nconst my = mysql.createPool({});\nexport async function f(n: string) {\n  await my.query(`CREATE DATABASE ${n}`);\n  await pg.query(`CREATE DATABASE ${n}`);\n}\n" });
    assert.deepStrictEqual(got, ['pg-open-connect@src/a.ts:7']);
  });

  it('2. control: mysql2 only stays quiet (N09, N10)', async () => {
    assert.deepStrictEqual((await scan({ 'src/a.ts': "import mysql from 'mysql2/promise';\nconst my = mysql.createPool({});\nexport async function f(n: string) {\n  await my.query(`CREATE DATABASE ${n}`);\n}\n" })).got, []);
  });

  it('2. a mixed file with a receiver whose driver cannot be told is NOT CHECKED (info), never judged and never silent', async () => {
    const { got } = await scan({ 'src/a.ts': "import { Pool } from 'pg';\nimport mysql from 'mysql2/promise';\nexport async function f(db: any, n: string) {\n  await db.query(`CREATE DATABASE ${n}`);\n}\n" });
    assert.deepStrictEqual(got, ['pg-dialect-unchecked@src/a.ts:4']);
  });

  it('2. a dynamic import of another driver (`const { Database } = await import("bun:sqlite")`) counts as that driver (Tallrig restore-drill.ts)', async () => {
    const { got } = await scan({ 'src/a.ts': 'import { readFile } from "node:fs/promises";\nexport async function f(p: string) {\n  const { Database } = await import("bun:sqlite");\n  const wdb = new Database(p);\n  wdb.exec(await readFile(p, "utf8"));\n}\n' });
    assert.deepStrictEqual(got, []);
  });

  it('3. flatten is iterative: 200000 nested nodes do not overflow the stack', () => {
    const root = { kind: 'block', m: '', items: [] };
    let cur = root;
    for (let i = 0; i < 200000; i += 1) { const n = { kind: 'block', m: 'if (x)', items: [], parent: cur }; cur.items.push(n); cur = n; }
    const flat = flatten(root);
    assert.strictEqual(flat.length, 200001);
    assert.strictEqual(root.last, 200000);
    assert.strictEqual(flat[1].idx, 1);
  });

  it('3. a file with 5200 nested braces: the module completes (analysed or NOT CHECKED), nothing throws', async () => {
    const n = 5200;
    const L = ["import { Pool } from 'pg';", 'const pool = new Pool();', 'export async function p(r: string) {', '  await pool.query(`CREATE ROLE a_${r}`);'];
    for (let i = 0; i < n; i += 1) L.push(`if (x${i}) {`);
    L.push('  try { await pool.query(`GRANT app TO a_${r}`); } catch (e) { await pool.query(`DROP ROLE IF EXISTS a_${r}`); throw e; }');
    for (let i = 0; i < n; i += 1) L.push('}');
    L.push('}');
    const root = makeTempDir('gt-deep-');
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    fs.writeFileSync(path.join(root, 'src/deep.ts'), L.join('\n'));
    // Completing is the claim (analysed or NOT CHECKED): the module's step budget bounds the work,
    // and a hang is the runner's per-file timeout to catch.
    await findings(root);
  });

  it('3. any throw while reading a file\'s SQL becomes that file NOT CHECKED (info), and the other files are still read', () => {
    const root = makeTempDir('gt-guard-');
    const a = path.join(root, 'a.ts');
    const b = path.join(root, 'b.ts');
    fs.writeFileSync(a, 'export async function f(db: any) {\n  await db.query(`CREATE DATABASE a`);\n}\n');
    fs.writeFileSync(b, 'export async function g(db: any) {\n  await db.query(`CREATE DATABASE b`);\n}\n');
    let calls = 0;
    const mask = (text) => { calls += 1; if (calls === 1) throw new RangeError('Maximum call stack size exceeded'); return text.split('\n').map((l) => l); };
    const codeSql = codeSqlOf(root, [a, b], mask);
    assert.strictEqual(codeSql.failed.length, 1);
    assert.match(codeSql.failed[0].message, /call stack/);
    assert.ok(codeSql.some((x) => /CREATE DATABASE b/.test(x.sql)), 'the second file was still read');
    const out = pgFindings(root, { migrations: [], allSql: [], configs: [], scripts: [], units: [] }, codeSql);
    const nc = out.find((f) => f.id === 'pg-code-sql-unchecked');
    assert.strictEqual(nc.severity, 'info');
    assert.match(nc.message, /^NOT CHECKED: the SQL in this file could not be read/);
  });
});
