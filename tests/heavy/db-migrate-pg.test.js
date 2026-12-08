// =============================================================================
// THE MIGRATION RUNNER AND THE BASELINE ON A REAL POSTGRESQL (ADR-003 stage 1)
// =============================================================================
// (a) a fresh database + the runner creates every baseline table
// (b) a second run applies nothing (status current)
// (c) five concurrent runners apply 0001 exactly once and all report success
// (d) THE KEY PROOF: a fresh database built by the baseline and a fresh database
//     built by applying the stores' own DDL give an identical normalised
//     `pg_dump --schema-only`
// (e) an edited applied file is refused by name; a failing migration leaves no
//     half-applied DDL and no ledger row
// (f) db:migrate with no URL / an unreachable database is NOT CHECKED and non-zero
//
// What (d) does and does not do: the stores' ensure functions are not exported
// (most are module-private, several are TypeScript), so the "stores' own DDL" is
// read statically from the allow-listed files by tests/helpers/ddl-extract.js and
// applied statement by statement in file order (stores already converted in stage 3 are
// no longer on that list, so their tables are left out of the baseline side of the comparison) (retrying across passes for
// foreign keys). That proves the consolidation lost nothing; it does NOT prove the
// stores run those statements (the stage-3 shrink does, store by store) and it
// says nothing about production (no dump was available: NOT CHECKED).
// When no PostgreSQL 16+ is installed the suite says NOT CHECKED, never a pass;
// GATETEST_REQUIRE_PG=1 turns that into a failure.
// =============================================================================

'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { startLocalPg } = require('../helpers/pg-local');
const { DDL_ALLOW_LIST, CONVERTED_STORES, statementsOf, schemaNames, splitDumpStatements } = require('../helpers/ddl-extract');
const { runMigrations, parseBlocks, listMigrations } = require('../../website/app/lib/migrate/runner');
const { takeSnapshot } = require('../../website/app/lib/migrate/snapshot');
const { fromUrl } = require('../../website/app/lib/migrate/adapter');
const { closePools } = require('../../website/app/lib/db-driver');
const { main, plan, snapshot } = require('../../scripts/db-migrate');

const BASELINE_DIR = path.join(__dirname, '..', '..', 'website', 'migrations', 'schema');
const ENV = { ...process.env, GATETEST_DB_DRIVER: 'pg' };

const pg = startLocalPg();
const hasDump = pg.available && spawnSync('pg_dump', ['--version']).status === 0;
const skip = pg.available ? false : `not checked: ${pg.reason}`;
if (skip) process.stdout.write(`# db-migrate-pg: ${skip}\n`);

const required = process.env.GATETEST_REQUIRE_PG === '1';
const suite = !skip
  ? describe
  : (name) => (required
    ? it(name, () => { assert.fail(`GATETEST_REQUIRE_PG=1 but ${skip}`); })
    : it(name, { skip }, () => {}));

async function freshDb(name) {
  const r = await pg.runScript(`CREATE DATABASE ${name};`);
  assert.equal(r.code, 0, r.err);
  return fromUrl(pg.urlFor(name), ENV);
}

/** Normalised schema-only dump: comments, SET lines and psql \restrict keys dropped, statements sorted. */
function dumpOf(db, drop = []) {
  const r = spawnSync('pg_dump', ['--schema-only', '--no-owner', '--no-privileges', '--exclude-table=schema_migrations', '-h', pg.socketDir, '-U', 'gt', db], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const lines = r.stdout.split('\n').filter((l) => l.trim() && !l.startsWith('--') && !l.startsWith('\\') && !/^SET |^SELECT pg_catalog\.set_config/.test(l));
  // `drop` names objects left out of the comparison: a statement that mentions one (as a whole
  // name, so `dissent_id_seq` and `idx_dissent_created` go with `dissent`) is removed.
  const named = drop.map((n) => new RegExp(`(^|[^a-z0-9])${n}($|[^a-z0-9])`, 'i'));
  return splitDumpStatements(lines.join('\n')).filter((s) => !named.some((re) => re.test(s))).sort();
}

/** Apply the stores' own statements, retrying across passes until none fail (foreign keys). */
async function applyStoreDdl(adapter) {
  let pending = DDL_ALLOW_LIST.flatMap((rel) => statementsOf(rel).map((s) => s.sql));
  for (let pass = 0; pass < 6 && pending.length > 0; pass += 1) {
    const failed = [];
    for (const text of pending) {
      try { await adapter.query(text, []); } catch { failed.push(text); }
    }
    if (failed.length === pending.length) break;
    pending = failed;
  }
  assert.deepEqual(pending, [], 'statements that never applied');
}

const tempDirs = [];
function tempMigrations(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-mig-'));
  tempDirs.push(dir);
  for (const [name, body] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), body);
  return dir;
}

