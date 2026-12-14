// =============================================================================
// THE CONSOLE MIGRATIONS APPLIED AT DEPLOY, ON A REAL POSTGRESQL (ADR-015 section 8.4, A30)
// =============================================================================
// `node scripts/db-migrate.js --console [--plan]` and the deploy's migrate step, over a throwaway
// PostgreSQL through the `pg` driver (real transactions, real advisory locks):
//   (1) the three first-deploy cases end current: a fresh database (no ledger, no tables); a
//       current one; tables present with an empty ledger (what the product baseline leaves) and
//       with a short ledger. Re-applying every file over existing tables changes no data and
//       leaves exactly one audit trigger.
//   (2) a missing ledger is "every file pending"; an unreadable one is NOT CHECKED, exit non-zero.
//   (3) a changed applied file stops everything and applies nothing; a failing file rolls back,
//       names itself, and the advisory lock is not left held.
//   (4) the bounds are really set inside each file's transaction, and a held lock ends the apply
//       after lock_timeout (10 s) instead of hanging the deploy.
//   (5) two concurrent applies both succeed and leave one ledger row per file.
//   (6) the deploy script's own migrate block, with the real db-migrate.js, for: nothing pending,
//       some pending, a changed file (19), an unreachable database (19), a held lock (21).
// When no PostgreSQL 16+ is installed the suite says NOT CHECKED, never a pass;
// GATETEST_REQUIRE_PG=1 (the merge gate) turns that into a failure.
// =============================================================================

'use strict';

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { startLocalPg } = require('../helpers/pg-local');
const { makeTempDir } = require('../helpers/tmp-dir');
const { fromUrl } = require('../../website/app/lib/migrate/adapter');
const { createSql, closePools } = require('../../website/app/lib/db-driver');
const { runMigrations, listMigrations, parseBlocks, LOCK_KEY } = require('../../website/app/lib/migrate/runner');
const { DDL_ALLOW_LIST, filesWithDdl } = require('../helpers/ddl-extract');
const { loadControl } = require('../control-harness');
const { consolePlan, consoleApply, CONSOLE_DIR } = require('../../scripts/db-migrate');

const ROOT = path.join(__dirname, '..', '..');
const SCRIPT = path.join(ROOT, 'scripts', 'db-migrate.js');
const DEPLOY = fs.readFileSync(path.join(ROOT, 'scripts/deploy/deploy-on-box.sh'), 'utf8');
const FILES = fs.readdirSync(CONSOLE_DIR).filter((f) => /^\d{4}_[a-z0-9_]+\.sql$/.test(f)).sort();
const ENV = { ...process.env, GATETEST_DB_DRIVER: 'pg' };

const pg = startLocalPg();
const skip = pg.available ? false : `not checked: ${pg.reason}`;
if (skip) process.stdout.write(`# console-migrate-pg: ${skip}\n`);
const required = process.env.GATETEST_REQUIRE_PG === '1';
const suite = !skip
  ? describe
  : (name) => (required
    ? it(name, () => { assert.fail(`GATETEST_REQUIRE_PG=1 but ${skip}`); })
    : it(name, { skip }, () => {}));

after(() => { if (!skip) pg.stop(); });

/** A session that holds the unified migration advisory lock on database `d` until closed (locks are per database). */
async function holdLock(d) {
  const { Client } = require(require.resolve('pg', { paths: [path.join(ROOT, 'website')] }));
  const c = new Client({ connectionString: d.url });
  await c.connect();
  await c.query(`SELECT pg_advisory_lock(${LOCK_KEY})`);
  return { close: () => c.end() };
}

let n = 0;
async function freshDb({ withTable = false } = {}) {
  const name = `cm${process.pid}_${++n}`;
  const r = await pg.runScript(`CREATE DATABASE ${name};`);
  assert.equal(r.code, 0, r.err);
  const db = fromUrl(pg.urlFor(name), ENV);
  // pg_dump of a database with no objects lists nothing and the snapshot would (rightly) not verify; production is never empty.
  if (withTable) await db.query('CREATE TABLE IF NOT EXISTS product_table_present (id int)', []);
  return { name, url: pg.urlFor(name), db };
}
const q = async (d, text, params = []) => d.db.query(text, params);

