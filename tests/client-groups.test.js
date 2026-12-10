'use strict';

// GT-C.23: agency client groups. Store behaviour runs against a REAL local PostgreSQL built by the
// migration runner (NOT CHECKED, never a pass, when no server binaries exist). Control pairs
// (Doctrine #3): every cross-tenant refusal sits beside the owner's own accepted call.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { startLocalPg } = require('./helpers/pg-local');
const { runMigrations } = require('../website/app/lib/migrate/runner');
const { fromUrl } = require('../website/app/lib/migrate/adapter');
const gate = require('../website/app/lib/migrate/require-schema');
const store = require('../website/app/lib/client-groups-store');

const WEB = path.join(__dirname, '..', 'website');
const A = 'owner-a@example.test';
const B = 'owner-b@example.test';
const RANGE = store.periodRange('2026-11');
let pg;
let sql;

before(async () => {
  pg = startLocalPg();
  if (!pg.available) return;
  sql = pg.sql;
  const adapter = fromUrl(pg.url, { ...process.env, GATETEST_DB_DRIVER: 'pg' });
  const r = await runMigrations(adapter, path.join(WEB, 'migrations', 'schema'));
  if (r.status !== 'applied') throw new Error(`migrations: ${r.status}`);
  gate.useAdapterForTests(adapter);
});
after(() => { gate.useAdapterForTests(null); if (pg && pg.available) pg.stop(); });

const skipNoPg = (t) => {
  if (pg && pg.available) return false;
  t.skip(`NOT CHECKED: ${pg && pg.reason}`);
  return true;
};

const addScan = (id, email, repo, at) => sql`
  INSERT INTO scans (id, session_id, customer_email, repo_url, tier, created_at)
  VALUES (${id}, ${id}, ${email}, ${repo}, 'quick', ${at})`;

describe('input parsing (no database)', () => {
  it('accepts an https logo and normalises repos; refuses javascript:, http and a bad repo', () => {
    const ok = store.parseClientInput({ name: ' Acme ', logoUrl: 'https://cdn.example.test/a.png', repos: ['https://GitHub.com/Acme/Web.git', 'github.com/acme/web'] });
    assert.deepEqual(ok, { name: 'Acme', logoUrl: 'https://cdn.example.test/a.png', repos: ['github.com/acme/web'] });
    assert.ok(store.parseClientInput({ name: 'x', logoUrl: 'javascript:alert(1)' }).invalid, 'logoUrl');
    assert.equal(store.parseClientInput({ name: 'x', logoUrl: 'http://cdn.example.test/a.png' }).invalid, 'logoUrl');
    assert.ok(store.parseClientInput({ name: 'x', repos: ['nonsense'] }).invalid, 'repos');
    assert.equal(store.parseClientInput({ name: '   ' }).invalid, 'name');
    assert.deepEqual(store.parseClientInput({ logoUrl: null }, { partial: true }), { logoUrl: null });
  });

  it('periodRange is a half-open UTC month; a malformed period is null', () => {
    assert.deepEqual(store.periodRange('2026-12'), { period: '2026-12', start: '2026-12-01T00:00:00.000Z', end: '2027-01-01T00:00:00.000Z' });
    assert.equal(store.periodRange('2026-13'), null);
    assert.equal(store.periodRange('nope'), null);
  });

  it('the branded export goes through the existing renderer and escapes the client name', () => {
    const client = { name: '<script>x</script>', logoUrl: 'https://cdn.example.test/a.png', scans: 2, repos: ['github.com/a/b'], repoScans: [{ repo: 'github.com/a/b', scans: 2 }] };
    const html = store.renderClientReport(client, RANGE);
    assert.match(html, /<table>|<table/);
    assert.match(html, /<img src="https:\/\/cdn\.example\.test\/a\.png"/);
    assert.ok(!html.includes('<script>x</script>'));
    assert.match(html, /&lt;script&gt;x&lt;\/script&gt;/);
    assert.ok(!store.renderClientReport({ ...client, logoUrl: null }, RANGE).includes('<img'));
  });
});

