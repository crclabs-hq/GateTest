// Control-pair unit tests for fail-closed RLS posture inspection in pre-migration
// snapshots (GT-4.3 / #34949): NOBYPASSRLS roles under FORCE ROW LEVEL SECURITY.
// Real PostgreSQL proof lives in tests/heavy/db-migrate-pg.test.js (test h).

'use strict';

const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { makeTempDir } = require('./helpers/tmp-dir');
const { takeSnapshot, evaluateRlsDumpPosture, isUnscopedReadQual, pgEnvFromUrl } = require('../website/app/lib/migrate/snapshot');
const { snapshot } = require('../scripts/db-migrate');

const PG_0016_QUAL = "(((COALESCE(current_setting('app.rls_enforce'::text, true), ''::text) <> 'strict'::text) AND (NULLIF(current_setting('app.tenant_id'::text, true), ''::text) IS NULL)) OR ((NULLIF(current_setting('app.tenant_id'::text, true), ''::text) IS NOT NULL) AND (lower(COALESCE(customer_email, ''::text)) = lower(current_setting('app.tenant_id'::text, true)))))";

const safePolicy = (tablename = 'api_keys', extra = {}) => ({
  schemaname: 'public', tablename, policyname: `${tablename}_tenant_isolation`, permissive: 'PERMISSIVE', cmd: 'ALL', qual: PG_0016_QUAL, applies_to_role: true, ...extra,
});

const safePosture = (overrides = {}) => ({
  bypassesRls: false,
  roleName: 'gatetest',
  rlsEnforce: '',
  tenantId: '',
  forcedTables: ['public.api_keys', 'public.scans'],
  policies: [safePolicy('api_keys'), safePolicy('scans')],
  ...overrides,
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
    assert.equal(isUnscopedReadQual(PG_0016_QUAL), true);
    assert.equal(isUnscopedReadQual('true'), true);
    assert.equal(isUnscopedReadQual('(true)'), true);
  });

  it('rejects deny-all, tenant-only, negated, extra-AND, quoted-ident, escape/dollar-quote, and CASE..END traps', () => {
    assert.equal(isUnscopedReadQual('false'), false);
    assert.equal(isUnscopedReadQual(''), false);
    assert.equal(isUnscopedReadQual(null), false);
    assert.equal(isUnscopedReadQual("(lower(customer_email) = lower(current_setting('app.tenant_id'::text, true)))"), false);
    assert.equal(isUnscopedReadQual("((COALESCE(current_setting('app.rls_enforce'::text, true), ''::text) <> 'strict'::text) AND (NULLIF(current_setting('app.tenant_id'::text, true), ''::text) IS NULL) AND (customer_email = 'admin@example.com'::text))"), false);
    assert.equal(isUnscopedReadQual("(NOT (COALESCE(current_setting('app.rls_enforce'::text, true), ''::text) <> 'strict'::text))"), false);
    assert.equal(isUnscopedReadQual('"a OR true OR b"'), false);
    assert.equal(isUnscopedReadQual('"a"" OR true ""b"'), false);
    assert.equal(isUnscopedReadQual("E'\\' OR true OR \\''"), false);
    assert.equal(isUnscopedReadQual('$$ OR true OR $$'), false);
    assert.equal(isUnscopedReadQual('CASE WHEN x = 1 OR true OR y = 2 THEN false ELSE false END'), false);
    assert.equal(isUnscopedReadQual('(CASE WHEN x = 1 OR true THEN false ELSE false END)'), false);
  });
});