/** Run the script as its own plain-node process, like the deploy does. */
function cli(d, args, extraEnv = {}) {
  const t0 = Date.now();
  const r = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', env: { PATH: process.env.PATH, DATABASE_URL: d.url, GATETEST_DB_DRIVER: 'pg', ...extraEnv }, timeout: 90000 });
  return { code: r.status, out: r.stdout, err: r.stderr, ms: Date.now() - t0 };
}
const ledger = async (d) => (await q(d, 'SELECT version, name, checksum FROM schema_migrations ORDER BY version')).map((r) => [Number(r.version), r.name, r.checksum]);
const expectedLedger = (dir = CONSOLE_DIR) => listMigrations(dir).map((m) => [m.version, m.name, m.checksum]);
const nextVersionPrefix = (offset = 1) => String(FILES.length + offset).padStart(4, '0');

/** A copy of the console files plus extra ones, in a temp dir. */
function dirWith(extra = {}, edit = {}) {
  const dir = makeTempDir('console-pg-');
  for (const f of FILES) {
    const body = fs.readFileSync(path.join(CONSOLE_DIR, f), 'utf8');
    fs.writeFileSync(path.join(dir, f), edit[f] !== undefined ? edit[f](body) : body);
  }
  for (const [name, body] of Object.entries(extra)) fs.writeFileSync(path.join(dir, name), body);
  return dir;
}

