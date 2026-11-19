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
const { closePools } = require('../../website/app/lib/db-driver');
const { sha256Hex } = require('../../website/app/lib/control/hash');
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

/** A session that holds the console advisory lock on database `d` until closed (locks are per database). */
async function holdLock(d) {
  const { Client } = require(require.resolve('pg', { paths: [path.join(ROOT, 'website')] }));
  const c = new Client({ connectionString: d.url });
  await c.connect();
  await c.query('SELECT pg_advisory_lock(80008001)');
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
const ledger = async (d) => (await q(d, 'SELECT name, sha256 FROM control_migrations ORDER BY name')).map((r) => [r.name, r.sha256]);
const rawHashes = (dir = CONSOLE_DIR) => FILES.map((f) => [f, sha256Hex(fs.readFileSync(path.join(dir, f)))]);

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

  it('case 2, neither ledger nor tables: the plan says every file is pending; apply ends current with raw-bytes hashes; a second apply is a no-op', async () => {
    const d = await freshDb();
    const plan = cli(d, ['--console', '--plan']);
    assert.equal(plan.code, 0, plan.out + plan.err);
    assert.match(plan.out, new RegExp(`console plan PENDING: current=none latest=${FILES[FILES.length - 1]} pending=${FILES.length} `));
    assert.match(plan.out, /control_migrations is missing/);
    assert.equal((await q(d, "SELECT to_regclass('public.control_migrations') IS NULL AS gone"))[0].gone, true, 'the plan created nothing');
    const apply = cli(d, ['--console']);
    assert.equal(apply.code, 0, apply.out + apply.err);
    assert.match(apply.out, new RegExp(`console APPLIED ${FILES.length}:`));
    assert.deepEqual(await ledger(d), rawHashes());
    const when = await q(d, 'SELECT name, applied_at FROM control_migrations ORDER BY name');
    const again = cli(d, ['--console']);
    assert.equal(again.code, 0);
    assert.match(again.out, /console CURRENT: nothing pending/);
    assert.deepEqual(await q(d, 'SELECT name, applied_at FROM control_migrations ORDER BY name'), when, 'case 1, ledger and tables present: no row was touched');
    assert.match(cli(d, ['--console', '--plan']).out, /console plan CURRENT: .* pending=0$/m);
  });

  it('case 3, tables present with an empty or a short ledger: every file re-applies as a no-op, no data changes, one audit trigger', async () => {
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

    await q(d, 'TRUNCATE control_migrations'); // the empty ledger the product baseline leaves
    assert.match(cli(d, ['--console', '--plan']).out, new RegExp(`current=none .* pending=${FILES.length} `));
    const empty = cli(d, ['--console']);
    assert.equal(empty.code, 0, empty.out + empty.err);
    assert.match(empty.out, new RegExp(`console APPLIED ${FILES.length}:`));
    assert.equal(await snapshot(), before, 'no data changed');
    assert.deepEqual(await triggers(), ['control_audit_no_change'], 'exactly one trigger, not two');
    assert.equal(await fns(), 1);
    assert.deepEqual(await ledger(d), rawHashes());

    await q(d, 'DELETE FROM control_migrations WHERE name > $1', [FILES[4]]); // a short ledger
    const short = cli(d, ['--console']);
    assert.match(short.out, new RegExp(`console APPLIED ${FILES.length - 5}:`));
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
    await q(d, 'DROP TABLE control_migrations');
    const missing = cli(d, ['--console', '--plan']);
    assert.equal(missing.code, 0);
    assert.match(missing.out, /PENDING: current=none/);
    await q(d, 'CREATE TABLE control_migrations (name TEXT PRIMARY KEY, sha256 TEXT NOT NULL, applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW())');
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
    const edited = dirWith({ '0090_new.sql': 'CREATE TABLE IF NOT EXISTS new_table_90 (x int)' }, { [FILES[2]]: (b) => `${b}\n-- edited after it was applied\n` });
    const before = await ledger(d);
    const plan = await consolePlan(ENV_WITH(d), edited, fromUrl);
    assert.equal(plan.code, 1);
    assert.match(plan.lines.join('\n'), new RegExp(`${FILES[2]} changed after it was applied`));
    const apply = await consoleApply(ENV_WITH(d), edited, fromUrl);
    assert.equal(apply.code, 1);
    assert.match(apply.lines.join('\n'), new RegExp(`${FILES[2]} changed`));
    assert.equal((await q(d, "SELECT to_regclass('public.new_table_90') IS NULL AS gone"))[0].gone, true, 'the new file was not applied');
    assert.deepEqual(await ledger(d), before);
    const fine = dirWith({ '0090_new.sql': 'CREATE TABLE IF NOT EXISTS new_table_90 (x int)' });
    assert.match((await consoleApply(ENV_WITH(d), fine, fromUrl)).lines[0], /APPLIED 1: 0090_new\.sql/);
  });

  it('a failing file rolls back whole, names itself, stops the rest, keeps earlier files, and leaves no advisory lock', async () => {
    const d = await freshDb();
    assert.equal(cli(d, ['--console']).code, 0);
    const dir = dirWith({
      '0090_good.sql': 'CREATE TABLE IF NOT EXISTS good_90 (x int)',
      '0091_boom.sql': 'CREATE TABLE IF NOT EXISTS half_91 (x int)\n--;;\nSELECT * FROM table_that_is_not_there_zz',
      '0092_after.sql': 'CREATE TABLE IF NOT EXISTS after_92 (x int)',
    });
    const r = await consoleApply(ENV_WITH(d), dir, fromUrl);
    assert.equal(r.code, 1);
    const text = r.lines.join('\n');
    assert.match(text, /migration 0091_boom\.sql failed and was rolled back: .*table_that_is_not_there_zz/);
    assert.match(text, /applied before the stop: 0090_good\.sql/);
    const gone = async (t) => (await q(d, 'SELECT to_regclass($1) IS NULL AS gone', [`public.${t}`]))[0].gone;
    assert.equal(await gone('good_90'), false, 'the earlier file committed');
    assert.equal(await gone('half_91'), true, 'the failing file left no half-applied DDL');
    assert.equal(await gone('after_92'), true, 'nothing after it ran');
    const names = (await ledger(d)).map((x) => x[0]);
    assert.ok(names.includes('0090_good.sql') && !names.includes('0091_boom.sql') && !names.includes('0092_after.sql'));
    assert.equal(Number((await q(d, "SELECT count(*)::int AS c FROM pg_locks WHERE locktype = 'advisory' AND objid = 80008001"))[0].c), 0, 'the lock is released on error');
  });

  it('every file runs with lock_timeout 10 s and statement_timeout 60 s set inside its own transaction', async () => {
    const d = await freshDb();
    const dir = dirWith({}, {});
    fs.writeFileSync(path.join(dir, '0090_probe.sql'), "CREATE TABLE IF NOT EXISTS probe_90 AS SELECT current_setting('lock_timeout') AS lock_t, current_setting('statement_timeout') AS stmt_t");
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
    assert.equal((await q(d, "SELECT to_regclass('public.control_migrations') IS NULL AS gone"))[0].gone, true, 'nothing was created while blocked');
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
    assert.deepEqual(await ledger(d), rawHashes());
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

  it('fresh database: both plans, ONE snapshot, schema apply, console apply, then the restart is reached; run again: both current', async () => {
    const d = await freshDb({ withTable: true });
    const first = deploy(d);
    assert.equal(first.code, 0, first.all);
    assert.match(first.out, new RegExp(`migrate\\(console\\): ${FILES.length} pending \\(first ${FILES[0]}; latest ${FILES[FILES.length - 1]}\\)`));
    assert.match(first.out, /snapshot first/);
    assert.equal((first.out.match(/db:migrate snapshot OK|snapshot = Neon/g) || []).length, 1, 'one snapshot for both runners');
    assert.match(first.out, /migrate: applied, schema now at/);
    assert.match(first.out, /migrate\(console\): applied, console now at/);
    assert.ok(first.restart);
    assert.deepEqual(await ledger(d), rawHashes());
    const second = deploy(d);
    assert.equal(second.code, 0, second.all);
    assert.match(second.out, /migrate: current at \d+/);
    assert.match(second.out, new RegExp(`migrate\\(console\\): current at ${FILES[FILES.length - 1]}`));
    assert.doesNotMatch(second.out, /snapshot/);
    assert.ok(second.restart);
  });

  it('some console files pending: snapshot, console apply only, then current', async () => {
    const d = await freshDb({ withTable: true });
    assert.equal(deploy(d).code, 0);
    await q(d, 'DELETE FROM control_migrations WHERE name >= $1', [FILES[FILES.length - 2]]);
    const r = deploy(d);
    assert.equal(r.code, 0, r.all);
    assert.match(r.out, /migrate\(console\): 2 pending/);
    assert.match(r.out, /console now at/);
    assert.doesNotMatch(r.out, /migrate: applied, schema/, 'the schema had nothing pending');
    assert.deepEqual(await ledger(d), rawHashes());
  });

  it('a changed applied file: exit 19, nothing applied, no restart (the pending file stays pending)', async () => {
    const d = await freshDb({ withTable: true });
    assert.equal(deploy(d).code, 0);
    await q(d, 'UPDATE control_migrations SET sha256 = $1 WHERE name = $2', ['c'.repeat(64), FILES[3]]);
    await q(d, 'DELETE FROM control_migrations WHERE name = $1', [FILES[FILES.length - 1]]);
    const r = deploy(d);
    assert.equal(r.code, 19, r.all);
    assert.match(r.all, new RegExp(`${FILES[3]} changed after it was applied`));
    assert.match(r.err, /console plan could not compare/);
    assert.ok(!r.restart);
    assert.equal((await ledger(d)).some((x) => x[0] === FILES[FILES.length - 1]), false, 'nothing was applied');
  });

  it('an unreachable database: exit 19, no restart', () => {
    const r = deploy({ url: 'x' }, {}, 'postgresql://gt@127.0.0.1:1/nope');
    assert.equal(r.code, 19, r.all);
    assert.ok(!r.restart);
  });

  it('a console apply that cannot finish (lock held) is exit 21, the old build keeps serving (no restart), then the same deploy succeeds once released', async () => {
    const d = await freshDb({ withTable: true });
    const holder = await holdLock(d);
    const r = deploy(d);
    assert.equal(r.code, 21, r.all);
    assert.match(r.err, /migrate\(console\) apply failed \(exit 1\)/);
    assert.match(r.err, /old build keeps serving and scanning/);
    assert.ok(!r.restart);
    await holder.close();
    const again = deploy(d);
    assert.equal(again.code, 0, again.all);
    assert.ok(again.restart);
  });
});
