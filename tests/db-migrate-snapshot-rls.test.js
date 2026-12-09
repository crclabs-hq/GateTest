// Control-pair unit tests for fail-closed RLS posture inspection in pre-migration
// snapshots (GT-4.3 / #34949): NOBYPASSRLS roles under FORCE ROW LEVEL SECURITY.
// Real PostgreSQL proof lives in tests/heavy/db-migrate-pg.test.js (test h).

'use strict';

const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { makeTempDir } = require('./helpers/tmp-dir');
const { takeSnapshot, evaluateRlsDumpPosture, isUnscopedReadQual, pgEnvFromUrl, urlFromPgEnv } = require('../website/app/lib/migrate/snapshot');
const { snapshot } = require('../scripts/db-migrate');

const PG_0016_QUAL = "(((COALESCE(current_setting('app.rls_enforce'::text, true), ''::text) <> 'strict'::text) AND (NULLIF(current_setting('app.tenant_id'::text, true), ''::text) IS NULL)) OR ((NULLIF(current_setting('app.tenant_id'::text, true), ''::text) IS NOT NULL) AND (lower(COALESCE(customer_email, ''::text)) = lower(current_setting('app.tenant_id'::text, true)))))";

const safePolicy = (tablename = 'api_keys', extra = {}) => ({
  schemaname: 'public', tablename, policyname: `${tablename}_tenant_isolation`, permissive: 'PERMISSIVE', cmd: 'ALL', qual: PG_0016_QUAL, applies_to_role: true, ...extra,
});
const safePosture = (overrides = {}) => ({
  bypassesRls: false, roleName: 'gatetest', rlsEnforce: '', tenantId: '',
  forcedTables: ['public.api_keys', 'public.scans'], policies: [safePolicy('api_keys'), safePolicy('scans')], ...overrides,
});

const dirs = [];
const tmp = (p) => { const d = makeTempDir(p); dirs.push(d); return d; };
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

function stubBin() {
  const bin = tmp('gt-rls-bin-');
  const log = path.join(bin, 'calls.log');
  fs.writeFileSync(path.join(bin, 'pg_dump'), `#!/bin/sh
if [ "$1" = "--version" ]; then echo "pg_dump (PostgreSQL) 17.2"; exit 0; fi
echo "pg_dump $* PGOPTIONS=$PGOPTIONS" >> "${log}"
f=""; while [ $# -gt 0 ]; do [ "$1" = "-f" ] && f="$2"; shift; done; echo PGDMP > "$f"
`, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'pg_restore'), `#!/bin/sh
echo "; Archive created"; echo "215; 1259 16385 TABLE public api_keys gatetest"
`, { mode: 0o755 });
  return { bin, log, env: { PATH: `${bin}:/usr/bin:/bin` } };
}

describe('isUnscopedReadQual', () => {
  it('accepts PostgreSQL deparsed 0016 policy and unconditional true', () => {
    for (const q of [PG_0016_QUAL, 'true', '(true)']) assert.equal(isUnscopedReadQual(q), true);
  });
  it('rejects deny-all, tenant-only, negated, extra-AND, quoted-ident, escape/dollar-quote, and CASE..END traps', () => {
    for (const q of [
      'false', '', null, "(lower(customer_email) = lower(current_setting('app.tenant_id'::text, true)))",
      "((COALESCE(current_setting('app.rls_enforce'::text, true), ''::text) <> 'strict'::text) AND (NULLIF(current_setting('app.tenant_id'::text, true), ''::text) IS NULL) AND (customer_email = 'admin@example.com'::text))",
      "(NOT (COALESCE(current_setting('app.rls_enforce'::text, true), ''::text) <> 'strict'::text))",
      '"a OR true OR b"', '"a"" OR true ""b"', "E'\\' OR true OR \\''", '$$ OR true OR $$',
      'CASE WHEN x = 1 OR true OR y = 2 THEN false ELSE false END', '(CASE WHEN x = 1 OR true THEN false ELSE false END)', 'caféor(true)', 'cafe\u0301or(true)',
    ]) assert.equal(isUnscopedReadQual(q), false, String(q));
  });
});