describe('tenant scoping (real PostgreSQL)', () => {
  it('owner e-mail case is one account: mixed-case writes and reads reach the same clients', async (t) => {
    if (skipNoPg(t)) return;
    const id = await store.createClient(sql, 'Case.Owner@Example.test ', store.parseClientInput({ name: 'CaseCo' }));
    assert.ok(id);
    // Control: the lowercase spelling sees it; the mixed spelling sees the same single client.
    assert.deepEqual((await store.listClients(sql, 'case.owner@example.test', RANGE)).map((c) => c.name), ['CaseCo']);
    assert.deepEqual((await store.listClients(sql, 'CASE.OWNER@EXAMPLE.TEST', RANGE)).map((c) => c.name), ['CaseCo']);
    // A different owner still sees nothing.
    assert.deepEqual(await store.listClients(sql, 'other.owner@example.test', RANGE), []);
    assert.equal(await store.deleteClient(sql, 'CASE.owner@example.test', id), true);
  });

  it('org A cannot read, update, delete or count against org B clients', async (t) => {
    if (skipNoPg(t)) return;
    const idA = await store.createClient(sql, A, store.parseClientInput({ name: 'Acme', repos: ['github.com/acme/web'] }));
    const idB = await store.createClient(sql, B, store.parseClientInput({ name: 'Bravo', repos: ['github.com/bravo/api'] }));
    assert.ok(idA && idB);
    // Control: each owner sees their own client.
    assert.deepEqual((await store.listClients(sql, A, RANGE)).map((c) => c.name), ['Acme']);
    assert.deepEqual((await store.listClients(sql, B, RANGE)).map((c) => c.name), ['Bravo']);
    // A cannot touch B's id.
    assert.equal(await store.updateClient(sql, A, idB, { name: 'Hijack', repos: ['github.com/acme/web'] }), false);
    assert.equal(await store.deleteClient(sql, A, idB), false);
    const b = await store.listClients(sql, B, RANGE);
    assert.deepEqual([b[0].name, b[0].repos], ['Bravo', ['github.com/bravo/api']]);
    // Control: the owner can update and delete.
    assert.equal(await store.updateClient(sql, B, idB, { name: 'Bravo Co' }), true);
    assert.equal(await store.deleteClient(sql, B, idB), true);
    assert.deepEqual(await store.listClients(sql, B, RANGE), []);
    assert.equal(await store.deleteClient(sql, A, idA), true);
  });

  it('two owners may use the same client name and repo; one owner may not reuse a name', async (t) => {
    if (skipNoPg(t)) return;
    const a = await store.createClient(sql, A, store.parseClientInput({ name: 'Shared', repos: ['github.com/x/y'] }));
    const b = await store.createClient(sql, B, store.parseClientInput({ name: 'Shared', repos: ['github.com/x/y'] }));
    assert.ok(a && b);
    assert.equal(await store.createClient(sql, A, store.parseClientInput({ name: 'shared' })), null);
    await store.deleteClient(sql, A, a);
    await store.deleteClient(sql, B, b);
  });

  it('a repo belongs to one client per owner: assigning it elsewhere moves it', async (t) => {
    if (skipNoPg(t)) return;
    const one = await store.createClient(sql, A, store.parseClientInput({ name: 'One', repos: ['github.com/m/n'] }));
    const two = await store.createClient(sql, A, store.parseClientInput({ name: 'Two', repos: ['github.com/m/n'] }));
    const byName = Object.fromEntries((await store.listClients(sql, A, RANGE)).map((c) => [c.name, c.repos]));
    assert.deepEqual(byName, { One: [], Two: ['github.com/m/n'] });
    await store.deleteClient(sql, A, one);
    await store.deleteClient(sql, A, two);
  });
});

describe('per-client scan counts (real PostgreSQL)', () => {
  it('counts only this owner scans of the client repos inside the period', async (t) => {
    if (skipNoPg(t)) return;
    await addScan('s1', A, 'https://github.com/Acme/Web', '2026-11-03T10:00:00Z');
    await addScan('s2', A, 'https://github.com/acme/web.git', '2026-11-30T23:59:59Z');
    await addScan('s3', A, 'https://github.com/acme/web', '2026-12-01T00:00:00Z'); // next period
    await addScan('s4', A, 'https://github.com/acme/web', '2026-10-31T23:59:59Z'); // previous period
    await addScan('s5', B, 'https://github.com/acme/web', '2026-11-10T10:00:00Z'); // another owner's scan of the same repo
    await addScan('s6', A, 'https://github.com/acme/other', '2026-11-10T10:00:00Z'); // not in the client
    const id = await store.createClient(sql, A, store.parseClientInput({ name: 'Counted', repos: ['github.com/acme/web'] }));
    const [c] = await store.listClients(sql, A, RANGE);
    assert.equal(c.scans, 2);
    assert.deepEqual(c.repoScans, [{ repo: 'github.com/acme/web', scans: 2 }]);
    const idB = await store.createClient(sql, B, store.parseClientInput({ name: 'Counted', repos: ['github.com/acme/web'] }));
    assert.equal((await store.listClients(sql, B, RANGE))[0].scans, 1);
    await store.deleteClient(sql, A, id);
    await store.deleteClient(sql, B, idB);
  });
});

describe('route and store contract (source shape)', () => {
  const route = fs.readFileSync(path.join(WEB, 'app', 'api', 'account', 'clients', 'route.ts'), 'utf8');
  const storeSrc = fs.readFileSync(path.join(WEB, 'app', 'lib', 'client-groups-store.js'), 'utf8');

  it('exports the four verbs and takes identity from the verified session, not the body', () => {
    for (const verb of ['GET', 'POST', 'PUT', 'DELETE']) assert.match(route, new RegExp(`export (async function|const) ${verb}\\b`));
    assert.match(route, /sessionAccount\(\)/);
    assert.match(route, /csrfOk\(req\)/);
    assert.ok(!/body\.(email|owner)/.test(route));
  });

  it('every store statement on client tables filters on owner_email; no billing code is imported', () => {
    const statements = storeSrc.match(/tx`[^`]*`/g) || [];
    assert.ok(statements.length >= 8);
    for (const s of statements) assert.match(s, /owner_email|LOWER\(customer_email\)/, s);
    assert.ok(!/(require\(|from )[^\n]*(stripe|billing)/i.test(storeSrc + route));
  });

  it('the migration is a numbered schema migration the runner owns', () => {
    assert.ok(fs.existsSync(path.join(WEB, 'migrations', 'schema', '0020_client_groups.sql')));
  });
});
