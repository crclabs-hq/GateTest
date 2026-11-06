'use strict';
/**
 * POST /api/admin/step-up, run for real: it mints a cookie only for a typed
 * factor (never for a recent sign-in), only for a request that has an admin
 * session to bind to, and the cookie it mints verifies for that session alone.
 */
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { loadTsRoute, WEB } = require('./helpers/load-ts-route');
const { createMemoryAdapter } = require('./helpers/secrets-memory-adapter');

const LIB = path.join(WEB, 'app', 'lib');
const stepUp = require(path.join(LIB, 'secrets', 'step-up.js'));
const { confirmStepUp } = require(path.join(LIB, 'secrets', 'step-up-flow.js'));
const PASSWORD = 'route-test-password';

let saved;
before(() => { saved = process.env.GATETEST_ADMIN_PASSWORD; process.env.GATETEST_ADMIN_PASSWORD = PASSWORD; });
after(() => { if (saved === undefined) delete process.env.GATETEST_ADMIN_PASSWORD; else process.env.GATETEST_ADMIN_PASSWORD = saved; });

const res = (body, init = {}) => ({ status: init.status ?? 200, body, headers: init.headers || {} });

function route({ binding }) {
  const adapter = createMemoryAdapter();
  const store = { confirmStepUp: (a) => confirmStepUp({ ...a, adapter }) };
  return loadTsRoute('app/api/admin/step-up/route.ts', {
    'next/server': { NextResponse: { json: res }, NextRequest: class {} },
    '@/app/lib/admin-auth': { verifyAdminPassword: (pw) => pw === PASSWORD },
    '@/app/lib/admin-session': { adminStepUpBindingAsync: async () => binding },
    '@/app/lib/secrets/http': {
      requireAdminAsync: async () => null, actorOfAsync: async () => ({ actor: 'admin', ip: '1.2.3.4' }), auditQuietly: async () => {},
      errorResponse: (e) => res({ error: String(e) }, { status: 500 }), noStoreJson: (b, s = 200, h = {}) => res(b, { status: s, headers: h }),
      openStore: () => store, storeUnavailable: () => res({ error: 'store_unavailable' }, { status: 503 }),
    },
  });
}
const post = (body) => ({ json: async () => body, cookies: { get: () => undefined }, headers: new Headers() });
const cookieOf = (r) => /gt_admin_fresh=([^;]+)/.exec(r.headers['Set-Cookie'] || '')?.[1];

describe('POST /api/admin/step-up', () => {
  it('the password mints a cookie that verifies for THIS session only', async () => {
    const r = await route({ binding: 'admin:session-A' }).POST(post({ password: PASSWORD }));
    assert.equal(r.status, 200);
    assert.equal(r.body.via, 'password');
    const key = stepUp.freshKey(process.env);
    assert.equal(stepUp.verifyFreshToken(cookieOf(r), key, 'admin:session-A').ok, true);
    assert.equal(stepUp.verifyFreshToken(cookieOf(r), key, 'admin:session-B').reason, 'bad_signature');
  });

  it('nothing typed is refused even in a brand-new session (no recent-sign-in proof), and mints no cookie', async () => {
    const r = await route({ binding: 'admin:session-A' }).POST(post({}));
    assert.equal(r.status, 403);
    assert.equal(r.body.error, 'step_up_required');
    assert.equal(r.headers['Set-Cookie'], undefined);
  });

  it('a wrong password is 401 and mints nothing', async () => {
    const r = await route({ binding: 'admin:session-A' }).POST(post({ password: 'nope' }));
    assert.equal(r.status, 401);
    assert.equal(r.headers['Set-Cookie'], undefined);
  });

  it('a request with no admin session (a machine token) cannot step up even with the right password', async () => {
    const r = await route({ binding: null }).POST(post({ password: PASSWORD }));
    assert.equal(r.status, 403);
    assert.equal(r.body.reason, 'no_session');
    assert.equal(r.headers['Set-Cookie'], undefined);
  });
});
