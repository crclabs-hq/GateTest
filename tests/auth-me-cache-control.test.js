'use strict';

/**
 * Auth identity/session route Cache-Control regression tests.
 *
 * Ensures GET /api/auth/me (every branch: unauthenticated ?optional=1,
 * unauthenticated 401, unconfigured ?optional=1, unconfigured 503, and
 * authenticated 200) and POST /api/auth/logout (403 CSRF deny and 200 clear)
 * always emit `Cache-Control: private, no-store` and `Vary: Cookie` so shared
 * caches/CDNs never cache per-session identity or cookie-clearing responses.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { loadTsRoute } = require('./helpers/load-ts-route');

const makeNextMock = () => ({
  NextResponse: {
    json(body, init = {}) {
      const headers = new Headers(init.headers || {});
      return { status: init.status ?? 200, body, headers, json: async () => body };
    },
  },
});

function hasPrivateNoStoreAndVaryCookie(headers) {
  const cc = (headers.get('cache-control') || '').toLowerCase();
  const directives = cc.split(',').map((s) => s.trim()).filter(Boolean);
  const vary = (headers.get('vary') || '').toLowerCase().split(',').map((s) => s.trim()).filter(Boolean);
  return directives.includes('private') && directives.includes('no-store') && vary.includes('cookie');
}

function assertPrivateNoStore(response, label) {
  assert.equal(response.headers.get('cache-control'), 'private, no-store', `${label}: Cache-Control must be private, no-store`);
  assert.equal(response.headers.get('vary'), 'Cookie', `${label}: Vary must include Cookie`);
  assert.equal(hasPrivateNoStoreAndVaryCookie(response.headers), true, `${label}: combined header check must pass`);
}

function loadAuthMe({ oauthStatus, cookieValue = undefined, session = null, adminLogin = null }) {
  return loadTsRoute('app/api/auth/me/route.ts', {
    'next/server': makeNextMock(),
    'next/headers': {
      cookies: async () => ({
        get: (name) => (name === 'gt_customer' && cookieValue !== undefined ? { value: cookieValue } : undefined),
      }),
    },
    '../../../lib/customer-session': {
      CUSTOMER_COOKIE_NAME: 'gt_customer',
      getOAuthConfig: () => oauthStatus,
      verifyCustomerSession: (token) => (token && session ? session : null),
    },
    '../../../lib/admin-session': {
      getAdminLoginFromCookiesAsync: async () => adminLogin,
    },
  });
}

describe('GET /api/auth/me Cache-Control and Vary hardening', () => {
  const configured = { ok: true, config: { sessionSecret: 'test-secret' } };
  const unconfigured = { ok: false, config: null };

  it('unauthenticated ?optional=1 returns 200 { authenticated: false } with Cache-Control: private, no-store and Vary: Cookie', async () => {
    const { GET } = loadAuthMe({ oauthStatus: configured, cookieValue: undefined, session: null });
    const r = await GET(new Request('https://gatetest.io/api/auth/me?optional=1'));
    assert.equal(r.status, 200);
    assert.deepEqual(r.body, { authenticated: false });
    assertPrivateNoStore(r, 'unauthenticated optional=1');
  });

  it('unauthenticated gated request returns 401 with Cache-Control: private, no-store and Vary: Cookie', async () => {
    const { GET } = loadAuthMe({ oauthStatus: configured, cookieValue: undefined, session: null });
    const r = await GET(new Request('https://gatetest.io/api/auth/me'));
    assert.equal(r.status, 401);
    assert.deepEqual(r.body, { error: 'Not authenticated' });
    assertPrivateNoStore(r, 'unauthenticated 401');
  });

  it('unconfigured OAuth returns Cache-Control: private, no-store and Vary: Cookie on both ?optional=1 (200) and gated (503)', async () => {
    const { GET } = loadAuthMe({ oauthStatus: unconfigured });
    const opt = await GET(new Request('https://gatetest.io/api/auth/me?optional=1'));
    assert.equal(opt.status, 200);
    assert.deepEqual(opt.body, { authenticated: false });
    assertPrivateNoStore(opt, 'unconfigured optional=1');

    const err = await GET(new Request('https://gatetest.io/api/auth/me'));
    assert.equal(err.status, 503);
    assert.deepEqual(err.body, { error: 'Not configured' });
    assertPrivateNoStore(err, 'unconfigured 503');
  });

  it('authenticated customer (standard and admin controls) returns 200 identity with Cache-Control: private, no-store and Vary: Cookie', async () => {
    const userRoute = loadAuthMe({
      oauthStatus: configured,
      cookieValue: 'valid-token',
      session: { u: 'alice', e: 'alice@example.com' },
      adminLogin: null,
    });
    const userRes = await userRoute.GET(new Request('https://gatetest.io/api/auth/me'));
    assert.equal(userRes.status, 200);
    assert.deepEqual(userRes.body, { login: 'alice', email: 'alice@example.com', admin: false });
    assertPrivateNoStore(userRes, 'authenticated customer');

    const adminRoute = loadAuthMe({
      oauthStatus: configured,
      cookieValue: 'valid-admin-token',
      session: { u: 'ops', e: 'ops@example.com' },
      adminLogin: 'ops',
    });
    const adminRes = await adminRoute.GET(new Request('https://gatetest.io/api/auth/me?optional=1'));
    assert.equal(adminRes.status, 200);
    assert.deepEqual(adminRes.body, { login: 'ops', email: 'ops@example.com', admin: true });
    assertPrivateNoStore(adminRes, 'authenticated admin optional=1');
  });

  it('control pair: header validator rejects missing, public, or incomplete Cache-Control / Vary headers', () => {
    assert.equal(hasPrivateNoStoreAndVaryCookie(new Headers()), false);
    assert.equal(hasPrivateNoStoreAndVaryCookie(new Headers({ 'Cache-Control': 'no-store' })), false);
    assert.equal(hasPrivateNoStoreAndVaryCookie(new Headers({ 'Cache-Control': 'public, max-age=60', Vary: 'Cookie' })), false);
    assert.equal(hasPrivateNoStoreAndVaryCookie(new Headers({ 'Cache-Control': 'private, no-store' })), false);
    assert.equal(hasPrivateNoStoreAndVaryCookie(new Headers({ 'Cache-Control': 'private, no-store', Vary: 'Cookie' })), true);
  });
});

describe('POST /api/auth/logout Cache-Control and Vary hardening', () => {
  function loadLogout(csrfAllowed) {
    return loadTsRoute('app/api/auth/logout/route.ts', {
      'next/server': makeNextMock(),
      '@/app/lib/password-auth-http': { csrfOk: () => csrfAllowed },
      '../../../lib/customer-session': {
        buildCustomerSessionClearCookieHeader: () => 'gt_customer=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax',
      },
    });
  }

  it('same-origin logout returns 200 with Cache-Control: private, no-store, Vary: Cookie, and clearing Set-Cookie', async () => {
    const r = await loadLogout(true).POST({});
    assert.equal(r.status, 200);
    assert.deepEqual(r.body, { ok: true });
    assertPrivateNoStore(r, 'logout 200');
    assert.match(r.headers.get('set-cookie'), /gt_customer=; Max-Age=0/);
  });

  it('cross-origin logout denial returns 403 with Cache-Control: private, no-store, Vary: Cookie, and no Set-Cookie', async () => {
    const r = await loadLogout(false).POST({});
    assert.equal(r.status, 403);
    assert.deepEqual(r.body, { error: 'cross_origin' });
    assertPrivateNoStore(r, 'logout 403');
    assert.equal(r.headers.get('set-cookie'), null);
  });
});
