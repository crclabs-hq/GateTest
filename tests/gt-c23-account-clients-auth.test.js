'use strict';
/**
 * GT-C.23b: /api/account/clients refuses the signed-out (401), the unverified (403), and a cross-origin
 * write (403) on every exported method, scopes every call to the SESSION e-mail (never the body's),
 * and answers another account's client id 404. Control: the verified, same-origin caller succeeds.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadTsRoute, WEB } = require('./helpers/load-ts-route');

const ROUTE = 'app/api/account/clients/route.ts';
const ME = 'me@example.com';
const THEM = 'them@example.com';
const ORIGIN = 'https://gatetest.test';

const jsonRes = (body, init = {}) => ({
  status: init.status || 200,
  headers: new Headers(init.headers || {}),
  body,
  async json() { return typeof body === 'string' ? JSON.parse(body) : body; },
});
const NextResponse = Object.assign(function NextResponse(body, init) { return jsonRes(body, init); }, {
  json: (body, init) => jsonRes(body, init),
});

/** Tenant-aware in-memory store: an id owned by another e-mail is invisible (like owner_email = $1). */
function fakeStore() {
  const rows = [{ id: 'c-mine', owner: ME, name: 'Mine' }, { id: 'c-theirs', owner: THEM, name: 'Theirs' }];
  const calls = [];
  const rec = (op, owner, extra) => calls.push({ op, owner, ...extra });
  return {
    calls,
    rows,
    periodRange: (p) => (/^\d{4}-\d{2}$/.test(p || '') ? { period: p } : null),
    listClients: async (_db, owner) => { rec('list', owner); return rows.filter((r) => r.owner === owner).map((r) => ({ id: r.id, name: r.name })); },
    renderClientReport: (c) => `<html>${c.name}</html>`,
    parseClientInput: (b) => (b && b.name === '' ? { invalid: 'name' } : { name: b && b.name }),
    createClient: async (_db, owner, input) => { rec('create', owner, { input }); return 'new-id'; },
    updateClient: async (_db, owner, id) => { rec('update', owner, { id }); return rows.some((r) => r.id === id && r.owner === owner); },
    deleteClient: async (_db, owner, id) => { rec('delete', owner, { id }); return rows.some((r) => r.id === id && r.owner === owner); },
  };
}

function load(account, store = fakeStore()) {
  const policy = require(path.join(WEB, 'app/lib/password-auth-policy.js'));
  const route = loadTsRoute(ROUTE, {
    'next/server': { NextResponse, NextRequest: class {} },
    '@/app/lib/db': { getDb: () => ({}) },
    '@/app/lib/password-auth-http': {
      csrfOk: (req) => policy.checkSameOrigin({
        origin: req.headers.get('origin'), secFetchSite: req.headers.get('sec-fetch-site'), host: req.headers.get('host'),
        forwardedHost: null, forwardedProto: null,
      }, ORIGIN).ok,
    },
    '@/app/lib/verified-account': {
      sessionAccount: async () => account,
      emailNotVerified: () => jsonRes({ error: 'email_not_verified' }, { status: 403 }),
    },
    '@/app/lib/client-groups-store': store,
  });
  return { route, store };
}

function req(method, { url = `${ORIGIN}/api/account/clients?period=2026-12`, body, origin = ORIGIN } = {}) {
  const headers = new Headers({ host: 'gatetest.test', 'content-type': 'application/json' });
  if (origin) headers.set('origin', origin);
  const u = new URL(url);
  const payload = body === undefined ? undefined : JSON.stringify(body);
  return {
    method, headers, url, nextUrl: u,
    body: payload === undefined ? null : new Response(payload).body,
    async json() { return JSON.parse(payload); },
    async text() { return payload || ''; },
    clone() { return req(method, { url, body, origin }); },
  };
}

const SIGNED_OUT = { state: 'signed_out' };
const UNVERIFIED = { state: 'unverified', login: 'x', accessToken: null };
const VERIFIED = { state: 'verified', email: ME, login: 'me', accessToken: null };
const METHODS = ['GET', 'POST', 'PUT', 'DELETE'];
const BODY = { id: 'c-mine', name: 'Acme' };

describe('GT-C.23b /api/account/clients auth', () => {
  it('exports exactly GET, POST, PUT, DELETE (a new method must join this test)', () => {
    const src = fs.readFileSync(path.join(WEB, ROUTE), 'utf8');
    const exported = [...src.matchAll(/export (?:async function|const) (\w+)/g)].map((m) => m[1]).filter((n) => /^[A-Z]+$/.test(n));
    assert.deepEqual(exported.sort(), [...METHODS].sort());
  });

  for (const m of METHODS) {
    it(`${m}: signed out -> 401, store never touched`, async () => {
      const { route, store } = load(SIGNED_OUT);
      const res = await route[m](req(m, { body: m === 'GET' ? undefined : BODY }));
      assert.equal(res.status, 401);
      assert.equal(store.calls.length, 0);
    });
    it(`${m}: unverified e-mail -> 403, store never touched`, async () => {
      const { route, store } = load(UNVERIFIED);
      const res = await route[m](req(m, { body: m === 'GET' ? undefined : BODY }));
      assert.equal(res.status, 403);
      assert.equal(store.calls.length, 0);
    });
  }

  for (const m of ['POST', 'PUT', 'DELETE']) {
    it(`${m}: cross-origin write by a verified session -> 403 cross_origin`, async () => {
      const { route, store } = load(VERIFIED);
      const res = await route[m](req(m, { body: BODY, origin: 'https://evil.example' }));
      assert.equal(res.status, 403);
      assert.equal((await res.json()).error, 'cross_origin');
      assert.equal(store.calls.length, 0);
    });
  }

  it('GET control: verified session lists only its own clients, scoped by session e-mail', async () => {
    const { route, store } = load(VERIFIED);
    const res = await route.GET(req('GET'));
    assert.equal(res.status, 200);
    assert.deepEqual((await res.json()).clients.map((c) => c.id), ['c-mine']);
    assert.equal(store.calls[0].owner, ME);
  });

  it('GET report of another account\'s client -> 404; own client -> 200 HTML', async () => {
    const { route } = load(VERIFIED);
    const other = await route.GET(req('GET', { url: `${ORIGIN}/api/account/clients?period=2026-12&report=c-theirs` }));
    assert.equal(other.status, 404);
    const own = await route.GET(req('GET', { url: `${ORIGIN}/api/account/clients?period=2026-12&report=c-mine` }));
    assert.equal(own.status, 200);
  });

  it('PUT/DELETE of another account\'s client id -> 404; own id -> 200 (control)', async () => {
    for (const m of ['PUT', 'DELETE']) {
      const { route } = load(VERIFIED);
      assert.equal((await route[m](req(m, { body: { id: 'c-theirs', name: 'x' } }))).status, 404, `${m} foreign`);
      assert.equal((await route[m](req(m, { body: { id: 'c-mine', name: 'x' } }))).status, 200, `${m} own`);
    }
  });

  it('POST control: creates under the session e-mail even if the body claims another owner', async () => {
    const { route, store } = load(VERIFIED);
    const res = await route.POST(req('POST', { body: { name: 'Acme', ownerEmail: THEM, owner_email: THEM, email: THEM } }));
    assert.equal(res.status, 201);
    assert.equal(store.calls.length, 1);
    assert.equal(store.calls[0].owner, ME);
  });
});