describe('evaluateRlsDumpPosture', () => {
  it('CONTROL: bypass role and zero-forced-tables role do not need --enable-row-security', () => {
    assert.deepEqual(evaluateRlsDumpPosture(safePosture({ bypassesRls: true, rlsEnforce: 'strict' })), { ok: true, enableRowSecurity: false, forcedTables: [] });
    assert.deepEqual(evaluateRlsDumpPosture(safePosture({ forcedTables: [], policies: [] })), { ok: true, enableRowSecurity: false, forcedTables: [] });
  });
  it('CONTROL: non-bypass role with non-strict unscoped forced tables enables --enable-row-security', () => {
    assert.deepEqual(evaluateRlsDumpPosture(safePosture()), { ok: true, enableRowSecurity: true, forcedTables: ['public.api_keys', 'public.scans'] });
  });
  it('fails closed when app.rls_enforce is strict or app.tenant_id is pinned (without echoing tenant)', () => {
    for (const rlsEnforce of ['strict', 'STRICT', ' strict ']) {
      const r = evaluateRlsDumpPosture(safePosture({ rlsEnforce }));
      assert.deepEqual([r.ok, r.code], [false, 'rls_partial_dump_refused']);
      assert.match(r.reason, /app\.rls_enforce='strict'/);
    }
    const t = evaluateRlsDumpPosture(safePosture({ tenantId: 'alice@secret.example' }));
    assert.deepEqual([t.ok, t.code], [false, 'rls_partial_dump_refused']);
    assert.match(t.reason, /app\.tenant_id/);
    assert.doesNotMatch(t.reason, /alice@secret\.example/);
  });

  it('fails closed on PGOPTIONS, role mismatch, or persisted server/role defaults', () => {
    for (const p of [
      safePosture({ pgOptions: '-c app.rls_enforce=off' }),
      safePosture({ bypassesRls: true, pgOptions: '-c role=grp' }),
      safePosture({ bypassesRls: true, expectedRole: 'gatetest', roleName: 'superuser' }),
      safePosture({ rlsEnforce: 'off', persistedGucs: ['app.rls_enforce=strict'] }),
    ]) assert.deepEqual([evaluateRlsDumpPosture(p).ok, evaluateRlsDumpPosture(p).code], [false, 'rls_partial_dump_refused']);
    const pTenant = evaluateRlsDumpPosture(safePosture({ tenantId: '', persistedGucs: ['app.tenant_id=alice'] }));
    assert.deepEqual([pTenant.ok, pTenant.code], [false, 'rls_partial_dump_refused']);
    assert.doesNotMatch(pTenant.reason, /alice/);
  });

  it('fails closed on any RESTRICTIVE SELECT/ALL policy, even alongside a PERMISSIVE policy', () => {
    for (const cmd of ['SELECT', 'ALL']) {
      const r = evaluateRlsDumpPosture(safePosture({
        policies: [safePolicy('api_keys'), safePolicy('scans'), safePolicy('api_keys', { policyname: 'deny_r', permissive: 'RESTRICTIVE', cmd, qual: 'true' })],
      }));
      assert.deepEqual([r.ok, r.code], [false, 'rls_partial_dump_refused'], cmd);
      assert.match(r.reason, /RESTRICTIVE policy "deny_r"/);
    }
    const writeOnly = evaluateRlsDumpPosture(safePosture({
      policies: [safePolicy('api_keys'), safePolicy('scans'), safePolicy('api_keys', { policyname: 'ins_r', permissive: 'RESTRICTIVE', cmd: 'INSERT', qual: 'false' })],
    }));
    assert.equal(writeOnly.ok, true, 'INSERT-only restrictive policy does not affect pg_dump SELECT/COPY');
  });

  it('fails closed on USING(false), default-deny (no policies), or role-mismatched permissive policy', () => {
    const deny = evaluateRlsDumpPosture(safePosture({ policies: [safePolicy('api_keys', { qual: 'false' }), safePolicy('scans')] }));
    assert.deepEqual([deny.ok, deny.code], [false, 'rls_partial_dump_refused']);
    const missing = evaluateRlsDumpPosture(safePosture({ policies: [safePolicy('api_keys')] }));
    assert.deepEqual([missing.ok, missing.code], [false, 'rls_partial_dump_refused']);
    assert.match(missing.reason, /public\.scans/);
    const otherRole = evaluateRlsDumpPosture(safePosture({ policies: [safePolicy('api_keys', { applies_to_role: false }), safePolicy('scans')] }));
    assert.deepEqual([otherRole.ok, otherRole.code], [false, 'rls_partial_dump_refused']);
    assert.equal(evaluateRlsDumpPosture(null).code, 'rls_partial_dump_refused');
  });
});

