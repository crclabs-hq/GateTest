'use strict';
/**
 * Step-up on every destructive admin action (the secrets panel's mechanism,
 * lib/secrets/step-up.js, reached through the one admin gate's `fresh` option).
 *
 * Each route is run for real behind the REAL gate (lib/admin-guard.ts), with
 * only the admin identity and the route's own store stubbed:
 *   no step-up        -> 403 step_up_required, the store untouched
 *   valid step-up     -> the action runs
 *   expired step-up   -> 403 step_up_required (reason expired), store untouched
 *   forged step-up    -> 403 (bad_signature)
 * plus the order of the gate (401 before 403 cross_origin before step-up), and
 * a repo rule: every DELETE under api/admin needs step-up.
 */
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadTsRoute, WEB } = require('./helpers/load-ts-route');

const APP = path.join(WEB, 'app');
const PASSWORD = 'step-up-destructive-test-pw';
const stepUp = require(path.join(APP, 'lib', 'secrets', 'step-up.js'));

let savedPw;
before(() => { savedPw = process.env.GATETEST_ADMIN_PASSWORD; process.env.GATETEST_ADMIN_PASSWORD = PASSWORD; process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgres://fake'; });
after(() => { if (savedPw === undefined) delete process.env.GATETEST_ADMIN_PASSWORD; else process.env.GATETEST_ADMIN_PASSWORD = savedPw; });

function response(body, init = {}) {
  const h = new Map();
  return { status: init.status ?? 200, body, headers: { set: (k, v) => h.set(k, v), append: (k, v) => h.set(k, v), get: (k) => h.get(k) } };
}
const nextServer = { NextResponse: { json: response }, NextRequest: class {} };

/** The real gate, with the admin identity and the origin check decided by `state`. */
function gate(state) {
  return loadTsRoute('app/lib/admin-guard.ts', {
    'next/server': nextServer,
    './admin-auth': { isAdminRequestAsync: async () => state.admin },
    './admin-session': { getAdminLoginFromCookiesAsync: async () => (state.admin ? 'craig' : null), adminStepUpBindingAsync: async () => (state.admin ? (state.session || SESSION) : null) },
    './password-auth-http': { csrfOk: () => state.sameOrigin },
  });
}

function fakeReq(method, url, { fresh, body } = {}) {
  const cookies = fresh ? { [stepUp.FRESH_COOKIE_NAME]: fresh } : {};
  return {
    method, url, headers: new Headers(), json: async () => body,
    cookies: { get: (n) => (cookies[n] ? { name: n, value: cookies[n] } : undefined) },
  };
}
const SESSION = 'admin:session-A';
const token = (offsetMs = 0, binding = SESSION) => stepUp.mintFreshToken(stepUp.freshKey(process.env), binding, Date.now() + offsetMs).token;
const EXPIRED = () => token(-(stepUp.FRESH_TTL_SECONDS + 60) * 1000);

// One entry per destructive route. `store` records every call that reaches a store.
function specs(calls) {
  const rec = (n, v) => async (...a) => { calls.push(n); return typeof v === 'function' ? v(...a) : v; };
  const sqlTag = () => { calls.push('sql'); return Promise.resolve([]); };
  const ops = { openOpsDb: async () => ({}), opsJson: (b, s = 200) => response(b, { status: s }) };
  return [
    { name: 'admin/keys POST (revoke)', file: 'app/api/admin/keys/route.ts', method: 'POST', url: 'https://x.test/api/admin/keys?revoke=key_1', ok: { ok: true, revoked: 'key_1' },
      mocks: { '@/app/lib/db': { getDb: () => sqlTag }, '@/app/lib/api-key': { generateApiKey: () => ({ plaintext: 'gt_live_x', hash: 'h', prefix: 'gt_live' }) } } },
    { name: 'admin/keys POST (mint)', file: 'app/api/admin/keys/route.ts', method: 'POST', url: 'https://x.test/api/admin/keys', body: { name: 'ci' }, ok: { ok: true },
      mocks: { '@/app/lib/db': { getDb: () => sqlTag }, '@/app/lib/api-key': { generateApiKey: () => ({ plaintext: 'gt_live_x', hash: 'h', prefix: 'gt_live' }) } } },
    { name: 'admin/platforms DELETE', file: 'app/api/admin/platforms/route.ts', method: 'DELETE', url: 'https://x.test/api/admin/platforms?org=acme', ok: { ok: true },
      mocks: { '@/app/lib/admin-platforms': { listAdminPlatforms: rec('list', []), addAdminPlatform: rec('add', { ok: true }), deleteAdminPlatform: rec('delete', { ok: true }), parseGitHubOrg: () => 'acme' } } },
    { name: 'admin/ops-devices DELETE', file: 'app/api/admin/ops-devices/route.ts', method: 'DELETE', url: 'https://x.test/api/admin/ops-devices?id=d1', ok: { revoked: true },
      mocks: { '@/app/lib/ops-app/http': ops, '@/app/lib/ops-app/device-store': { listDevices: rec('list', []), revokeDevice: rec('revoke', true), audit: rec('audit') } } },
    { name: 'admin/ops-devices/pairing-code POST', file: 'app/api/admin/ops-devices/pairing-code/route.ts', method: 'POST', url: 'https://x.test/api/admin/ops-devices/pairing-code', ok: { code: '123456', expiresAt: 'soon' },
      mocks: { '@/app/lib/ops-app/http': ops, '@/app/lib/ops-app/device-store': { createPairingCode: rec('mint', { code: '123456', expiresAt: 'soon' }), audit: rec('audit') } } },
    { name: 'admin/github-profiles DELETE', file: 'app/api/admin/github-profiles/route.ts', method: 'DELETE', url: 'https://x.test/api/admin/github-profiles?id=7', ok: { ok: true },
      mocks: { '@/app/lib/admin-github-profiles': { addGitHubProfile: rec('add', { ok: true }), listGitHubProfiles: rec('list', []), removeGitHubProfile: rec('remove', { ok: true }) } } },
    { name: 'admin/notify DELETE', file: 'app/api/admin/notify/route.ts', method: 'DELETE', url: 'https://x.test/api/admin/notify', body: { email: 'a@b.co', topic: 'gluecron' }, ok: { ok: true, removed: true },
      mocks: { '@/app/lib/db': { getDb: () => ({}) }, '@/app/lib/notify-store': { removeSignup: rec('remove', { ok: true, removed: true }), isValidEmail: () => true, VALID_TOPICS: new Set(['gluecron']) } } },
    { name: 'admin/auth/revoke-all POST', file: 'app/api/admin/auth/revoke-all/route.ts', method: 'POST', url: 'https://x.test/api/admin/auth/revoke-all', ok: { ok: true, revoked: 3 },
      mocks: { '@/app/lib/admin-session-store': { revokeAllAdminSessions: rec('revoke-all', 3) }, '@/app/lib/admin-session': { buildAdminSessionClearCookieHeader: () => 'gatetest_admin_session=; Max-Age=0' } } },
  ];
}

function load(spec, state) {
  return loadTsRoute(spec.file, { 'next/server': nextServer, '@/app/lib/admin-guard': gate(state), ...spec.mocks });
}

describe('every destructive admin route needs step-up', () => {
  const probe = specs([]);
  it('the table covers all seven routes (eight actions: keys both mints and revokes)', () => {
    assert.equal(new Set(probe.map((s) => s.file)).size, 7);
    assert.equal(probe.length, 8);
  });

  for (const base of probe) {
    describe(base.name, () => {
      const run = async (reqOpts, state = { admin: true, sameOrigin: true }) => {
        const calls = [];
        const spec = specs(calls).find((s) => s.name === base.name);
        const route = load(spec, state);
        const res = await route[spec.method](fakeReq(spec.method, spec.url, { body: spec.body, ...reqOpts }));
        return { res, calls, spec };
      };

      it('no step-up: 403 step_up_required (reason missing) and the store is untouched', async () => {
        const { res, calls } = await run({});
        assert.equal(res.status, 403);
        assert.equal(res.body.error, 'step_up_required');
        assert.equal(res.body.reason, 'missing');
        assert.deepEqual(calls, []);
      });

      it('valid step-up: the action runs (control for the refusals)', async () => {
        const { res, calls, spec } = await run({ fresh: token() });
        assert.equal(res.status, 200, JSON.stringify(res.body));
        for (const [k, v] of Object.entries(spec.ok)) assert.deepEqual(res.body[k], v, k);
        assert.ok(calls.length > 0, 'a store call was made');
      });

      it('expired step-up: 403 step_up_required (reason expired) and the store is untouched', async () => {
        const { res, calls } = await run({ fresh: EXPIRED() });
        assert.equal(res.status, 403);
        assert.equal(res.body.error, 'step_up_required');
        assert.equal(res.body.reason, 'expired');
        assert.deepEqual(calls, []);
      });

      it('a step-up cookie minted in another session is refused (bad_signature); control: the same session passes', async () => {
        const other = await run({ fresh: token(0, 'admin:session-B') });
        assert.equal(other.res.status, 403);
        assert.equal(other.res.body.reason, 'bad_signature');
        assert.deepEqual(other.calls, []);
        assert.equal((await run({ fresh: token(0, 'admin:session-B') }, { admin: true, sameOrigin: true, session: 'admin:session-B' })).res.status, 200);
      });

      it('a forged step-up token is refused', async () => {
        const [exp] = token().split('.');
        const { res, calls } = await run({ fresh: `${exp}.${'0'.repeat(64)}` });
        assert.equal(res.status, 403);
        assert.equal(res.body.reason, 'bad_signature');
        assert.deepEqual(calls, []);
      });

      it('the gate keeps its order: not admin 401, cross-site 403 cross_origin, both before step-up', async () => {
        assert.equal((await run({ fresh: token() }, { admin: false, sameOrigin: true })).res.status, 401);
        const cross = (await run({ fresh: token() }, { admin: true, sameOrigin: false })).res;
        assert.equal(cross.status, 403);
        assert.equal(cross.body.error, 'cross_origin');
      });
    });
  }
});

describe('repo rule: a DELETE under api/admin needs step-up', () => {
  function walk(d, out = []) {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p, out); else if (e.name === 'route.ts') out.push(p);
    }
    return out;
  }
  // /api/admin/auth DELETE is sign-out itself: it takes no credential to give and removes none.
  const SIGN_OUT = 'api/admin/auth/route.ts';
  const body = (src) => src.slice(src.indexOf('export async function DELETE('));
  const deletes = walk(path.join(APP, 'api', 'admin')).filter((f) => /export async function DELETE\(/.test(fs.readFileSync(f, 'utf8')));

  it('the walk finds the DELETE routes', () => assert.ok(deletes.length >= 6, `found ${deletes.length}`));

  it('every one except sign-out runs the gate or requireAdminAsync with fresh: true', () => {
    const bad = deletes
      .filter((f) => !f.endsWith(SIGN_OUT))
      .filter((f) => !/\{[^}]*mutating: true[^}]*fresh: true[^}]*\}/.test(body(fs.readFileSync(f, 'utf8')).split('\n').slice(0, 4).join('\n')))
      .map((f) => path.relative(APP, f));
    assert.deepEqual(bad, []);
  });

  it('control: sign-out is the only exemption, and a planted DELETE without fresh is caught', () => {
    assert.ok(deletes.some((f) => f.endsWith(SIGN_OUT)));
    const planted = 'export async function DELETE(req) {\n  const refused = await requireAdminRouteAsync(req, { mutating: true });\n  if (refused) return refused;\n}';
    assert.ok(!/\{[^}]*mutating: true[^}]*fresh: true[^}]*\}/.test(planted));
  });
});