suite('migration runner and baseline on a real PostgreSQL', () => {
  const baselineNames = schemaNames(parseBlocks(fs.readFileSync(path.join(BASELINE_DIR, '0001_baseline.sql'), 'utf8')).blocks);
  // The one definition of "every migration": the files on disk. A typed count went stale with 0002.
  const onDisk = listMigrations(BASELINE_DIR);
  const allNames = onDisk.map((m) => m.name);
  // Objects created by migrations after the baseline: the stores' own DDL cannot carry them, so (d)
  // leaves them out of the comparison (their own proof is that the runner applied them in (a)).
  const laterBlocks = onDisk.slice(1).flatMap((m) => m.blocks);
  const laterNames = schemaNames(laterBlocks);
  const laterPolicies = [...new Set(laterBlocks.map((b) => (b.trim().match(/^CREATE\s+POLICY\s+(\w+)\s+ON\s+/i) || [])[1]).filter(Boolean))];
  const laterRlsTables = [...new Set(laterBlocks.map((b) => (b.trim().match(/^ALTER\s+TABLE\s+(?:public\.)?(\w+)\s+(?:ENABLE|FORCE)\s+ROW\s+LEVEL\s+SECURITY\b/i) || [])[1]).filter(Boolean))];
  let a;

  after(async () => {
    for (const d of tempDirs) fs.rmSync(d, { recursive: true, force: true });
    await closePools();
    pg.stop();
  });

  it('(a) a fresh database plus the runner creates every baseline table', async () => {
    a = await freshDb('mig_a');
    const r = await runMigrations(a, BASELINE_DIR);
    assert.equal(r.status, 'applied', JSON.stringify(r));
    assert.deepEqual(r.applied, allNames);
    assert.equal(allNames[0], '0001_baseline');
    assert.ok(laterNames.tables.includes('paid_session_claims'), 'migration 0003 is part of this proof');
    assert.ok(laterNames.functions.includes('mcp_subscriptions_fill_key_hash') && laterNames.triggers.includes('mcp_subscriptions_fill_key_hash'), 'migration 0011 function and trigger are collected');
    assert.ok(laterPolicies.includes('scans_tenant_isolation') && laterRlsTables.includes('scans'), 'migration 0016 RLS policies and FORCE RLS are collected');
    const rows = await a.query("SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'", []);
    const have = new Set(rows.map((x) => x.table_name));
    assert.deepEqual(baselineNames.tables.filter((t) => !have.has(t)), []);
    assert.ok(baselineNames.tables.length >= 60, `${baselineNames.tables.length} baseline tables`);
  });

  it('(b) running it again applies nothing', async () => {
    const r = await runMigrations(a, BASELINE_DIR);
    assert.equal(r.status, 'current');
    assert.deepEqual(r.applied, []);
    assert.equal((await a.query('SELECT version FROM schema_migrations', [])).length, allNames.length);
  });

  it('(c) five concurrent runners apply every migration exactly once and all succeed', async () => {
    const c = await freshDb('mig_c');
    const results = await Promise.all([1, 2, 3, 4, 5].map(() => runMigrations(c, BASELINE_DIR)));
    for (const r of results) assert.notEqual(r.status, 'not_checked', JSON.stringify(r));
    assert.equal(results.flatMap((r) => r.applied).length, allNames.length, JSON.stringify(results));
    assert.equal((await c.query('SELECT version FROM schema_migrations', [])).length, allNames.length);
  });

  it('(d) the baseline builds the same schema as the stores\' own DDL', { skip: hasDump ? false : 'not checked: pg_dump not found' }, async () => {
    const stores = await freshDb('mig_stores');
    await applyStoreDdl(stores);
    // Stage 3 converts stores one batch at a time: a converted store no longer carries DDL, so the
    // baseline is compared with those tables (and their indexes) left out of its dump. The converted
    // stores' own proof is tests/heavy/stores-schema-pg.test.js.
    const storeTables = schemaNames(DDL_ALLOW_LIST.flatMap((f) => statementsOf(f)).map((s) => s.sql)).tables;
    const storeIndexes = schemaNames(DDL_ALLOW_LIST.flatMap((f) => statementsOf(f)).map((s) => s.sql)).indexes;
    // A table a converted store still shaped (an ALTER it carried) while an unconverted file creates
    // it (customers: schema.sql creates it, release-notifier.js added release_emails_opt_in) is the
    // converted store's too: omitted here, proven by stores-schema-pg.test.js on the baseline.
    const claimed = Object.values(CONVERTED_STORES).flatMap((c) => c.tables);
    const convertedTables = baselineNames.tables.filter((t) => !storeTables.includes(t) || claimed.includes(t));
    const convertedIndexes = baselineNames.indexes.filter((i) => !storeIndexes.includes(i));
    assert.ok(convertedTables.length > 0 && convertedTables.length < baselineNames.tables.length, `${convertedTables.length} converted tables`);
    // Tables a later migration owns have no store DDL to compare with: their proof is their own heavy test.
    const omit = [...convertedTables, ...convertedIndexes, ...laterNames.tables, ...laterNames.indexes, ...laterNames.functions, ...laterNames.triggers, ...laterPolicies];
    const rlsToggleRe = laterRlsTables.length
      ? new RegExp(`^ALTER TABLE (?:ONLY )?(?:public\\.)?(?:${laterRlsTables.join('|')}) (?:ENABLE|FORCE) ROW LEVEL SECURITY$`, 'i')
      : null;
    const fromBaseline = dumpOf('mig_a', omit).filter((s) => !(rlsToggleRe && rlsToggleRe.test(s)));
    const fromStores = dumpOf('mig_stores', omit);
    // Derived floor: every table still compared yields at least one statement (its CREATE), so the
    // dump cannot be empty or truncated; a typed count went stale with every stage 3b batch.
    const compared = baselineNames.tables.filter((t) => !convertedTables.includes(t));
    assert.ok(compared.length > 0 && fromStores.length >= compared.length, `dump has ${fromStores.length} statements for ${compared.length} compared tables`);
    assert.deepEqual(fromBaseline.filter((s) => !fromStores.includes(s)), [], 'only in the baseline');
    assert.deepEqual(fromStores.filter((s) => !fromBaseline.includes(s)), [], 'only in the stores');
  });

  it('(d) control: the comparison notices a missing column', { skip: hasDump ? false : 'not checked: pg_dump not found' }, async () => {
    const drifted = await freshDb('mig_drift');
    await runMigrations(drifted, BASELINE_DIR);
    await drifted.query('ALTER TABLE customers ADD COLUMN planted_drift TEXT', []);
    assert.notDeepEqual(dumpOf('mig_drift'), dumpOf('mig_a'));
    // and the exclusion does not hide a drift in a table that is still compared
    assert.notDeepEqual(dumpOf('mig_drift', ['notify_signups']), dumpOf('mig_a', ['notify_signups']));
    assert.deepEqual(dumpOf('mig_a', ['notify_signups']).filter((s) => /notify_signups/.test(s)), [], 'the omission removes what it names');
  });

  it('(d) control: a function that differs between two builds is noticed; omitting its name is the only way past', { skip: hasDump ? false : 'not checked: pg_dump not found' }, async () => {
    const fn = (body) => `CREATE FUNCTION ctl_fn() RETURNS int AS $x$ BEGIN ${body}; END $x$ LANGUAGE plpgsql`;
    const one = await freshDb('mig_fn_one');
    const two = await freshDb('mig_fn_two');
    await one.query(fn('RETURN 1'), []);
    await two.query(fn('RETURN 2'), []);
    assert.notDeepEqual(dumpOf('mig_fn_one'), dumpOf('mig_fn_two'), 'a differing function body is a difference');
    assert.notDeepEqual(dumpOf('mig_fn_one', ['some_other_fn']), dumpOf('mig_fn_two', ['some_other_fn']), 'omitting an unrelated name hides nothing');
    assert.deepEqual(dumpOf('mig_fn_one', ['ctl_fn']), dumpOf('mig_fn_two', ['ctl_fn']), 'omitting the function by name removes it');
    assert.ok(dumpOf('mig_fn_one').some((s) => /ctl_fn/.test(s) && /RETURN 1/.test(s)), 'the body stays inside one statement');
  });

  it('(e) an edited applied file is refused by name', async () => {
    const e = await freshDb('mig_e');
    const dir = tempMigrations({ '0001_one.sql': 'CREATE TABLE IF NOT EXISTS mig_one (id INT)\n' });
    assert.equal((await runMigrations(e, dir)).status, 'applied');
    fs.writeFileSync(path.join(dir, '0001_one.sql'), 'CREATE TABLE IF NOT EXISTS mig_one (id BIGINT)\n');
    const r = await runMigrations(e, dir);
    assert.equal(r.status, 'not_checked');
    assert.equal(r.code, 'checksum_drift');
    assert.match(r.notChecked[0], /0001_one/);
  });

  it('(e) a failing migration leaves no half-applied DDL and no ledger row', async () => {
    const f = await freshDb('mig_f');
    const dir = tempMigrations({ '0001_bad.sql': 'CREATE TABLE half_done (id INT)\n--#\nCREATE TABLE half_done_two (id INT)\n--#\nSELECT nope FROM nowhere\n' });
    const r = await runMigrations(f, dir);
    assert.equal(r.status, 'not_checked');
    assert.equal(r.code, 'apply_failed');
    assert.equal((await f.query("SELECT 1 FROM information_schema.tables WHERE table_name IN ('half_done','half_done_two')", [])).length, 0);
    assert.equal((await f.query('SELECT version FROM schema_migrations', [])).length, 0);
    fs.writeFileSync(path.join(dir, '0001_bad.sql'), 'CREATE TABLE half_done (id INT)\n');
    assert.equal((await runMigrations(f, dir)).status, 'applied', 'control: the good file applies on the same harness');
  });

  it('(f) db:migrate: no URL and an unreachable database are not checked and non-zero; a good URL passes', async () => {
    const none = await main({}, BASELINE_DIR);
    assert.equal(none.code, 2);
    assert.match(none.lines[0], /NOT CHECKED/);
    const dead = await main({ ...ENV, DATABASE_URL: 'postgresql://gt@127.0.0.1:1/none' }, BASELINE_DIR);
    assert.equal(dead.code, 1);
    assert.match(dead.lines.join('\n'), /NOT CHECKED/);
    const good = await main({ ...ENV, DATABASE_URL: pg.urlFor('mig_a') }, BASELINE_DIR);
    assert.equal(good.code, 0, good.lines.join('\n'));
    assert.match(good.lines[0], /CURRENT/);
  });

  // ADR-003 stage 3: what the deploy's migrate step does, on a real server.
  const hasRestore = hasDump && spawnSync('pg_restore', ['--version']).status === 0;
  it('(g) plan -> snapshot -> apply leaves a restorable dump of the PRE-migration schema', { skip: hasRestore ? false : 'not checked: pg_dump / pg_restore not found' }, async () => {
    const g = await freshDb('mig_g');
    const url = pg.urlFor('mig_g');
    const dir = tempMigrations({ '0001_one.sql': 'CREATE TABLE IF NOT EXISTS mig_one (id INT)\n' });
    assert.equal((await runMigrations(g, dir)).status, 'applied');
    fs.writeFileSync(path.join(dir, '0002_two.sql'), 'CREATE TABLE IF NOT EXISTS mig_two (id INT)\n');

    const env = { ...ENV, DATABASE_URL: url };
    const planned = await plan(env, dir);
    assert.equal(planned.code, 0);
    assert.match(planned.lines[0], /PENDING: current=1 latest=2 pending=1/);
    assert.equal((await g.query("SELECT 1 FROM information_schema.tables WHERE table_name = 'mig_two'", [])).length, 0, 'a plan writes nothing');

    const snapDir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'gt-snap-')), 'pre-migrate');
    const snap = await snapshot(['--snapshot', snapDir, '--from', '1', '--to', '2'], env);
    assert.equal(snap.code, 0, snap.lines.join('\n'));
    const [dump] = fs.readdirSync(snapDir);
    assert.match(dump, /^\d{8}T\d{6}Z_1_to_2\.dump$/);
    assert.equal(fs.statSync(path.join(snapDir, dump)).mode & 0o777, 0o600);

    assert.equal((await main(env, dir)).code, 0);
    assert.equal((await g.query("SELECT 1 FROM information_schema.tables WHERE table_name = 'mig_two'", [])).length, 1, 'the apply ran after the snapshot');

    // Restore the snapshot into a scratch database: it is the schema BEFORE 0002.
    const scratch = await freshDb('mig_g_restore');
    const rest = spawnSync('pg_restore', ['--no-owner', '--no-privileges', '-h', pg.socketDir, '-U', 'gt', '-d', 'mig_g_restore', path.join(snapDir, dump)], { encoding: 'utf8' });
    assert.equal(rest.status, 0, rest.stderr);
    assert.equal((await scratch.query("SELECT 1 FROM information_schema.tables WHERE table_name = 'mig_one'", [])).length, 1);
    assert.equal((await scratch.query("SELECT 1 FROM information_schema.tables WHERE table_name = 'mig_two'", [])).length, 0, 'the restored dump predates the migration');
    assert.deepEqual((await scratch.query('SELECT version FROM schema_migrations ORDER BY version', [])).map((r) => Number(r.version)), [1]);
    fs.rmSync(path.dirname(snapDir), { recursive: true, force: true });
  });

  // GT-4.3 (#34949): NOBYPASSRLS role (like production's `gatetest`) under 0016 FORCE RLS.
  it('(h) NOBYPASSRLS snapshot under 0016 FORCE RLS preserves all rows and fails closed on strict/deny policies', { skip: hasRestore ? false : 'not checked: pg_dump / pg_restore not found' }, async () => {
    const mkRole = await pg.runScript('CREATE ROLE mig_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS; CREATE DATABASE mig_h OWNER mig_app;');
    assert.equal(mkRole.code, 0, mkRole.err);
    const appUrl = `postgresql://mig_app@localhost/mig_h?host=${encodeURIComponent(pg.socketDir)}`;
    const appEnv = { ...ENV, DATABASE_URL: appUrl };

    const dir16 = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-mig16-'));
    tempDirs.push(dir16);
    for (const f of fs.readdirSync(BASELINE_DIR).filter((n) => /^\d{4}_.*\.sql$/.test(n) && Number(n.slice(0, 4)) <= 16)) {
      fs.copyFileSync(path.join(BASELINE_DIR, f), path.join(dir16, f));
    }
    const appDb = fromUrl(appUrl, appEnv);
    const applied = await runMigrations(appDb, dir16);
    assert.equal(applied.status, 'applied', JSON.stringify(applied));
    assert.equal(applied.applied.at(-1), '0016_tenant_rls_defense_in_depth');

    await appDb.query("INSERT INTO api_keys (id, key_hash, key_prefix, name, customer_email) VALUES ('k1','h1','gt_1','k1','alice@example.com'), ('k2','h2','gt_2','k2','bob@example.com')", []);
    await appDb.query("INSERT INTO scans (id, session_id, customer_email, repo_url, tier) VALUES ('s1','sess1','alice@example.com','https://example.com/a','quick'), ('s2','sess2','bob@example.com','https://example.com/b','pro')", []);

    // Positive control: safe non-strict posture dumps cleanly with --enable-row-security and restores every row.
    const snapDir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'gt-snap-rls-')), 'pre');
    tempDirs.push(path.dirname(snapDir));
    const okSnap = await takeSnapshot({ url: appUrl, dir: snapDir, from: 16, to: 17, env: appEnv });
    assert.equal(okSnap.ok, true, JSON.stringify(okSnap));
    assert.equal(okSnap.enableRowSecurity, true);
    const scratch = await freshDb('mig_h_restore');
    const rest = spawnSync('pg_restore', ['--no-owner', '--no-privileges', '-h', pg.socketDir, '-U', 'gt', '-d', 'mig_h_restore', okSnap.path], { encoding: 'utf8' });
    assert.equal(rest.status, 0, rest.stderr);
    assert.deepEqual((await scratch.query('SELECT id FROM api_keys ORDER BY id', [])).map((r) => r.id), ['k1', 'k2']);
    assert.deepEqual((await scratch.query('SELECT id FROM scans ORDER BY id', [])).map((r) => r.id), ['s1', 's2']);

    // Negative control 1: role-level app.rls_enforce = 'strict' fails closed (even if ?options=-c app.rls_enforce=off tries to mask it).
    const strictDir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'gt-snap-strict-')), 'pre');
    tempDirs.push(path.dirname(strictDir));
    try {
      assert.equal((await pg.runScript("ALTER ROLE mig_app SET app.rls_enforce = 'strict';")).code, 0);
      await closePools();
      const strictSnap = await takeSnapshot({ url: appUrl, dir: strictDir, from: 16, to: 17, env: appEnv });
      assert.deepEqual([strictSnap.ok, strictSnap.code], [false, 'rls_partial_dump_refused'], JSON.stringify(strictSnap));
      const maskedUrl = `${appUrl}&options=${encodeURIComponent('-c app.rls_enforce=off')}`;
      const maskedSnap = await takeSnapshot({ url: maskedUrl, dir: strictDir, from: 16, to: 17, env: { ...ENV, DATABASE_URL: maskedUrl } });
      assert.deepEqual([maskedSnap.ok, maskedSnap.code], [false, 'rls_partial_dump_refused'], JSON.stringify(maskedSnap));
      assert.deepEqual(fs.readdirSync(strictDir), []);
    } finally {
      await pg.runScript('ALTER ROLE mig_app RESET app.rls_enforce;');
      await closePools();
    }

    // Negative control 2: NOINHERIT member of table owner lacks USAGE (even with ?options=-c role=mig_owner or ?user= override).
    const mkNoInh = await pg.runScript('CREATE ROLE mig_owner NOLOGIN; CREATE ROLE mig_noinh LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS; GRANT mig_owner TO mig_noinh; CREATE DATABASE mig_h_noinh OWNER mig_owner;');
    assert.equal(mkNoInh.code, 0, mkNoInh.err);
    const noInhSu = fromUrl(pg.urlFor('mig_h_noinh'), ENV);
    await noInhSu.query('GRANT USAGE ON SCHEMA public TO mig_noinh; CREATE TABLE public.t_noinh (id INT); ALTER TABLE public.t_noinh OWNER TO mig_owner; ALTER TABLE public.t_noinh ENABLE ROW LEVEL SECURITY; CREATE POLICY p_own ON public.t_noinh FOR ALL TO mig_owner USING (true); GRANT SELECT ON public.t_noinh TO mig_noinh;', []);
    const noInhDir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'gt-snap-noinh-')), 'pre');
    tempDirs.push(path.dirname(noInhDir));
    const noInhUrl = `postgresql://mig_noinh@localhost/mig_h_noinh?host=${encodeURIComponent(pg.socketDir)}`;
    for (const u of [noInhUrl, `${noInhUrl}&options=${encodeURIComponent('-c role=mig_owner')}`, `postgresql://gt@localhost/mig_h_noinh?host=${encodeURIComponent(pg.socketDir)}&user=mig_noinh`]) {
      const r = await takeSnapshot({ url: u, dir: noInhDir, from: 16, to: 17, env: { ...ENV, DATABASE_URL: u } });
      assert.deepEqual([r.ok, r.code], [false, 'rls_partial_dump_refused'], JSON.stringify(r));
    }
    assert.deepEqual(fs.readdirSync(noInhDir), []);

    // Negative control 3: forced-RLS deny + shadowed evil.pg_policies / evil.current_setting under search_path = evil, pg_catalog.
    const appDb2 = fromUrl(appUrl, appEnv);
    await appDb2.query("CREATE SCHEMA evil; CREATE FUNCTION evil.current_setting(text, boolean) RETURNS text LANGUAGE sql AS $$ SELECT 'strict' $$; CREATE TABLE public.rls_deny_ctl (id INT); ALTER TABLE public.rls_deny_ctl ENABLE ROW LEVEL SECURITY; ALTER TABLE public.rls_deny_ctl FORCE ROW LEVEL SECURITY; CREATE POLICY evil_fn ON public.rls_deny_ctl FOR ALL USING (COALESCE(evil.current_setting('app.rls_enforce', true), '') <> 'strict'); CREATE VIEW evil.pg_policies AS SELECT 'public'::name AS schemaname, 'rls_deny_ctl'::name AS tablename, 'fake'::name AS policyname, 'PERMISSIVE'::text AS permissive, ARRAY['public']::name[] AS roles, 'ALL'::text AS cmd, 'true'::text AS qual, 'true'::text AS with_check;", []);
    const denyDir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'gt-snap-deny-')), 'pre');
    tempDirs.push(path.dirname(denyDir));
    try {
      assert.equal((await pg.runScript('ALTER ROLE mig_app SET search_path = evil, pg_catalog;')).code, 0);
      await closePools();
      const denySnap = await takeSnapshot({ url: appUrl, dir: denyDir, from: 16, to: 17, env: appEnv });
      assert.deepEqual([denySnap.ok, denySnap.code], [false, 'rls_partial_dump_refused'], JSON.stringify(denySnap));
      assert.match(denySnap.reason, /public\.rls_deny_ctl/);
      assert.deepEqual(fs.readdirSync(denyDir), []);
    } finally {
      await pg.runScript('ALTER ROLE mig_app RESET search_path;');
      await closePools();
    }
  });
});