suite('console migrations on a real PostgreSQL', () => {
  after(async () => { await closePools(); });

  it('case 2, neither ledger nor tables: the plan says every file is pending; apply ends current with canonical checksums; a second apply is a no-op', async () => {
    const d = await freshDb();
    const plan = cli(d, ['--console', '--plan']);
    assert.equal(plan.code, 0, plan.out + plan.err);
    assert.match(plan.out, new RegExp(`console plan PENDING: current=none latest=${FILES[FILES.length - 1]} pending=${FILES.length} `));
    assert.match(plan.out, /schema_migrations is missing/);
    assert.equal((await q(d, "SELECT to_regclass('public.schema_migrations') IS NULL AS gone"))[0].gone, true, 'the plan created nothing');
    const apply = cli(d, ['--console']);
    assert.equal(apply.code, 0, apply.out + apply.err);
    assert.match(apply.out, new RegExp(`console APPLIED ${FILES.length}:`));
    assert.deepEqual(await ledger(d), expectedLedger());
    const when = await q(d, 'SELECT version, name, applied_at FROM schema_migrations ORDER BY version');
    const again = cli(d, ['--console']);
    assert.equal(again.code, 0);
    assert.match(again.out, /console CURRENT: nothing pending/);
    assert.deepEqual(await q(d, 'SELECT version, name, applied_at FROM schema_migrations ORDER BY version'), when, 'case 1, ledger and tables present: no row was touched');
    assert.match(cli(d, ['--console', '--plan']).out, /console plan CURRENT: .* pending=0$/m);
  });

  it('case 3, tables present with an empty or a short ledger: re-applying control schema is a no-op, no data changes, one audit trigger', async () => {
    const d = await freshDb();
    assert.equal(cli(d, ['--console']).code, 0);
    const seed = async () => {
      await q(d, `INSERT INTO control_audit (seq, at, actor, role, ip, ua, action, input_sha256, before_state, after_state, prev_hash, entry_hash)
        VALUES (1, 'now', 'craig', 'owner', '1.2.3.0', 'UA', 'session.login', $1, '{"a":1}'::jsonb, NULL, $2, $3)`, ['a'.repeat(64), '0'.repeat(64), 'b'.repeat(64)]);
      await q(d, "INSERT INTO control_roles (login, role, granted_by) VALUES ('craig', 'owner', 'bootstrap')");
      await q(d, "INSERT INTO control_heartbeats (source, beat_at, state, detail) VALUES ('worker_tick', NOW(), 'ok', '{\"intervalSeconds\":120}'::jsonb)");
    };
    await seed();
    const snapshot = async () => JSON.stringify([
      await q(d, 'SELECT * FROM control_audit ORDER BY seq'),
      await q(d, 'SELECT * FROM control_roles ORDER BY login'),
      await q(d, 'SELECT * FROM control_heartbeats ORDER BY source'),
    ]);
    const triggers = async () => (await q(d, "SELECT tgname FROM pg_trigger WHERE tgrelid = 'control_audit'::regclass AND NOT tgisinternal")).map((r) => r.tgname);
    const fns = async () => Number((await q(d, "SELECT count(*)::int AS c FROM pg_proc WHERE proname = 'control_audit_refuse'"))[0].c);
    const before = await snapshot();
    assert.deepEqual(await triggers(), ['control_audit_no_change']);

    await q(d, 'TRUNCATE schema_migrations');
    assert.match(cli(d, ['--console', '--plan']).out, new RegExp(`current=none .* pending=${FILES.length} `));
    const empty = cli(d, ['--console']);
    assert.equal(empty.code, 0, empty.out + empty.err);
    assert.match(empty.out, new RegExp(`console APPLIED ${FILES.length}:`));
    assert.equal(await snapshot(), before, 'no data changed');
    assert.deepEqual(await triggers(), ['control_audit_no_change'], 'exactly one trigger, not two');
    assert.equal(await fns(), 1);
    assert.deepEqual(await ledger(d), expectedLedger());

    await q(d, 'DELETE FROM schema_migrations WHERE version > $1', [FILES.length - 2]); // a short ledger
    const short = cli(d, ['--console']);
    assert.match(short.out, /console APPLIED 2:/);
    assert.equal(await snapshot(), before);
    assert.deepEqual(await triggers(), ['control_audit_no_change']);
    // the trigger still fires, once per attempted change
    await assert.rejects(() => q(d, "UPDATE control_audit SET actor = 'mallory'"), /append-only/);
    await assert.rejects(() => q(d, 'DELETE FROM control_audit'), /append-only/);
    assert.equal((await q(d, 'SELECT count(*)::int AS c FROM control_audit'))[0].c, 1);
  });

  it('a missing ledger is every file pending; an unreadable one (denied read) is NOT CHECKED, exit 1', async () => {
    const d = await freshDb();
    assert.equal(cli(d, ['--console']).code, 0);
    await q(d, 'DROP TABLE schema_migrations');
    const missing = cli(d, ['--console', '--plan']);
    assert.equal(missing.code, 0);
    assert.match(missing.out, /PENDING: current=none/);
    await q(d, 'CREATE TABLE schema_migrations (version INT PRIMARY KEY, name TEXT NOT NULL, checksum TEXT NOT NULL, applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW())');
    const role = `ro_${process.pid}_${n}`;
    assert.equal((await pg.runScript(`CREATE ROLE ${role} LOGIN; GRANT CONNECT ON DATABASE ${d.name} TO ${role};`)).code, 0);
    const denied = cli({ url: pg.urlFor(d.name).replace('gt@', `${role}@`) }, ['--console', '--plan']);
    assert.equal(denied.code, 1, denied.out + denied.err);
    assert.match(denied.out, /NOT CHECKED \(ledger_unreadable\)/);
    assert.doesNotMatch(denied.out, /PENDING|CURRENT/);
    const down = cli({ url: 'postgresql://gt@127.0.0.1:1/x' }, ['--console', '--plan']);
    assert.equal(down.code, 1);
    assert.match(down.out, /NOT CHECKED/);
  });

  it('a changed applied file: the plan and the apply stop, name it, and apply nothing (control: unchanged applies the new file)', async () => {
    const d = await freshDb();
    assert.equal(cli(d, ['--console']).code, 0);
    const nextFile = `${nextVersionPrefix(1)}_new.sql`;
    const edited = dirWith({ [nextFile]: 'CREATE TABLE IF NOT EXISTS new_table_next (x int)' }, { [FILES[2]]: (b) => `${b}\n-- edited after it was applied\n` });
    const before = await ledger(d);
    const baseName = FILES[2].replace(/\.sql$/, '');
    const plan = await consolePlan(ENV_WITH(d), edited, fromUrl);
    assert.equal(plan.code, 1);
    assert.match(plan.lines.join('\n'), new RegExp(`${baseName} changed after it was applied`));
    const apply = await consoleApply(ENV_WITH(d), edited, fromUrl);
    assert.equal(apply.code, 1);
    assert.match(apply.lines.join('\n'), new RegExp(`${baseName} changed`));
    assert.equal((await q(d, "SELECT to_regclass('public.new_table_next') IS NULL AS gone"))[0].gone, true, 'the new file was not applied');
    assert.deepEqual(await ledger(d), before);
    const fine = dirWith({ [nextFile]: 'CREATE TABLE IF NOT EXISTS new_table_next (x int)' });
    assert.match((await consoleApply(ENV_WITH(d), fine, fromUrl)).lines[0], new RegExp(`APPLIED 1: ${nextFile.replace('.', '\\.')}`));
  });

  it('a failing file rolls back whole, names itself, stops the rest, keeps earlier files, and leaves no advisory lock', async () => {
    const d = await freshDb();
    assert.equal(cli(d, ['--console']).code, 0);
    const f1 = `${nextVersionPrefix(1)}_good.sql`;
    const f2 = `${nextVersionPrefix(2)}_boom.sql`;
    const f3 = `${nextVersionPrefix(3)}_after.sql`;
    const dir = dirWith({
      [f1]: 'CREATE TABLE IF NOT EXISTS good_90 (x int)',
      [f2]: 'CREATE TABLE IF NOT EXISTS half_91 (x int)\n--#\nSELECT * FROM table_that_is_not_there_zz',
      [f3]: 'CREATE TABLE IF NOT EXISTS after_92 (x int)',
    });
    const r = await consoleApply(ENV_WITH(d), dir, fromUrl);
    assert.equal(r.code, 1);
    const text = r.lines.join('\n');
    assert.match(text, new RegExp(`migration ${f2.replace(/\.sql$/, '')} failed and was rolled back: .*table_that_is_not_there_zz`));
    assert.match(text, new RegExp(`applied before the stop: ${f1.replace('.', '\\.')}`));
    const gone = async (t) => (await q(d, 'SELECT to_regclass($1) IS NULL AS gone', [`public.${t}`]))[0].gone;
    assert.equal(await gone('good_90'), false, 'the earlier file committed');
    assert.equal(await gone('half_91'), true, 'the failing file left no half-applied DDL');
    assert.equal(await gone('after_92'), true, 'nothing after it ran');
    const names = (await ledger(d)).map((x) => x[1]);
    assert.ok(names.includes(f1.replace(/\.sql$/, '')) && !names.includes(f2.replace(/\.sql$/, '')) && !names.includes(f3.replace(/\.sql$/, '')));
    assert.equal(Number((await q(d, `SELECT count(*)::int AS c FROM pg_locks WHERE locktype = 'advisory' AND objid = ${LOCK_KEY}`))[0].c), 0, 'the lock is released on error');
  });

  it('every file runs with lock_timeout 10 s and statement_timeout 60 s set inside its own transaction', async () => {
    const d = await freshDb();
    const dir = dirWith({}, {});
    fs.writeFileSync(path.join(dir, `${nextVersionPrefix(1)}_probe.sql`), "CREATE TABLE IF NOT EXISTS probe_90 AS SELECT current_setting('lock_timeout') AS lock_t, current_setting('statement_timeout') AS stmt_t");
    assert.match((await consoleApply(ENV_WITH(d), dir, fromUrl)).lines[0], /APPLIED/);
    assert.deepEqual((await q(d, 'SELECT lock_t, stmt_t FROM probe_90'))[0], { lock_t: '10s', stmt_t: '1min' });
    assert.equal((await q(d, "SELECT current_setting('lock_timeout') AS t"))[0].t, '0', 'CONTROL: the setting is local to the transaction, a fresh session has none');
  });

  it('a lock held elsewhere ends the apply after lock_timeout instead of hanging, applies nothing, and the next run succeeds', async () => {
    const d = await freshDb();
    const holder = await holdLock(d);
    const stuck = cli(d, ['--console']);
    assert.equal(stuck.code, 1, stuck.out + stuck.err);
    assert.match(stuck.out, /lock timeout/);
    assert.ok(stuck.ms >= 9000 && stuck.ms < 60000, `ended after ${stuck.ms} ms (lock_timeout is 10 s)`);
    assert.equal((await q(d, "SELECT to_regclass('public.schema_migrations') IS NULL AS gone"))[0].gone, true, 'nothing was created while blocked');
    await holder.close();
    assert.equal(cli(d, ['--console']).code, 0, 'CONTROL: released, the same command applies');
  });

  it('two deploys at once both succeed and leave one ledger row per file', async () => {
    const d = await freshDb();
    const run = () => new Promise((resolve) => {
      const c = spawn(process.execPath, [SCRIPT, '--console'], { env: { PATH: process.env.PATH, DATABASE_URL: d.url, GATETEST_DB_DRIVER: 'pg' } });
      let out = '';
      c.stdout.on('data', (x) => { out += x; });
      c.stderr.on('data', (x) => { out += x; });
      c.on('close', (code) => resolve({ code, out }));
    });
    const [a, b] = await Promise.all([run(), run()]);
    assert.equal(a.code, 0, a.out);
    assert.equal(b.code, 0, b.out);
    assert.deepEqual(await ledger(d), expectedLedger());
  });
});