describe('takeSnapshot + db-migrate --snapshot RLS integration', () => {
  const URL = 'postgresql://gatetest@localhost/gatetest?host=%2Fvar%2Frun%2Fpostgresql';
  const at = new Date(Date.UTC(2026, 11, 8, 1, 0, 0));
  const makeDb = (rlsDumpPosture) => ({ async serverVersionNum() { return 170002; }, rlsDumpPosture });

  it('passes --enable-row-security when safe, aligns ?user=/IPv6/malformed-%, and refuses PGOPTIONS/?options=', async () => {
    const over = pgEnvFromUrl(`${URL}&user=first&user=other&dbname=altdb`, { PGOPTIONS: '-c statement_timeout=5000' });
    assert.deepEqual([over.PGUSER, over.PGDATABASE, over.PGOPTIONS], ['other', 'altdb', undefined]);
    const ipv6 = pgEnvFromUrl('postgresql://u:p@[::1]:5432/db');
    assert.deepEqual([ipv6.PGHOST, urlFromPgEnv(ipv6)], ['::1', 'postgresql://u:p@[::1]:5432/db']);
    assert.equal(pgEnvFromUrl('postgresql://u%ZZ@localhost/db'), null);
    const noUser = pgEnvFromUrl('postgresql://localhost/app');
    assert.ok(noUser.PGUSER && noUser.PGUSER.length > 0 && noUser.PGPORT === '5432', 'omitted user/port default cleanly');
    const s1 = stubBin();
    const d1 = tmp('gt-rls-snap-');
    const r1 = await takeSnapshot({ url: URL, dir: d1, from: 16, to: 17, env: s1.env, now: at, db: makeDb(async () => safePosture()) });
    assert.equal(r1.ok, true, JSON.stringify(r1));
    assert.equal(r1.enableRowSecurity, true);
    assert.match(fs.readFileSync(s1.log, 'utf8'), /pg_dump --enable-row-security -Fc -f /);

    for (const [u, envExtra] of [
      [URL, { PGOPTIONS: '-c app.rls_enforce=off' }],
      [`${URL}&options=-c%20statement_timeout=1&options=-c%20app.rls_enforce%3Doff`, {}],
      [`${URL}&options=-c%20role=grp`, {}],
    ]) {
      const d = tmp('gt-rls-opt-');
      const r = await takeSnapshot({ url: u, dir: d, from: 16, to: 17, env: { ...stubBin().env, ...envExtra }, now: at, db: makeDb(async () => safePosture()) });
      assert.deepEqual([r.ok, r.code], [false, 'rls_partial_dump_refused'], u);
      assert.deepEqual(fs.readdirSync(d), []);
    }

    const s2 = stubBin();
    const d2 = tmp('gt-rls-snap-');
    const r2 = await takeSnapshot({ url: URL, dir: d2, from: 16, to: 17, env: s2.env, now: at, db: makeDb(async () => safePosture({ bypassesRls: true })) });
    assert.deepEqual([r2.ok, r2.enableRowSecurity], [true, false]);
    assert.doesNotMatch(fs.readFileSync(s2.log, 'utf8'), /--enable-row-security/);
  });

  it('fails closed with zero dump files when posture is unsafe or posture query errors', async () => {
    const s1 = stubBin(); const d1 = tmp('gt-rls-snap-');
    const refused = await takeSnapshot({ url: URL, dir: d1, from: 16, to: 17, env: s1.env, now: at, db: makeDb(async () => safePosture({ rlsEnforce: 'strict' })) });
    assert.deepEqual([refused.ok, refused.code], [false, 'rls_partial_dump_refused']);
    assert.deepEqual(fs.readdirSync(d1), []);
    assert.equal(fs.existsSync(s1.log), false, 'pg_dump -Fc never ran');
    const d2 = tmp('gt-rls-snap-');
    const errored = await takeSnapshot({ url: URL, dir: d2, from: 16, to: 17, env: stubBin().env, now: at, db: makeDb(async () => { throw new Error('permission denied for table pg_policies'); }) });
    assert.deepEqual([errored.ok, errored.code], [false, 'dump_failed']);
    assert.match(errored.reason, /RLS posture/);
    assert.deepEqual(fs.readdirSync(d2), []);
  });
  it('scripts/db-migrate.js --snapshot maps rls_partial_dump_refused to exit 4 (deploy exit 20)', async () => {
    const res = await snapshot(['--snapshot', '/d', '--from', '16', '--to', '17'], { DATABASE_URL: URL }, async () => ({ ok: false, code: 'rls_partial_dump_refused', reason: 'strict RLS enabled' }));
    assert.equal(res.code, 4);
    assert.match(res.lines[0], /rls_partial_dump_refused/);
  });
});
