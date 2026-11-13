// ADR-003 stage 3: planMigrations (read-only), the pre-migrate snapshot, the
// --plan / --snapshot entry points and the /api/platform-status schema section.
// Every refusal has its control: the same harness succeeds when the fault is absent.

'use strict';

const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { makeTempDir } = require('./helpers/tmp-dir');
const { runMigrations, planMigrations } = require('../website/app/lib/migrate/runner');
const { takeSnapshot, pgEnvFromUrl, DEFAULT_KEEP } = require('../website/app/lib/migrate/snapshot');
const { readSchemaStatus, resetSchemaStatusCache } = require('../website/app/lib/migrate/status');
const { plan, snapshot } = require('../scripts/db-migrate');

const dirs = [];
const tmp = (p) => { const d = makeTempDir(p); dirs.push(d); return d; };
afterEach(() => { resetSchemaStatusCache(); for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

function migrations(n) {
  const dir = tmp('gt-plan-');
  for (let i = 1; i <= n; i += 1) fs.writeFileSync(path.join(dir, `${String(i).padStart(4, '0')}_t${i}.sql`), `CREATE TABLE IF NOT EXISTS t${i} (id INT);\n`);
  return dir;
}

/** A ledger-only fake; `missingTable` makes the read fail like a fresh database. */
function adapter({ missingTable = false, down = false } = {}) {
  const ledger = new Map();
  const calls = { query: 0, transaction: 0 };
  return {
    ledger, calls,
    async query() {
      calls.query += 1;
      if (down) throw new Error('connect ECONNREFUSED');
      if (missingTable) throw Object.assign(new Error('relation "schema_migrations" does not exist'), { code: '42P01' });
      return [...ledger].map(([version, v]) => ({ version, ...v }));
    },
    async transaction(st) {
      calls.transaction += 1;
      const ins = st.find((s) => /INSERT INTO schema_migrations/.test(s.text));
      if (ins) ledger.set(ins.params[0], { name: ins.params[1], checksum: ins.params[2] });
    },
  };
}

describe('planMigrations', () => {
  it('a fresh database (no ledger table) is pending from 0 and nothing is written', async () => {
    const a = adapter({ missingTable: true });
    const p = await planMigrations(a, migrations(2));
    assert.equal(p.status, 'pending');
    assert.deepEqual([p.current, p.latest, p.pending.length], [0, 2, 2]);
    assert.equal(a.calls.transaction, 0, 'a plan never writes');
  });

  it('after the runner applied everything the plan is current at the head, in one query', async () => {
    const dir = migrations(2);
    const a = adapter();
    assert.equal((await runMigrations(a, dir)).status, 'applied');
    a.calls.query = 0; a.calls.transaction = 0;
    const p = await planMigrations(a, dir);
    assert.deepEqual([p.status, p.current, p.latest, p.pending.length], ['current', 2, 2, 0]);
    assert.deepEqual([a.calls.query, a.calls.transaction], [1, 0]);
  });

  it('a new file after the last applied one is pending, by name', async () => {
    const dir = migrations(2);
    const a = adapter();
    await runMigrations(a, dir);
    fs.writeFileSync(path.join(dir, '0003_more.sql'), 'SELECT 1;\n');
    const p = await planMigrations(a, dir);
    assert.deepEqual([p.status, p.current, p.latest, p.pending], ['pending', 2, 3, ['0003_more']]);
  });

  it('NOT CHECKED, never current: unreachable database, drift, unreadable directory', async () => {
    const dir = migrations(1);
    assert.equal((await planMigrations(adapter({ down: true }), dir)).status, 'not_checked');
    const a = adapter();
    await runMigrations(a, dir);
    fs.writeFileSync(path.join(dir, '0001_t1.sql'), 'CREATE TABLE IF NOT EXISTS edited (id INT);\n');
    const drift = await planMigrations(a, dir);
    assert.equal(drift.status, 'not_checked');
    assert.equal(drift.code, 'checksum_drift');
    assert.equal((await planMigrations(a, path.join(dir, 'nope'))).status, 'not_checked');
  });
});

describe('pgEnvFromUrl', () => {
  it('maps a URL onto PG* variables, honours host/sslmode params and drops inherited PG*', () => {
    const e = pgEnvFromUrl('postgresql://u%40x:p%3Aw@db.example/app?sslmode=require&host=/run/pg', { PGHOST: 'old', PATH: '/bin', DATABASE_URL: 'x' });
    assert.deepEqual([e.PGHOST, e.PGUSER, e.PGPASSWORD, e.PGDATABASE, e.PGSSLMODE, e.PATH, e.DATABASE_URL], ['/run/pg', 'u@x', 'p:w', 'app', 'require', '/bin', undefined]);
  });
  it('refuses a non-postgres URL', () => {
    assert.equal(pgEnvFromUrl('mysql://a/b'), null);
    assert.equal(pgEnvFromUrl('not a url'), null);
  });
});

/** pg_dump / pg_restore stubs on a PATH of their own; they record argv and the PG* env. */
function stubBin({ dump = 'ok', list = 'ok', major = 16 } = {}) {
  const bin = tmp('gt-bin-');
  const log = path.join(bin, 'calls.log');
  fs.writeFileSync(path.join(bin, 'pg_dump'), `#!/bin/sh
if [ "$1" = "--version" ]; then echo "pg_dump (PostgreSQL) ${major}.4"; exit 0; fi
echo "pg_dump $* PGHOST=$PGHOST PGPASSWORD=$PGPASSWORD PGDATABASE=$PGDATABASE" >> "${log}"
${dump === 'hang' ? 'exec sleep 5' : dump === 'fail' ? 'echo "connection refused" >&2; exit 1' : 'f=""; while [ $# -gt 0 ]; do [ "$1" = "-f" ] && f="$2"; shift; done; echo PGDMP > "$f"'}
`, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'pg_restore'), `#!/bin/sh
echo "pg_restore $*" >> "${log}"
${list === 'empty' ? 'echo "; Archive created"; exit 0' : list === 'fail' ? 'exit 1' : 'echo "; Archive created"; echo "215; 1259 16385 TABLE public t1 gt"; exit 0'}
`, { mode: 0o755 });
  return { bin, log, env: { PATH: `${bin}:/usr/bin:/bin` } };
}
const URL_WITH_SECRET = 'postgresql://gt:TOPSECRET@db.example/app';
const NEON_URL = 'postgresql://gt:TOPSECRET@ep-cool-123.eu-west-2.aws.neon.tech/app';
const NEON_POOLED = 'postgresql://gt:TOPSECRET@ep-cool-123-pooler.eu-west-2.aws.neon.tech/app';
/** The app-adapter side of takeSnapshot, faked: the server major and the restore point. */
const fakeDb = (major) => ({
  async serverVersionNum() { return major * 10000 + 4; },
  async restorePoint() { return { ts: '2026-11-06 10:00:00.5+00', lsn: '0/1A2B3C8' }; },
});

describe('takeSnapshot', () => {
  const at = (n) => new Date(Date.UTC(2026, 10, 6, 10, 0, n));

  it('CONTROL: a working pg_dump gives a verified 0600 file in a 0700 directory, named from/to, URL never in argv', async () => {
    const s = stubBin();
    const dir = path.join(tmp('gt-snap-'), 'pre-migrate');
    const r = await takeSnapshot({ url: URL_WITH_SECRET, dir, from: 0, to: 3, env: s.env, now: at(0), db: fakeDb(16) });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(path.basename(r.path), '20261106T100000Z_0_to_3.dump');
    assert.equal(fs.statSync(r.path).mode & 0o777, 0o600);
    assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
    const log = fs.readFileSync(s.log, 'utf8');
    assert.match(log, /PGPASSWORD=TOPSECRET PGDATABASE=app/, 'credentials travel by environment');
    assert.doesNotMatch(log.split('\n').map((l) => l.split(' PGPASSWORD')[0]).join('\n'), /TOPSECRET|postgresql:/, 'not in any argument');
    assert.match(log, /pg_restore --list /);
  });

  it('keeps the newest 5 and removes the older ones', async () => {
    const s = stubBin();
    const dir = tmp('gt-snap-');
    for (let i = 0; i < 7; i += 1) assert.equal((await takeSnapshot({ url: URL_WITH_SECRET, dir, from: i, to: i + 1, env: s.env, now: at(i), db: fakeDb(16) })).ok, true);
    const kept = fs.readdirSync(dir).sort();
    assert.equal(kept.length, DEFAULT_KEEP);
    assert.match(kept[0], /T100002Z_2_to_3\.dump$/);
  });

  it('pg_dump missing is its own code and writes no file', async () => {
    const dir = tmp('gt-snap-');
    const r = await takeSnapshot({ url: URL_WITH_SECRET, dir, from: 0, to: 1, env: { PATH: tmp('gt-empty-') }, now: at(0), db: fakeDb(16) });
    assert.deepEqual([r.ok, r.code], [false, 'pg_dump_missing']);
    assert.deepEqual(fs.readdirSync(dir), []);
  });

  it('a failing dump is dump_failed, leaves no file, and the message carries no credential', async () => {
    const dir = tmp('gt-snap-');
    const r = await takeSnapshot({ url: URL_WITH_SECRET, dir, from: 0, to: 1, env: stubBin({ dump: 'fail' }).env, now: at(0), db: fakeDb(16) });
    assert.deepEqual([r.ok, r.code], [false, 'dump_failed']);
    assert.doesNotMatch(r.reason, /TOPSECRET/);
    assert.deepEqual(fs.readdirSync(dir), []);
  });

  it('a dump pg_restore --list calls empty (or cannot read) is verify_failed and is discarded', async () => {
    for (const list of ['empty', 'fail']) {
      const dir = tmp('gt-snap-');
      const r = await takeSnapshot({ url: URL_WITH_SECRET, dir, from: 0, to: 1, env: stubBin({ list }).env, now: at(0), db: fakeDb(16) });
      assert.deepEqual([r.ok, r.code], [false, 'verify_failed'], list);
      assert.deepEqual(fs.readdirSync(dir), [], list);
    }
  });

  it('no URL is no_url', async () => {
    assert.equal((await takeSnapshot({ url: '', dir: tmp('gt-snap-'), from: 0, to: 1, env: stubBin().env })).code, 'no_url');
  });
});

describe('takeSnapshot: versions, Neon, pooler, timeout (ADR-003 stage 3a review)', () => {
  const at = new Date(Date.UTC(2026, 10, 6, 10, 0, 0));
  const go = (url, major, serverMajor, env = {}) => {
    const s = stubBin({ major });
    const dir = tmp('gt-snap-');
    return takeSnapshot({ url, dir, from: 3, to: 4, env: { ...s.env, ...env }, now: at, db: fakeDb(serverMajor) }).then((r) => ({ r, dir, s }));
  };

  it('CONTROL 16 vs 16: a normal verified dump, no restore-point file', async () => {
    const { r, dir } = await go(NEON_URL, 16, 16);
    assert.equal(r.ok, true);
    assert.equal(r.kind, 'dump');
    assert.deepEqual(fs.readdirSync(dir), ['20261106T100000Z_3_to_4.dump']);
    assert.equal(r.verified, undefined, 'CONTROL: a real verified dump carries no unverified flag');
  });

  it('16 vs 17 on Neon: no dump; a 0600 restore-point file with host, LSN, both majors and the reason, never the credentials', async () => {
    const { r, dir, s } = await go(NEON_URL, 16, 17);
    assert.equal(r.ok, true);
    assert.equal(r.kind, 'neon-pitr');
    const file = path.join(dir, '20261106T100000Z_3_to_4.neon-pitr.json');
    assert.equal(r.path, file);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    const raw = fs.readFileSync(file, 'utf8');
    const rec = JSON.parse(raw);
    assert.deepEqual([rec.host, rec.lsn, rec.pgDumpMajor, rec.serverMajor], ['ep-cool-123.eu-west-2.aws.neon.tech', '0/1A2B3C8', 16, 17]);
    assert.match(rec.reason, /older than server 17/);
    assert.equal(rec.verified, false, 'the record says it is unverified');
    assert.equal(r.verified, false);
    assert.match(rec.reason, /UNVERIFIED/);
    assert.doesNotMatch(raw, /TOPSECRET|gt:/);
    assert.ok(!fs.existsSync(s.log) || !/-Fc/.test(fs.readFileSync(s.log, 'utf8')), 'pg_dump -Fc was not run');
  });

  it('16 vs 17 on a non-Neon host: refused naming both majors and the PGDG client; nothing written', async () => {
    const { r, dir } = await go(URL_WITH_SECRET, 16, 17);
    assert.deepEqual([r.ok, r.code], [false, 'version_mismatch']);
    assert.match(r.reason, /major 16.*major 17/);
    assert.match(r.reason, /postgresql-client-17.*PGDG/);
    assert.deepEqual(fs.readdirSync(dir), []);
  });

  it('a newer pg_dump than the server (17 vs 16) is fine on any host', async () => {
    assert.equal((await go(URL_WITH_SECRET, 17, 16)).r.kind, 'dump');
  });

  it('a pooler host is dumped through the direct host, and the URL is still not in argv', async () => {
    const { r, s } = await go(NEON_POOLED, 16, 16);
    assert.equal(r.ok, true);
    assert.equal(r.pooled, true);
    const log = fs.readFileSync(s.log, 'utf8');
    assert.match(log, /PGHOST=ep-cool-123\.eu-west-2\.aws\.neon\.tech /);
    assert.doesNotMatch(log, /-pooler/);
    assert.doesNotMatch(log.split('PGHOST')[0], /TOPSECRET|postgres/);
  });

  it('CONTROL: a direct Neon host is not flagged pooled', async () => {
    assert.equal((await go(NEON_URL, 16, 16)).r.pooled, false);
  });

  it('an unreadable server version is version_unknown, not a guess', async () => {
    const s = stubBin();
    const r = await takeSnapshot({ url: URL_WITH_SECRET, dir: tmp('gt-snap-'), from: 0, to: 1, env: s.env, db: { async serverVersionNum() { throw new Error('ECONNREFUSED'); } } });
    assert.deepEqual([r.ok, r.code], [false, 'version_unknown']);
  });

  it('a hanging pg_dump is killed at GATETEST_MIGRATE_DUMP_TIMEOUT_S and reported as timed out', async () => {
    const s = stubBin({ dump: 'hang' });
    const dir = tmp('gt-snap-');
    const t0 = Date.now();
    const r = await takeSnapshot({ url: URL_WITH_SECRET, dir, from: 0, to: 1, env: { ...s.env, GATETEST_MIGRATE_DUMP_TIMEOUT_S: '0.4' }, now: at, db: fakeDb(16) });
    assert.deepEqual([r.ok, r.code], [false, 'dump_failed']);
    assert.match(r.reason, /timed out after 0\.4s/);
    assert.ok(Date.now() - t0 < 4000, 'killed, not waited out');
    assert.deepEqual(fs.readdirSync(dir), []);
  });
});

describe('planMigrations: an empty migrations directory', () => {
  it('is not_checked with a reason, never a throw; CONTROL: a directory with one file plans', async () => {
    const empty = tmp('gt-plan-empty-');
    const p = await planMigrations(adapter(), empty);
    assert.equal(p.status, 'not_checked');
    assert.equal(p.code, 'no_files');
    assert.match(p.notChecked[0], /no migration files/);
    assert.equal((await planMigrations(adapter({ missingTable: true }), migrations(1))).status, 'pending');
  });
});

describe('db-migrate --plan and --snapshot', () => {
  it('--plan prints the facts and exits 0; no URL is 2; an unreadable ledger is 1', async () => {
    const dir = migrations(2);
    const ok = await plan({ DATABASE_URL: 'postgres://x/y' }, dir, () => adapter({ missingTable: true }));
    assert.equal(ok.code, 0);
    assert.match(ok.lines[0], /plan PENDING: current=0 latest=2 pending=2/);
    assert.equal((await plan({}, dir, () => adapter())).code, 2);
    const bad = await plan({ DATABASE_URL: 'postgres://x/y' }, dir, () => adapter({ down: true }));
    assert.equal(bad.code, 1);
    assert.match(bad.lines.join('\n'), /NOT CHECKED/);
  });

  it('--snapshot maps each failure to its own exit code and success to 0', async () => {
    const argv = ['--snapshot', '/d', '--from', '1', '--to', '2'];
    const env = { DATABASE_URL: 'postgres://x/y' };
    const run = async (r) => (await snapshot(argv, env, async () => r)).code;
    assert.equal(await run({ ok: true, kind: 'dump', path: '/d/x.dump', entries: 3, pruned: [] }), 0);
    assert.deepEqual(await Promise.all(['pg_dump_missing', 'dump_failed', 'verify_failed', 'version_unknown', 'version_mismatch'].map((code) => run({ ok: false, code, reason: 'r' }))), [3, 4, 5, 6, 7]);
    assert.equal((await snapshot(['--snapshot'], env, () => assert.fail('must not run'))).code, 1, 'bad usage is not checked');
  });
});

describe('the schema section of /api/platform-status', () => {
  const getAdapter = (a) => () => a;

  it('current, behind and not_checked are three different answers', async () => {
    const dir = migrations(2);
    const a = adapter();
    await runMigrations(a, dir);
    assert.deepEqual(await readSchemaStatus({ getAdapter: getAdapter(a), dir, force: true }), { version: 2, latest: 2, status: 'current' });
    fs.writeFileSync(path.join(dir, '0003_x.sql'), 'SELECT 1;\n');
    assert.deepEqual(await readSchemaStatus({ getAdapter: getAdapter(a), dir, force: true }), { version: 2, latest: 3, status: 'behind' });
    const down = await readSchemaStatus({ getAdapter: getAdapter(adapter({ down: true })), dir, force: true });
    assert.equal(down.status, 'not_checked');
    assert.match(down.reason, /^not checked: /);
  });

  it('never throws: no database connection and a build without migrations are not_checked with a reason', async () => {
    const dir = migrations(1);
    const noDb = await readSchemaStatus({ getAdapter: () => { throw new Error('DATABASE_URL is not set'); }, dir, force: true });
    assert.equal(noDb.status, 'not_checked');
    const noDir = await readSchemaStatus({ getAdapter: getAdapter(adapter()), dir: null, force: true });
    assert.equal(noDir.status, 'not_checked');
  });

  it('is cached: a second call inside the window does not touch the database', async () => {
    const dir = migrations(1);
    const a = adapter();
    await readSchemaStatus({ getAdapter: getAdapter(a), dir, now: 1000 });
    const q = a.calls.query;
    await readSchemaStatus({ getAdapter: getAdapter(a), dir, now: 2000 });
    assert.equal(a.calls.query, q, 'cached');
    await readSchemaStatus({ getAdapter: getAdapter(a), dir, now: 1000 + 31000 });
    assert.ok(a.calls.query > q, 'expired entry reads again');
  });

  it('the route returns it (the route is TypeScript, so the wiring is pinned in source)', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'website/app/api/platform-status/route.ts'), 'utf8');
    assert.match(src, /import \* as schemaStatus from "@\/app\/lib\/migrate\/status"/);
    assert.match(src, /schemaStatus\.readSchemaStatus\(/);
    assert.match(src, /database: \{ oldestTransaction \},\s*\n\s*schema,/);
  });
});