function ENV_WITH(d) { return { ...ENV, DATABASE_URL: d.url }; }

suite('the deploy script\'s migrate block against the throwaway database (real db-migrate.js)', () => {
  after(async () => { await closePools(); });

  function block() {
    const a = DEPLOY.indexOf('step migrate\n');
    const b = DEPLOY.indexOf('step swap\n', a);
    return DEPLOY.slice(a, b);
  }
  function deploy(d, extraEnv = {}, url = d.url) {
    const dir = makeTempDir('console-deploy-');
    const t0 = Date.now();
    const r = spawnSync('bash', ['-c', `set -euo pipefail\nstep() { echo "[deploy] step: $1"; }\n${block()}\necho RESTART_REACHED`], {
      cwd: ROOT, encoding: 'utf8', timeout: 120000,
      env: {
        PATH: process.env.PATH, DATABASE_URL: url, GATETEST_DB_DRIVER: 'pg', GATETEST_UNIT_ENV_FILE: path.join(dir, 'none.env'),
        GATETEST_PRE_MIGRATE_DIR: path.join(dir, 'pre'), GATETEST_MIGRATE_OVERRIDE: path.join(dir, 'override'), ...extraEnv,
      },
    });
    return { code: r.status, out: r.stdout, err: r.stderr, all: r.stdout + r.stderr, restart: r.stdout.includes('RESTART_REACHED'), dir, ms: Date.now() - t0 };
  }

  it('fresh database: both plans, ONE snapshot, schema apply, console confirms current, then the restart is reached; run again: both current', async () => {
    const d = await freshDb({ withTable: true });
    const first = deploy(d);
    assert.equal(first.code, 0, first.all);
    assert.match(first.out, new RegExp(`migrate\\(console\\): ${FILES.length} pending \\(first ${FILES[0]}; latest ${FILES[FILES.length - 1]}\\)`));
    assert.match(first.out, /snapshot first/);
    assert.equal((first.out.match(/db:migrate snapshot OK|snapshot = Neon/g) || []).length, 1, 'one snapshot for both runners');
    assert.match(first.out, /migrate: applied, schema now at/);
    assert.match(first.out, /migrate\(console\): applied, console now at/);
    assert.ok(first.restart);
    assert.deepEqual(await ledger(d), expectedLedger());
    const second = deploy(d);
    assert.equal(second.code, 0, second.all);
    assert.match(second.out, /migrate: current at \d+/);
    assert.match(second.out, new RegExp(`migrate\\(console\\): current at ${FILES[FILES.length - 1]}`));
    assert.doesNotMatch(second.out, /snapshot/);
    assert.ok(second.restart);
  });

  it('some unified migrations pending: snapshot, apply once cleanly, then current', async () => {
    const d = await freshDb({ withTable: true });
    assert.equal(deploy(d).code, 0);
    await q(d, 'DELETE FROM schema_migrations WHERE version >= $1', [FILES.length - 1]);
    const r = deploy(d);
    assert.equal(r.code, 0, r.all);
    assert.match(r.out, /migrate\(console\): 2 pending/);
    assert.match(r.out, /migrate: applied, schema now at/);
    assert.match(r.out, /console now at/);
    assert.equal((r.out.match(/db:migrate snapshot OK|snapshot = Neon/g) || []).length, 1, 'one snapshot for unified migrate');
    assert.deepEqual(await ledger(d), expectedLedger());
  });

  it('a changed applied file: exit 19, nothing applied, no restart (the pending file stays pending)', async () => {
    const d = await freshDb({ withTable: true });
    assert.equal(deploy(d).code, 0);
    await q(d, 'UPDATE schema_migrations SET checksum = $1 WHERE version = $2', ['c'.repeat(64), 4]);
    await q(d, 'DELETE FROM schema_migrations WHERE version = $1', [FILES.length]);
    const r = deploy(d);
    assert.equal(r.code, 19, r.all);
    assert.match(r.all, new RegExp(`${FILES[3].replace(/\.sql$/, '')} changed after it was applied`));
    assert.match(r.err, /migrate NOT CHECKED - the plan could not read the migration ledger/);
    assert.ok(!r.restart);
    assert.equal((await ledger(d)).some((x) => x[0] === FILES.length), false, 'nothing was applied');
  });

  it('an unreachable database: exit 19, no restart', () => {
    const r = deploy({ url: 'x' }, {}, 'postgresql://gt@127.0.0.1:1/nope');
    assert.equal(r.code, 19, r.all);
    assert.ok(!r.restart);
  });

  it('an apply that cannot finish (lock held) is exit 21, the old build keeps serving (no restart), then the same deploy succeeds once released', async () => {
    const d = await freshDb({ withTable: true });
    const holder = await holdLock(d);
    const r = deploy(d);
    assert.equal(r.code, 21, r.all);
    assert.match(r.err, /migrate(?:\(console\))? apply failed \(exit 1\)/);
    assert.match(r.err, /old build keeps serving/);
    assert.ok(!r.restart);
    await holder.close();
    const again = deploy(d);
    assert.equal(again.code, 0, again.all);
    assert.ok(again.restart);
  });
});