describe('evaluateRlsDumpPosture', () => {
  it('CONTROL: bypass role and zero-forced-tables role do not need --enable-row-security', () => {
    assert.deepEqual(evaluateRlsDumpPosture(safePosture({ bypassesRls: true, rlsEnforce: 'strict' })), { ok: true, enableRowSecurity: false, forcedTables: [] });
    assert.deepEqual(evaluateRlsDumpPosture(safePosture({ forcedTables: [], policies: [] })), { ok: true, enableRowSecurity: false, forcedTables: [] });
  });

  it('CONTROL: non-bypass role with non-strict unscoped forced tables enables --enable-row-security', () => {
    const r = evaluateRlsDumpPosture(safePosture());
    assert.equal(r.ok, true);
    assert.equal(r.enableRowSecurity, true);
    assert.deepEqual(r.forcedTables, ['public.api_keys', 'public.scans']);
  });

  it('fails closed when app.rls_enforce is strict', () => {
    for (const rlsEnforce of ['strict', 'STRICT', ' strict ']) {
      const r = evaluateRlsDumpPosture(safePosture({ rlsEnforce }));
      assert.deepEqual([r.ok, r.code], [false, 'rls_partial_dump_refused']);
      assert.match(r.reason, /app\.rls_enforce='strict'/);
    }
  });

  it('fails closed when app.tenant_id is pinned and does not echo the tenant value', () => {
    const r = evaluateRlsDumpPosture(safePosture({ tenantId: 'alice@secret.example' }));
    assert.deepEqual([r.ok, r.code], [false, 'rls_partial_dump_refused']);
    assert.match(r.reason, /app\.tenant_id/);
    assert.doesNotMatch(r.reason, /alice@secret\.example/);
  });

  it('fails closed when PGOPTIONS or persisted server/role defaults set app.rls_enforce or app.tenant_id', () => {
    const r = evaluateRlsDumpPosture(safePosture({ pgOptions: '-c app.rls_enforce=off' }));
    assert.deepEqual([r.ok, r.code], [false, 'rls_partial_dump_refused']);
    assert.match(r.reason, /PGOPTIONS/);
    const pStrict = evaluateRlsDumpPosture(safePosture({ rlsEnforce: 'off', persistedGucs: ['app.rls_enforce=strict'] }));
    assert.deepEqual([pStrict.ok, pStrict.code], [false, 'rls_partial_dump_refused']);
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

  it('passes --enable-row-security only when needed, strips benign PGOPTIONS, and refuses RLS PGOPTIONS/?options=', async () => {
    assert.equal(pgEnvFromUrl(URL, { PGOPTIONS: '-c statement_timeout=5000' }).PGOPTIONS, undefined);
    const s1 = stubBin();
    const d1 = tmp('gt-rls-snap-');
    const r1 = await takeSnapshot({ url: URL, dir: d1, from: 16, to: 17, env: { ...s1.env, PGOPTIONS: '-c statement_timeout=5000' }, now: at, db: makeDb(async () => safePosture()) });
    assert.equal(r1.ok, true, JSON.stringify(r1));
    assert.equal(r1.enableRowSecurity, true);
    const log1 = fs.readFileSync(s1.log, 'utf8');
    assert.match(log1, /pg_dump --enable-row-security -Fc -f /);
    assert.match(log1, /PGOPTIONS=$/m);

    const dOptEnv = tmp('gt-rls-opt-env-');
    const rOptEnv = await takeSnapshot({ url: URL, dir: dOptEnv, from: 16, to: 17, env: { ...stubBin().env, PGOPTIONS: '-c app.rls_enforce=off' }, now: at, db: makeDb(async () => safePosture()) });
    assert.deepEqual([rOptEnv.ok, rOptEnv.code], [false, 'rls_partial_dump_refused']);
    assert.deepEqual(fs.readdirSync(dOptEnv), []);

    const dOptUrl = tmp('gt-rls-opt-url-');
    const rOptUrl = await takeSnapshot({ url: `${URL}&options=-c%20app.rls_enforce%3Doff`, dir: dOptUrl, from: 16, to: 17, env: stubBin().env, now: at, db: makeDb(async () => safePosture()) });
    assert.deepEqual([rOptUrl.ok, rOptUrl.code], [false, 'rls_partial_dump_refused']);
    assert.deepEqual(fs.readdirSync(dOptUrl), []);

    const s2 = stubBin();
    const d2 = tmp('gt-rls-snap-');
    const r2 = await takeSnapshot({ url: URL, dir: d2, from: 16, to: 17, env: s2.env, now: at, db: makeDb(async () => safePosture({ bypassesRls: true })) });
    assert.equal(r2.ok, true);
    assert.equal(r2.enableRowSecurity, false);
    assert.doesNotMatch(fs.readFileSync(s2.log, 'utf8'), /--enable-row-security/);
  });

  it('fails closed with zero dump files when posture is unsafe or posture query errors', async () => {
    const s1 = stubBin();
    const d1 = tmp('gt-rls-snap-');
    const refused = await takeSnapshot({ url: URL, dir: d1, from: 16, to: 17, env: s1.env, now: at, db: makeDb(async () => safePosture({ rlsEnforce: 'strict' })) });
    assert.deepEqual([refused.ok, refused.code], [false, 'rls_partial_dump_refused']);
    assert.deepEqual(fs.readdirSync(d1), []);
    assert.equal(fs.existsSync(s1.log), false, 'pg_dump -Fc never ran');

    const s2 = stubBin();
    const d2 = tmp('gt-rls-snap-');
    const errored = await takeSnapshot({ url: URL, dir: d2, from: 16, to: 17, env: s2.env, now: at, db: makeDb(async () => { throw new Error('permission denied for table pg_policies'); }) });
    assert.deepEqual([errored.ok, errored.code], [false, 'dump_failed']);
    assert.match(errored.reason, /RLS posture/);
    assert.deepEqual(fs.readdirSync(d2), []);
  });

  it('scripts/db-migrate.js --snapshot maps rls_partial_dump_refused to exit 4 (deploy exit 20)', async () => {
    const res = await snapshot(['--snapshot', '/d', '--from', '16', '--to', '17'], { DATABASE_URL: URL }, async () => ({
      ok: false, code: 'rls_partial_dump_refused', reason: 'strict RLS enabled',
    }));
    assert.equal(res.code, 4);
    assert.match(res.lines[0], /rls_partial_dump_refused/);
  });
});
