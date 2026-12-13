'use strict';
/**
 * GT-C.23 per-client billing attribution + CSV/HTML export tests:
 * pure integer-cent math, paid vs free vs pending/failed exclusion, multi-currency honesty,
 * CSV formula-injection neutralization, HTML XSS controls, route contract, and real
 * PostgreSQL 16 NOBYPASSRLS (`app.rls_enforce = 'strict'`, `poolMax = 1`) tenant isolation.
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const attr = require('../src/core/client-attribution');
const store = require('../website/app/lib/client-groups-store');
const { startLocalPg } = require('./helpers/pg-local');
const { runMigrations } = require('../website/app/lib/migrate/runner');
const { fromUrl } = require('../website/app/lib/migrate/adapter');
const gate = require('../website/app/lib/migrate/require-schema');
const { createSql, closePools } = require('../website/app/lib/db-driver');
const { loadTsRoute } = require('./helpers/load-ts-route');

const MIGRATIONS_DIR = path.join(__dirname, '..', 'website', 'migrations', 'schema');
const PG_ENV = { ...process.env, GATETEST_DB_DRIVER: 'pg' };
const RANGE = store.periodRange('2026-11');
const A = 'agency-a@example.test';
const B = 'agency-b@example.test';
const ORIGIN = 'https://gatetest.test';

describe('GT-C.23 pure attribution helpers (no database)', () => {
  it('parses decimal dollar strings to exact integer cents without float drift', () => {
    for (const [raw, want] of [['499.00', 49900], ['19.99', 1999], ['0.29', 29], ['49.5', 4950], ['19.995', 2000], [0, 0], [null, 0], ['-10.00', 0], ['NaN', 0]]) {
      assert.equal(attr.parseDecimalToCents(raw), want);
    }
    assert.equal(attr.formatCents(49900, 'usd'), 'USD 499.00');
    assert.equal(attr.formatCents(5, 'eur'), 'EUR 0.05');
  });

  it('attributes completed paid scans and excludes unpaid, failed, and pending scans from spend', () => {
    const res = attr.aggregateClientAttribution({
      clients: [{ id: '1', name: 'Acme', logo_url: 'https://cdn.example.test/acme.png' }],
      repos: [{ client_id: '1', repo: 'github.com/acme/web' }],
      scanRows: [
        { repo_url: 'https://github.com/acme/web', tier: 'nuclear', status: 'completed', tier_price_usd: '499.00' },
        { repo_url: 'https://github.com/acme/web', tier: 'quick', status: 'completed', tier_price_usd: '0.00' },
        { repo_url: 'https://github.com/acme/web', tier: 'free', status: 'completed', tier_price_usd: null },
        { repo_url: 'https://github.com/acme/web', tier: 'nuclear', status: 'failed', tier_price_usd: '499.00' },
        { repo_url: 'https://github.com/acme/web', tier: 'full', status: 'pending', tier_price_usd: '49.00' },
        { repo_url: 'https://github.com/acme/web', tier: 'full', status: 'running', paid_n: 1, paid_cents: 4900 },
      ],
      normalizeRepo: (u) => String(u).replace(/^https?:\/\//i, '').toLowerCase(),
    });
    const [c] = res.clients;
    assert.deepEqual([c.scans, c.repoScans], [6, [{ repo: 'github.com/acme/web', scans: 6 }]]);
    assert.deepEqual([c.attribution.paidScans, c.attribution.freeScans, c.attribution.unbilledScans, c.attribution.currency, c.attribution.totalCents, c.attribution.multiCurrency], [1, 2, 3, 'usd', 49900, false]);
    assert.deepEqual(c.attribution.totalsByCurrency, { usd: 49900 });
    assert.deepEqual([res.unattributed.scans, res.unattributed.totalCents, res.unattributed.currency], [0, 0, null]);
  });

  it('multi-currency honesty: never sums USD and EUR into a single misleading total', () => {
    const res = attr.aggregateClientAttribution({
      clients: [{ id: '1', name: 'GlobalCo', logo_url: null }, { id: '2', name: 'UsdOnly', logo_url: null }],
      repos: [{ client_id: '1', repo: 'github.com/global/us' }, { client_id: '1', repo: 'github.com/global/eu' }, { client_id: '2', repo: 'github.com/usd/app' }],
      scanRows: [
        { repo_url: 'github.com/global/us', tier: 'nuclear', status: 'completed', amount_cents: 49900, currency: 'USD' },
        { repo_url: 'github.com/global/eu', tier: 'full', status: 'completed', amount_cents: 19900, currency: 'eur' },
        { repo_url: 'github.com/global/eu', tier: 'free', status: 'completed', amount_cents: 0, currency: 'gbp' },
        { repo_url: 'github.com/usd/app', tier: 'full', status: 'completed', amount_cents: 4900, currency: 'usd' },
      ],
      normalizeRepo: (u) => String(u).toLowerCase(),
    });
    const [globalCo, usdOnly] = res.clients;
    assert.deepEqual([globalCo.attribution.multiCurrency, globalCo.attribution.currency, globalCo.attribution.totalCents], [true, null, null]);
    assert.deepEqual(globalCo.attribution.totalsByCurrency, { eur: 19900, usd: 49900 });
    assert.equal(attr.formatTotalsByCurrency(globalCo.attribution.totalsByCurrency), 'EUR 199.00 + USD 499.00');
    assert.deepEqual([usdOnly.attribution.multiCurrency, usdOnly.attribution.currency, usdOnly.attribution.totalCents], [false, 'usd', 4900]);
    assert.deepEqual(usdOnly.attribution.totalsByCurrency, { usd: 4900 });

    const html = store.renderClientReport(globalCo, RANGE);
    assert.match(html, /EUR 199\.00 \+ USD 499\.00/);
    assert.match(html, /not summed/i);
    assert.ok(!html.includes('698.00'));
    const csv = attr.renderAttributionCsv(res.clients, RANGE, res.unattributed);
    assert.match(csv, /2026-11,1,GlobalCo,client,2,3,2,1,0,MULTI,,EUR 199\.00 \+ USD 499\.00/);
    assert.match(csv, /2026-11,2,UsdOnly,client,1,1,1,0,0,USD,4900,USD 49\.00/);
  });

  it('neutralizes CSV spreadsheet formula injection while leaving benign cells intact (control pair)', () => {
    for (const [raw, want] of [
      ['=HYPERLINK("https://evil.test","go")', '"\'=HYPERLINK(""https://evil.test"",""go"")"'],
      ['+CMD|\'/C calc\'!A0', '"\'+CMD|\'/C calc\'!A0"'], ['-2+3', '"\'-2+3"'],
      ['@SUM(A1:A2)', '"\'@SUM(A1:A2)"'], ['\t=1+1', '"\'\t=1+1"'], ['  =1+1', '"\'  =1+1"'],
      ['Acme Corp', 'Acme Corp'], [49900, '49900'],
    ]) assert.equal(attr.csvCell(raw), want);
  });

  it('escapes client name, repo URLs, and rejects unsafe logoUrl in branded HTML report (XSS negative control)', () => {
    const evilClient = {
      id: '9', name: '<script>alert(1)</script> $& "Corp"', logoUrl: 'javascript:alert(1)',
      repos: ['github.com/a/<img src=x onerror=alert(1)>'], scans: 1,
      repoScans: [{ repo: 'github.com/a/<img src=x onerror=alert(1)>', scans: 1 }],
      attribution: {
        paidScans: 1, freeScans: 0, unbilledScans: 0, totalsByCurrency: { usd: 4900 }, multiCurrency: false, currency: 'usd', totalCents: 4900,
        byTier: [{ tier: '<b>full</b>', scans: 1, paidScans: 1, freeScans: 0, unbilledScans: 0, totalsByCurrency: { usd: 4900 }, multiCurrency: false, currency: 'usd', totalCents: 4900 }],
        byRepo: [{ repo: 'github.com/a/<img src=x onerror=alert(1)>', scans: 1, paidScans: 1, freeScans: 0, unbilledScans: 0, totalsByCurrency: { usd: 4900 }, multiCurrency: false, currency: 'usd', totalCents: 4900 }],
      },
    };
    const html = store.renderClientReport(evilClient, RANGE);
    assert.ok(!html.includes('<script>alert(1)</script>') && !html.includes('<img ') && !html.includes('javascript:alert') && !html.includes('onerror=alert(1)>'));
    assert.equal((html.match(/<body>/g) || []).length, 1, '$& in client name must not duplicate <body>');
    assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
    assert.match(html, /Billing Attribution/);
    assert.match(html, /USD 49\.00/);
  });
});

describe('GT-C.23 /api/account/clients attribution + CSV route contract', () => {
  const jsonRes = (body, init = {}) => ({
    status: init.status || 200, headers: new Headers(init.headers || {}), body,
    async json() { return typeof body === 'string' ? JSON.parse(body) : body; },
    async text() { return typeof body === 'string' ? body : JSON.stringify(body); },
  });
  const NextResponse = Object.assign(function NextResponse(body, init) { return jsonRes(body, init); }, { json: (body, init) => jsonRes(body, init) });
  const loadRoute = (storeOverride) => loadTsRoute('app/api/account/clients/route.ts', {
    'next/server': { NextResponse, NextRequest: class {} },
    '@/app/lib/db': { getDb: () => ({}) },
    '@/app/lib/password-auth-http': { csrfOk: () => true },
    '@/app/lib/verified-account': {
      sessionAccount: async () => ({ state: 'verified', email: A, login: 'a', accessToken: null }),
      emailNotVerified: () => jsonRes({ error: 'email_not_verified' }, { status: 403 }),
    },
    '@/app/lib/client-groups-store': storeOverride,
  });
  const makeReq = (url) => ({ method: 'GET', headers: new Headers({ host: 'gatetest.test', origin: ORIGIN }), url, nextUrl: new URL(url) });

  it('serves JSON with unattributed summary, formula-safe CSV export, and rejects bad format combos', async () => {
    const sample = attr.aggregateClientAttribution({
      clients: [{ id: '7', name: '=EvilCo', logo_url: null }],
      repos: [{ client_id: '7', repo: 'github.com/acme/web' }],
      scanRows: [
        { repo_url: 'github.com/acme/web', tier: 'full', status: 'completed', tier_price_usd: '49.00' },
        { repo_url: 'github.com/acme/extra', tier: 'quick', status: 'completed', tier_price_usd: '19.00' },
      ],
      normalizeRepo: (u) => String(u).toLowerCase(),
    });
    const route = loadRoute({ ...store, listClientsWithAttribution: async () => sample });
    const jsonOut = await route.GET(makeReq(`${ORIGIN}/api/account/clients?period=2026-11`));
    assert.equal(jsonOut.status, 200);
    assert.equal(jsonOut.headers.get('cache-control'), 'no-store');
    const payload = await jsonOut.json();
    assert.deepEqual([payload.clients[0].attribution.totalCents, payload.unattributed.totalCents], [4900, 1900]);

    const csvOut = await route.GET(makeReq(`${ORIGIN}/api/account/clients?period=2026-11&format=csv`));
    assert.equal(csvOut.status, 200);
    assert.match(csvOut.headers.get('content-type'), /^text\/csv/);
    assert.equal(csvOut.headers.get('x-content-type-options'), 'nosniff');
    assert.match(csvOut.headers.get('content-disposition'), /client-attribution-2026-11\.csv/);
    const csvText = await csvOut.text();
    assert.match(csvText, /"'=EvilCo"/);
    assert.match(csvText, /Unattributed,unattributed,1,1,1,0,0,USD,1900,USD 19\.00/);
    assert.equal((await route.GET(makeReq(`${ORIGIN}/api/account/clients?period=2026-11&format=xml`))).status, 400);
    assert.equal((await route.GET(makeReq(`${ORIGIN}/api/account/clients?period=2026-11&report=7&format=csv`))).status, 400);
  });

  it('fails closed with 503 when database read throws', async () => {
    const route = loadRoute({ ...store, listClientsWithAttribution: async () => { throw new Error('ECONNREFUSED 10.0.0.5:5432'); } });
    const res = await route.GET(makeReq(`${ORIGIN}/api/account/clients?period=2026-11`));
    assert.equal(res.status, 503);
    assert.ok(!JSON.stringify(await res.json()).includes('10.0.0.5'));
  });
});

const pg = startLocalPg();
const pgRequired = process.env.GATETEST_REQUIRE_PG === '1';
const pgSuite = pg.available ? describe : (name) => describe(name, () => {
  it(`NOT CHECKED when local PostgreSQL is absent (${pg.reason})`, () => {
    if (pgRequired) assert.fail(`GATETEST_REQUIRE_PG=1 but NOT CHECKED: ${pg.reason}`);
    assert.equal(pg.available, false);
  });
});

pgSuite('GT-C.23 per-client billing attribution on real PostgreSQL 16 (NOBYPASSRLS, poolMax=1)', () => {
  const DB_NAME = 'gt_c23_client_attr';
  const roleUrl = (role) => pg.urlFor(DB_NAME).replace('//gt@', `//${role}@`);
  let appSql;

  before(async () => {
    assert.equal((await pg.runScript(`
      CREATE ROLE gatetest_migrator_c23 LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
      CREATE ROLE gatetest_app_c23 LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT;
      ALTER ROLE gatetest_app_c23 SET app.rls_enforce = 'strict';
      CREATE DATABASE ${DB_NAME} OWNER gatetest_migrator_c23;
    `)).code, 0);
    assert.equal((await pg.runScript(`
      REVOKE CREATE ON SCHEMA public FROM PUBLIC; ALTER SCHEMA public OWNER TO gatetest_migrator_c23;
      GRANT USAGE, CREATE ON SCHEMA public TO gatetest_migrator_c23; GRANT CONNECT ON DATABASE ${DB_NAME} TO gatetest_app_c23;
      GRANT USAGE ON SCHEMA public TO gatetest_app_c23; REVOKE CREATE ON SCHEMA public FROM gatetest_app_c23;
    `, ['-d', DB_NAME])).code, 0);
    const migratorAdapter = fromUrl(roleUrl('gatetest_migrator_c23'), PG_ENV);
    assert.equal((await runMigrations(migratorAdapter, MIGRATIONS_DIR)).status, 'applied');
    gate.useAdapterForTests(migratorAdapter);
    assert.equal((await pg.runScript(`
      GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO gatetest_app_c23;
      GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO gatetest_app_c23;
    `, ['-d', DB_NAME, '-U', 'gatetest_migrator_c23'])).code, 0);

    const migratorSql = createSql(roleUrl('gatetest_migrator_c23'), {}, { ...PG_ENV, GATETEST_DB_POOL_MAX: '2' });
    appSql = createSql(roleUrl('gatetest_app_c23'), {}, { ...PG_ENV, GATETEST_DB_POOL_MAX: '1' });
    await migratorSql`INSERT INTO public.scans (id, session_id, customer_email, repo_url, tier, status, tier_price_usd, created_at) VALUES
      ('a1', 's-a1', ${A}, 'https://github.com/Acme/Web', 'full', 'completed', 49.00, '2026-11-05T10:00:00Z'),
      ('a2', 's-a2', ${A}, 'https://github.com/acme/web.git', 'nuclear', 'completed', 499.00, '2026-11-10T10:00:00Z'),
      ('a3', 's-a3', ${A}, 'https://github.com/acme/web', 'free', 'completed', NULL, '2026-11-11T10:00:00Z'),
      ('a4', 's-a4', ${A}, 'https://github.com/acme/web', 'nuclear', 'failed', 499.00, '2026-11-12T10:00:00Z'),
      ('a5', 's-a5', ${A}, 'https://github.com/acme/web', 'full', 'pending', 49.00, '2026-11-13T10:00:00Z'),
      ('a6', 's-a6', ${A}, 'https://github.com/acme/web', 'full', 'completed', 49.00, '2026-12-01T00:00:00Z'),
      ('a7', 's-a7', ${A}, 'https://github.com/acme/api', 'quick', 'completed', 19.00, '2026-11-15T10:00:00Z'),
      ('a8', 's-a8', ${A}, 'https://github.com/beta/app', 'quick', 'completed', 19.50, '2026-11-16T10:00:00Z'),
      ('a9', 's-a9', ${A}, 'https://github.com/acme/unassigned', 'full', 'completed', 49.00, '2026-11-17T10:00:00Z'),
      ('b1', 's-b1', ${B}, 'https://github.com/acme/web', 'nuclear', 'completed', 999.00, '2026-11-18T10:00:00Z')`;
    await migratorSql.end?.();
  });

  after(async () => { gate.useAdapterForTests(null); await closePools(); pg.stop(); });

  it('attributes exact paid spend per client under NOBYPASSRLS and isolates Tenant B scans on the same repo URL', async () => {
    const idAcme = await store.createClient(appSql, A, store.parseClientInput({ name: 'Acme', logoUrl: 'https://cdn.example.test/acme.png', repos: ['https://github.com/acme/web', 'https://github.com/acme/api'] }));
    const idBeta = await store.createClient(appSql, A, store.parseClientInput({ name: 'Beta', repos: ['https://github.com/beta/app'] }));
    const idRival = await store.createClient(appSql, B, store.parseClientInput({ name: 'Rival', repos: ['https://github.com/acme/web'] }));
    assert.ok(idAcme && idBeta && idRival);

    const resA = await store.listClientsWithAttribution(appSql, ` ${A.toUpperCase()} `, RANGE);
    assert.deepEqual(resA.clients.map((c) => c.name), ['Acme', 'Beta']);
    const [acme, beta] = resA.clients;
    assert.deepEqual([acme.scans, acme.attribution.paidScans, acme.attribution.freeScans, acme.attribution.unbilledScans, acme.attribution.currency, acme.attribution.totalCents], [6, 3, 1, 2, 'usd', 56700]);
    assert.deepEqual(acme.attribution.totalsByCurrency, { usd: 56700 });
    assert.deepEqual(
      acme.attribution.byTier.map((t) => [t.tier, t.scans, t.paidScans, t.totalCents]),
      [['free', 1, 0, 0], ['full', 2, 1, 4900], ['nuclear', 2, 1, 49900], ['quick', 1, 1, 1900]],
    );
    assert.deepEqual(acme.attribution.byRepo.map((r) => [r.repo, r.scans, r.paidScans, r.totalCents]), [['github.com/acme/api', 1, 1, 1900], ['github.com/acme/web', 5, 2, 54800]]);
    assert.deepEqual([beta.scans, beta.attribution.paidScans, beta.attribution.totalCents], [1, 1, 1950]);
    assert.deepEqual([resA.unattributed.scans, resA.unattributed.paidScans, resA.unattributed.totalCents], [1, 1, 4900]);
    assert.deepEqual(resA.unattributed.repos, ['github.com/acme/unassigned']);

    const htmlA = store.renderClientReport(acme, RANGE);
    assert.match(htmlA, /USD 567\.00/);
    assert.match(htmlA, /USD 499\.00/);
    assert.match(htmlA, /USD 49\.00/);
    assert.match(htmlA, /USD 19\.00/);
    assert.ok(!htmlA.includes('999.00') && !htmlA.includes('Rival'));

    const csvA = store.renderAttributionCsv(resA.clients, RANGE, resA.unattributed);
    assert.match(csvA, /,Acme,client,2,6,3,1,2,USD,56700,USD 567\.00,/);
    assert.match(csvA, /,Beta,client,1,1,1,0,0,USD,1950,USD 19\.50,/);
    assert.match(csvA, /,Unattributed,unattributed,1,1,1,0,0,USD,4900,USD 49\.00,/);
    assert.ok(!csvA.includes('99900'));

    const resB = await store.listClientsWithAttribution(appSql, B, RANGE);
    assert.deepEqual(resB.clients.map((c) => c.name), ['Rival']);
    assert.deepEqual([resB.clients[0].scans, resB.clients[0].attribution.paidScans, resB.clients[0].attribution.totalCents, resB.unattributed.scans, resB.unattributed.totalCents], [1, 1, 99900, 0, 0]);
  });
});