suite('GT-4.3 unified migrations (control_migrations -> schema_migrations) on real PostgreSQL 16', () => {
  const CONTROL_TABLES = [
    'control_audit', 'control_sessions', 'control_roles', 'control_events', 'control_heartbeats',
    'control_severity_overrides', 'control_tenant_controls', 'control_passkeys', 'control_totp',
    'control_recovery_codes', 'control_stepup_challenges', 'control_stepup_grants',
    'control_stepup_attempts', 'control_stepup_lockouts', 'estate_scan_runs', 'estate_findings',
    'module_stats', 'self_scan_runs', 'control_jobs',
    'community_mentions', 'community_drafts', 'community_queries', 'community_collector_state',
  ];
  const migrate = loadControl('app/lib/control/migrate.ts');
  const allMigrations = listMigrations(CONSOLE_DIR);
  const unified = allMigrations.find((m) => /_control_schema_unified$/.test(m.name));
  const extraDirs = [];

  after(async () => {
    for (const d of extraDirs) fs.rmSync(d, { recursive: true, force: true });
    migrate.resetConsoleSchemaCache();
    await closePools();
  });

  it('static ratchet: DDL_ALLOW_LIST is empty (0 files) and zero runtime files carry DDL', () => {
    assert.equal(DDL_ALLOW_LIST.length, 0);
    assert.deepEqual(filesWithDdl(), []);
    assert.ok(unified, 'unified Mission Control migration exists in website/migrations/schema/');
  });

  it('fresh DB: runMigrations creates all product + Mission Control tables in schema_migrations and re-run applies 0', async () => {
    const d = await freshDb();
    const sql = createSql(d.url, {}, ENV);
    const first = await runMigrations(d.db, CONSOLE_DIR);
    assert.equal(first.status, 'applied', JSON.stringify(first));
    assert.equal(first.applied.length, allMigrations.length);
    assert.ok(first.applied.includes(unified.name));

    const rows = await q(d, "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'");
    const tables = new Set(rows.map((r) => r.table_name));
    assert.deepEqual(CONTROL_TABLES.filter((t) => !tables.has(t)), [], 'every Mission Control table created by schema_migrations');

    const second = await runMigrations(d.db, CONSOLE_DIR);
    assert.equal(second.status, 'current');
    assert.deepEqual(second.applied, []);

    migrate.resetConsoleSchemaCache();
    assert.deepEqual(await migrate.consoleSchemaState(sql, { dir: CONSOLE_DIR }), { state: 'ok' });
    const status = await migrate.readConsoleSchemaStatus(() => sql, { dir: CONSOLE_DIR, force: true });
    assert.equal(status.status, 'current');
    assert.equal(status.applied, allMigrations.length);
    assert.equal(status.latest, allMigrations[allMigrations.length - 1].file);
  });

  it('legacy prod upgrade path: existing Mission Control tables + control_migrations rows upgrade via schema_migrations with zero data loss', async () => {
    const d = await freshDb();
    const sql = createSql(d.url, {}, ENV);

    // Step A: simulate existing prod DB prior to unification (migrations 1 .. unified.version - 1).
    const preDir = makeTempDir('gt43-pre-');
    extraDirs.push(preDir);
    for (const m of allMigrations.filter((x) => x.version < unified.version)) {
      fs.copyFileSync(path.join(CONSOLE_DIR, m.file), path.join(preDir, m.file));
    }
    const pre = await runMigrations(d.db, preDir);
    assert.equal(pre.status, 'applied', JSON.stringify(pre));
    assert.equal(pre.applied.length, unified.version - 1);

    // Step B: simulate legacy Mission Control tables + legacy control_migrations ledger rows populated with live data.
    const unifiedBlocks = parseBlocks(fs.readFileSync(path.join(CONSOLE_DIR, unified.file), 'utf8')).blocks;
    for (const block of unifiedBlocks) await q(d, block);
    await q(d, "INSERT INTO control_migrations (name, sha256) VALUES ('0001_control_audit.sql', $1), ('0034_control_jobs.sql', $2), ('0035_community_mentions.sql', $3)", ['a'.repeat(64), 'b'.repeat(64), 'f'.repeat(64)]);
    await q(d, `INSERT INTO control_audit (seq, at, actor, role, ip, ua, action, input_sha256, before_state, after_state, prev_hash, entry_hash)
      VALUES (1, '2026-12-12T00:00:00Z', 'craig', 'owner', '203.0.113.0', 'UA', 'session.login', $1, '{"ok":true}'::jsonb, NULL, $2, $3)`, ['c'.repeat(64), '0'.repeat(64), 'd'.repeat(64)]);
    await q(d, "INSERT INTO control_roles (login, role, granted_by) VALUES ('craig', 'owner', 'bootstrap')");
    await q(d, "INSERT INTO control_heartbeats (source, beat_at, state, detail) VALUES ('worker_tick', NOW(), 'ok', '{\"v\":1}'::jsonb)");
    await q(d, "INSERT INTO control_jobs (kind, dedupe_key, actor, state) VALUES ('events_purge', 'legacy-key-1', 'system', 'done')");
    await q(d, "INSERT INTO estate_scan_runs (source, platform, repo, sha, state, complete, findings_total) VALUES ('daily-intake', 'merjax', 'ccantynz/gatetest', $1, 'ok', true, 0)", ['e'.repeat(40)]);
    await q(d, "INSERT INTO community_mentions (source, item_id, kind, author, body_text) VALUES ('hn', '42901234', 'story', 'founder_bob', 'GateTest zero-noise check')");

    const snap = async () => JSON.stringify([
      await q(d, 'SELECT * FROM control_migrations ORDER BY name'),
      await q(d, 'SELECT * FROM control_audit ORDER BY seq'),
      await q(d, 'SELECT * FROM control_roles ORDER BY login'),
      await q(d, 'SELECT * FROM control_heartbeats ORDER BY source'),
      await q(d, 'SELECT kind, dedupe_key, actor, state FROM control_jobs ORDER BY id'),
      await q(d, 'SELECT source, platform, repo, sha, state, complete, findings_total FROM estate_scan_runs ORDER BY id'),
      await q(d, 'SELECT source, item_id, kind, author, body_text FROM community_mentions ORDER BY id'),
    ]);
    const before = await snap();

    migrate.resetConsoleSchemaCache();
    const behind = await migrate.consoleSchemaState(sql, { dir: CONSOLE_DIR });
    assert.equal(behind.state, 'not_checked');
    assert.match(behind.reason, new RegExp(`1 pending \\(first ${unified.file.replace('.', '\\.')}\\)`));

    // Step C: apply unified migration via canonical schema_migrations runner.
    const upgraded = await runMigrations(d.db, CONSOLE_DIR);
    assert.equal(upgraded.status, 'applied', JSON.stringify(upgraded));
    assert.deepEqual(upgraded.applied, [unified.name]);

    // Step D: verify ZERO data loss across every Mission Control table AND legacy control_migrations ledger.
    assert.equal(await snap(), before, 'upgrade preserved every existing Mission Control and control_migrations row');
    const triggers = (await q(d, "SELECT tgname FROM pg_trigger WHERE tgrelid = 'control_audit'::regclass AND NOT tgisinternal")).map((r) => r.tgname);
    assert.deepEqual(triggers, ['control_audit_no_change'], 'exactly one append-only trigger after upgrade');
    await assert.rejects(() => q(d, "UPDATE control_audit SET actor = 'mallory'"), /append-only/);
    await assert.rejects(() => q(d, 'DELETE FROM control_audit'), /append-only/);
    assert.equal((await runMigrations(d.db, CONSOLE_DIR)).status, 'current');
    migrate.resetConsoleSchemaCache();
    assert.deepEqual(await migrate.consoleSchemaState(sql, { dir: CONSOLE_DIR }), { state: 'ok' });
  });

  it('negative control: empty DB reports ledger missing with zero tables created', async () => {
    const d = await freshDb();
    const sql = createSql(d.url, {}, ENV);
    migrate.resetConsoleSchemaCache();
    assert.deepEqual(await migrate.consoleSchemaState(sql, { dir: CONSOLE_DIR }), { state: 'not_checked', reason: 'ledger missing' });
    assert.deepEqual(await q(d, "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'"), [], 'read-only check created zero tables');
  });
});
