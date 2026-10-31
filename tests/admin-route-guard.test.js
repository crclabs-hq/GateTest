'use strict';
/**
 * The one admin gate — website/app/lib/admin-guard.ts requireAdminRouteAsync().
 *
 * Two halves:
 *
 *  1. Behaviour. admin-guard.ts, admin-auth.ts and admin-session.ts are
 *     transpiled with the vendored `typescript` (the harness
 *     tests/gluecron-client-resolve-sha.test.js uses) and run for real;
 *     only `next/server` (NextResponse.json) and the csrfOk import are
 *     stood in for — csrfOk's stand-in calls the SAME checkSameOrigin +
 *     siteUrl() the real one does (pinned by source below).
 *
 *  2. Inventory. Every route file under website/app/api/admin/** and every
 *     admin-only route elsewhere calls requireAdminRouteAsync as its first
 *     statement (same-origin on writes); the few that do not are an explicit
 *     allowlist with reasons. No file under website/app reads a cookie named
 *     `gatetest_admin` (three routes once passed ANY value of it — the real
 *     cookie is gt_admin) or a plaintext-password header, and no API route
 *     re-derives the admin HMAC for itself.
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const crypto = require('node:crypto');
const { fakeAdminSessionDb } = require('./helpers/admin-session-db');

const ROOT = path.join(__dirname, '..');
const WEB = path.join(ROOT, 'website');
const LIB = path.join(WEB, 'app', 'lib');
const TS_COMPILER_PATH = path.join(WEB, 'node_modules', 'typescript', 'lib', 'typescript.js');
const read = (p) => fs.readFileSync(p, 'utf8');
const rel = (p) => path.relative(ROOT, p).split(path.sep).join('/');

// ─── harness ────────────────────────────────────────────────────────────────

function loadTs(file, mocks) {
  const ts = require(TS_COMPILER_PATH);
  const { outputText } = ts.transpileModule(read(file), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
    fileName: file,
  });
  const m = new Module(file, module);
  m.filename = file;
  m.paths = Module._nodeModulePaths(path.dirname(file));
  const realRequire = m.require.bind(m);
  m.require = (id) => (Object.prototype.hasOwnProperty.call(mocks, id) ? mocks[id] : realRequire(id));
  m._compile(outputText, file);
  return m.exports;
}

const fakeNextServer = {
  NextResponse: {
    json(body, init = {}) {
      return { body, status: init.status ?? 200, headers: { ...(init.headers || {}) } };
    },
  },
};

function fakeReq({ method = 'GET', cookies = {}, headers = {} } = {}) {
  return {
    method,
    headers: new Headers(headers),
    cookies: {
      get(name) {
        return Object.prototype.hasOwnProperty.call(cookies, name) ? { name, value: cookies[name] } : undefined;
      },
    },
  };
}

const ENV_KEYS = [
  'GATETEST_ADMIN_PASSWORD', 'GITHUB_CLIENT_ID', 'GITHUB_CLIENT_SECRET', 'NEXT_PUBLIC_BASE_URL',
  'GITHUB_OAUTH_REDIRECT_URI', 'SESSION_SECRET', 'GATETEST_ADMIN_USERNAMES', 'GATETEST_ADMIN_EMAILS', 'DATABASE_URL',
];
const PASSWORD = 'route-guard-test-' + crypto.randomBytes(6).toString('hex');
const SESSION_SECRET = crypto.randomBytes(24).toString('hex');
const passwordToken = (pw) => crypto.createHmac('sha256', pw).update('gatetest-admin-v1').digest('hex');

let guard, session, saved, db;

/** A real session: a row in the (fake) admin_sessions table plus the cookie that names it. */
const mint = async (login, kind) => (await session.issueAdminSession(login, kind)).token;

before(() => {
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  process.env.GATETEST_ADMIN_PASSWORD = PASSWORD;
  process.env.GITHUB_CLIENT_ID = 'test-client';
  process.env.GITHUB_CLIENT_SECRET = 'test-secret';
  process.env.NEXT_PUBLIC_BASE_URL = 'https://gatetest.example';
  process.env.SESSION_SECRET = SESSION_SECRET;
  process.env.GATETEST_ADMIN_USERNAMES = 'owner-login';
  delete process.env.GATETEST_ADMIN_EMAILS;

  const policy = require(path.join(LIB, 'password-auth-policy.js'));
  const { siteUrl } = require(path.join(LIB, 'site-url.js'));
  // Same call as csrfOk() in app/lib/password-auth-http.ts (pinned below).
  const csrfOk = (req) => {
    const h = req.headers;
    return policy.checkSameOrigin({
      origin: h.get('origin'),
      secFetchSite: h.get('sec-fetch-site'),
      host: h.get('host'),
      forwardedHost: h.get('x-forwarded-host'),
      forwardedProto: h.get('x-forwarded-proto'),
    }, siteUrl()).ok;
  };
  // admin-session.ts also reads the email allowlist and the customer session
  // (admin access by provider-verified email — tests/admin-verified-email.test.js)
  // and the admin_sessions store (in-memory stand-in: tests/helpers/admin-session-db.js).
  process.env.DATABASE_URL = 'postgres://fake';
  db = fakeAdminSessionDb();
  const store = loadTs(path.join(LIB, 'admin-session-store.ts'), { './db': db.module });
  const allowlist = loadTs(path.join(LIB, 'admin-allowlist.ts'), {});
  const customerSession = loadTs(path.join(LIB, 'customer-session.ts'), {});
  session = loadTs(path.join(LIB, 'admin-session.ts'), {
    './admin-allowlist': allowlist, './customer-session': customerSession, './admin-session-store': store,
  });
  const auth = loadTs(path.join(LIB, 'admin-auth.ts'), { 'next/server': fakeNextServer, './admin-session': session });
  guard = loadTs(path.join(LIB, 'admin-guard.ts'), {
    'next/server': fakeNextServer,
    './admin-auth': auth,
    './admin-session': session,
    './password-auth-http': { csrfOk },
  });
});

after(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

// ─── 1. behaviour ───────────────────────────────────────────────────────────

describe('requireAdminRouteAsync — who gets in', () => {
  it('no credentials → 401 unauthorized, no-store', async () => {
    const r = (await guard.requireAdminRouteAsync(fakeReq()));
    assert.equal(r.status, 401);
    assert.deepEqual(r.body, { error: 'unauthorized' });
    assert.equal(r.headers['cache-control'], 'no-store');
  });

  it('a cookie merely NAMED gatetest_admin, any value → 401 (the presence-only hole)', async () => {
    for (const value of ['1', 'anything', passwordToken(PASSWORD)]) {
      const r = (await guard.requireAdminRouteAsync(fakeReq({ cookies: { gatetest_admin: value } })));
      assert.equal(r && r.status, 401, `gatetest_admin=${value.slice(0, 8)}… must not pass`);
    }
  });

  it('gt_admin with a wrong value → 401', async () => {
    assert.equal((await guard.requireAdminRouteAsync(fakeReq({ cookies: { gt_admin: passwordToken('not-the-password') } }))).status, 401);
  });

  it('gt_admin with the HMAC of the admin password is no longer a credential → 401 (GT-3.4)', async () => {
    assert.equal((await guard.requireAdminRouteAsync(fakeReq({ cookies: { gt_admin: passwordToken(PASSWORD) } }))).status, 401);
  });

  it('the password sign-in session (a live admin_sessions row) → passes (GET)', async () => {
    const cookies = { gatetest_admin_session: await mint('admin', 'password') };
    assert.equal((await guard.requireAdminRouteAsync(fakeReq({ cookies }))), null);
  });

  it('X-Admin-Token with the same HMAC (server-to-server) → passes (GET)', async () => {
    assert.equal((await guard.requireAdminRouteAsync(fakeReq({ headers: { 'x-admin-token': passwordToken(PASSWORD) } }))), null);
  });

  it('the GitHub OAuth admin session on the allowlist → passes; off the allowlist → 401', async () => {
    const ok = await mint('owner-login', 'github');
    assert.equal((await guard.requireAdminRouteAsync(fakeReq({ cookies: { gatetest_admin_session: ok } }))), null);
    const stranger = await mint('someone-else', 'github');
    assert.equal((await guard.requireAdminRouteAsync(fakeReq({ cookies: { gatetest_admin_session: stranger } }))).status, 401);
    const forged = session.signSession('owner-login', 'wrong-secret', 'any-jti');
    assert.equal((await guard.requireAdminRouteAsync(fakeReq({ cookies: { gatetest_admin_session: forged } }))).status, 401);
  });

  it('with GATETEST_ADMIN_PASSWORD unset, the password session opens nothing', async () => {
    const cookie = await mint('admin', 'password');
    delete process.env.GATETEST_ADMIN_PASSWORD;
    try {
      assert.equal((await guard.requireAdminRouteAsync(fakeReq({ cookies: { gatetest_admin_session: cookie } }))).status, 401);
    } finally {
      process.env.GATETEST_ADMIN_PASSWORD = PASSWORD;
    }
  });
});

describe('requireAdminRouteAsync — writes must be same-origin', () => {
  const admin = async () => ({ gatetest_admin_session: await mint('admin', 'password') });

  it('POST from this site (sec-fetch-site: same-origin) → passes', async () => {
    const req = fakeReq({ method: 'POST', cookies: await admin(), headers: { 'sec-fetch-site': 'same-origin' } });
    assert.equal((await guard.requireAdminRouteAsync(req, { mutating: true })), null);
  });

  it('POST with a matching Origin and no sec-fetch-site → passes', async () => {
    const req = fakeReq({ method: 'POST', cookies: await admin(), headers: { origin: 'https://gatetest.example', host: 'gatetest.example' } });
    assert.equal((await guard.requireAdminRouteAsync(req, { mutating: true })), null);
  });

  it('POST from another site → 403 cross_origin, no-store', async () => {
    const req = fakeReq({ method: 'POST', cookies: await admin(), headers: { 'sec-fetch-site': 'cross-site' } });
    const r = (await guard.requireAdminRouteAsync(req, { mutating: true }));
    assert.equal(r.status, 403);
    assert.deepEqual(r.body, { error: 'cross_origin' });
    assert.equal(r.headers['cache-control'], 'no-store');
  });

  it('POST with no origin evidence at all → 403', async () => {
    const req = fakeReq({ method: 'POST', cookies: await admin() });
    assert.equal((await guard.requireAdminRouteAsync(req, { mutating: true })).status, 403);
  });

  it('the method decides when `mutating` is left out: DELETE cross-site → 403, GET cross-site → passes', async () => {
    const del = fakeReq({ method: 'DELETE', cookies: await admin(), headers: { 'sec-fetch-site': 'cross-site' } });
    assert.equal((await guard.requireAdminRouteAsync(del)).status, 403);
    const get = fakeReq({ method: 'GET', cookies: await admin(), headers: { 'sec-fetch-site': 'cross-site' } });
    assert.equal((await guard.requireAdminRouteAsync(get)), null);
  });

  it('a GET that spends money opts in: { mutating: true } refuses a cross-site GET', async () => {
    const get = fakeReq({ method: 'GET', cookies: await admin(), headers: { 'sec-fetch-site': 'cross-site' } });
    assert.equal((await guard.requireAdminRouteAsync(get, { mutating: true })).status, 403);
  });

  it('an explicit { mutating: false } is honoured (the secrets gate passes its own flag through)', async () => {
    const post = fakeReq({ method: 'POST', cookies: await admin(), headers: { 'sec-fetch-site': 'cross-site' } });
    assert.equal((await guard.requireAdminRouteAsync(post, { mutating: false })), null);
  });

  it('401 wins over 403: a cross-site write with no credentials is unauthorized', async () => {
    const req = fakeReq({ method: 'POST', headers: { 'sec-fetch-site': 'cross-site' } });
    assert.equal((await guard.requireAdminRouteAsync(req, { mutating: true })).status, 401);
  });
});

describe('adminLoginOfAsync', () => {
  it('names the OAuth login, else "admin"', async () => {
    const ok = await mint('owner-login', 'github');
    assert.equal((await guard.adminLoginOfAsync(fakeReq({ cookies: { gatetest_admin_session: ok } }))), 'owner-login');
    const pw = await mint('admin', 'password');
    assert.equal((await guard.adminLoginOfAsync(fakeReq({ cookies: { gatetest_admin_session: pw } }))), 'admin');
  });
});

describe('the csrfOk stand-in mirrors the real one', () => {
  it('password-auth-http.ts csrfOk is checkSameOrigin(headers, siteUrl())', async () => {
    const src = read(path.join(LIB, 'password-auth-http.ts'));
    assert.match(src, /export function csrfOk\(req: NextRequest\): boolean \{\s*const h = req\.headers;\s*return checkSameOrigin\(\s*\{\s*origin: h\.get\("origin"\),\s*secFetchSite: h\.get\("sec-fetch-site"\),\s*host: h\.get\("host"\),\s*forwardedHost: h\.get\("x-forwarded-host"\),\s*forwardedProto: h\.get\("x-forwarded-proto"\),\s*\},\s*siteUrl\(\)\s*\)\.ok;/);
  });
});

// ─── 2. inventory ───────────────────────────────────────────────────────────

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name === 'node_modules' || e.name === '.next') continue;
      walk(p, out);
    } else out.push(p);
  }
  return out;
}

function stripComments(src) {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
    .replace(/^[ \t]*\/\/[^\n]*/gm, '')
    .replace(/([;{}(,)])[ \t]*\/\/[^\n]*/g, '$1');
}

const ADMIN_API = path.join(WEB, 'app', 'api', 'admin');
const ADMIN_ROUTES = walk(ADMIN_API).filter((f) => /route\.(ts|tsx|js)$/.test(f));

/** Admin-only routes that live outside app/api/admin. */
const EXTRA_ADMIN_ROUTES = [
  'website/app/api/watches/route.ts',
  'website/app/api/db/init/route.ts',
  'website/app/api/dissent/route.ts',
  'website/app/api/dashboard/intelligence/route.ts',
  'website/app/api/scan/history/route.ts',
  'website/app/api/heal/ssh/route.ts',
];

/**
 * Route files under app/api/admin that do NOT call requireAdminRouteAsync
 * directly — each with the reason. A new file must either use the gate or
 * be added here with a reason a reviewer can check.
 */
const ALLOWLIST = new Map([
  ['website/app/api/admin/auth/route.ts', 'the login route itself: POST verifies the password (with lockout) and sets gt_admin; DELETE clears it'],
  ['website/app/api/admin/learning/cron/route.ts', 'a cron trigger, gated by the CRON_SECRET bearer — the caller is a machine with no admin session'],
  ['website/app/api/admin/step-up/route.ts', 'secrets panel: requireAdminAsync() from lib/secrets/http.ts, which delegates to requireAdminRouteAsync (asserted below)'],
  ['website/app/api/admin/secrets/route.ts', 'secrets panel: lib/secrets/http.ts requireAdminAsync() → requireAdminRouteAsync'],
  ['website/app/api/admin/secrets/audit/route.ts', 'secrets panel: lib/secrets/http.ts requireAdminAsync() → requireAdminRouteAsync'],
  ['website/app/api/admin/secrets/apply/route.ts', 'secrets panel: lib/secrets/http.ts requireAdminAsync() → requireAdminRouteAsync (+ step-up)'],
  ['website/app/api/admin/secrets/[name]/route.ts', 'secrets panel: lib/secrets/http.ts requireAdminAsync() → requireAdminRouteAsync (+ step-up)'],
  ['website/app/api/admin/secrets/[name]/reveal/route.ts', 'secrets panel: lib/secrets/http.ts requireAdminAsync() → requireAdminRouteAsync (+ step-up)'],
  ['website/app/api/admin/secrets/[name]/history/route.ts', 'secrets panel: lib/secrets/http.ts requireAdminAsync() → requireAdminRouteAsync (+ step-up on restore)'],
  ['website/app/api/admin/secrets/[name]/verify/route.ts', 'secrets panel: lib/secrets/http.ts requireAdminAsync() → requireAdminRouteAsync'],
  ['website/app/api/admin/secrets/pull/route.ts', 'secrets panel: lib/secrets/http.ts requireAdminAsync() → requireAdminRouteAsync (+ step-up); asks the box to pull from Tallrig (GT-F.96)'],

  ['website/app/api/admin/app/pair/route.ts', 'Ops iPhone app pairing endpoint: the phone has no token yet, so it is authenticated by the single-use, rate-limited pairing code inside appApi.pair, not by requireDeviceAuth; tests/ops-app-wiring.test.js pins the exception'],
  ['website/app/api/admin/app/overview/route.ts', 'Ops iPhone app endpoint: called by the phone with a device bearer token (+ signature for actions), authenticated in this file by requireDeviceAuth (requireCronSecret for the cron tick) from lib/ops-app/app-api.js; tests/ops-app-wiring.test.js pins that each route.ts calls the guard'],
  ['website/app/api/admin/app/merges/route.ts', 'Ops iPhone app endpoint: called by the phone with a device bearer token (+ signature for actions), authenticated in this file by requireDeviceAuth (requireCronSecret for the cron tick) from lib/ops-app/app-api.js; tests/ops-app-wiring.test.js pins that each route.ts calls the guard'],
  ['website/app/api/admin/app/merges/[number]/merge/route.ts', 'Ops iPhone app endpoint: called by the phone with a device bearer token (+ signature for actions), authenticated in this file by requireDeviceAuth (requireCronSecret for the cron tick) from lib/ops-app/app-api.js; tests/ops-app-wiring.test.js pins that each route.ts calls the guard'],
  ['website/app/api/admin/app/owner/route.ts', 'Ops iPhone app endpoint: called by the phone with a device bearer token (+ signature for actions), authenticated in this file by requireDeviceAuth (requireCronSecret for the cron tick) from lib/ops-app/app-api.js; tests/ops-app-wiring.test.js pins that each route.ts calls the guard'],
  ['website/app/api/admin/app/owner/[id]/done/route.ts', 'Ops iPhone app endpoint: called by the phone with a device bearer token (+ signature for actions), authenticated in this file by requireDeviceAuth (requireCronSecret for the cron tick) from lib/ops-app/app-api.js; tests/ops-app-wiring.test.js pins that each route.ts calls the guard'],
  ['website/app/api/admin/app/support/route.ts', 'Ops iPhone app endpoint: called by the phone with a device bearer token (+ signature for actions), authenticated in this file by requireDeviceAuth (requireCronSecret for the cron tick) from lib/ops-app/app-api.js; tests/ops-app-wiring.test.js pins that each route.ts calls the guard'],
  ['website/app/api/admin/app/spend/route.ts', 'Ops iPhone app endpoint: called by the phone with a device bearer token (+ signature for actions), authenticated in this file by requireDeviceAuth (requireCronSecret for the cron tick) from lib/ops-app/app-api.js; tests/ops-app-wiring.test.js pins that each route.ts calls the guard'],
  ['website/app/api/admin/app/devices/apns/route.ts', 'Ops iPhone app endpoint: called by the phone with a device bearer token (+ signature for actions), authenticated in this file by requireDeviceAuth (requireCronSecret for the cron tick) from lib/ops-app/app-api.js; tests/ops-app-wiring.test.js pins that each route.ts calls the guard'],
  ['website/app/api/admin/app/alerts/tick/route.ts', 'a cron trigger, gated by the CRON_SECRET bearer (constant-time compare, no secret means refused) — the caller is a machine with no admin session'],
]);

function handlers(src) {
  const out = [];
  const re = /export async function (GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS)\(([^)]*)\)[^{]*\{\n/g;
  let m;
  while ((m = re.exec(src))) {
    const start = m.index + m[0].length;
    const body = src.slice(start).split(/\nexport /)[0];
    out.push({ method: m[1], params: m[2], body });
  }
  return out;
}

describe('every admin API route goes through requireAdminRouteAsync', () => {
  it('finds the admin route tree (anti-vacuity)', async () => {
    assert.ok(ADMIN_ROUTES.length >= 30, `only ${ADMIN_ROUTES.length} admin route files found`);
  });

  it('the allowlist names only files that exist, and each has a reason', async () => {
    for (const [file, reason] of ALLOWLIST) {
      assert.ok(fs.existsSync(path.join(ROOT, file)), `allowlisted file is gone: ${file} — drop it from the allowlist`);
      assert.ok(reason.length > 20, `${file}: give a reason`);
    }
  });

  it('the secrets gate delegates to requireAdminRouteAsync', async () => {
    const http = read(path.join(LIB, 'secrets', 'http.ts'));
    assert.match(http, /import \{ requireAdminRouteAsync \} from "@\/app\/lib\/admin-guard"/);
    assert.match(http, /const refused = await requireAdminRouteAsync\(req, \{ mutating: Boolean\(opts\.mutating\) \}\);\s*if \(refused\) return refused;/);
    for (const [file, reason] of ALLOWLIST) {
      if (!reason.startsWith('secrets panel')) continue;
      assert.match(read(path.join(ROOT, file)), /from "@\/app\/lib\/secrets\/http"/, `${file} must use the secrets gate`);
    }
  });

  const guarded = [
    ...ADMIN_ROUTES.map(rel).filter((f) => !ALLOWLIST.has(f)),
    ...EXTRA_ADMIN_ROUTES,
  ];
  for (const file of guarded) {
    it(`${file}: every handler starts with requireAdminRouteAsync (same-origin on writes)`, async () => {
      const src = stripComments(read(path.join(ROOT, file)));
      assert.match(src, /import \{[^}]*\brequireAdminRouteAsync\b[^}]*\} from "@\/app\/lib\/admin-guard"/, 'imports the gate');
      const hs = handlers(src);
      assert.ok(hs.length > 0, 'at least one exported handler');
      for (const h of hs) {
        assert.match(h.params, /^req: NextRequest$/, `${h.method}: takes (req: NextRequest)`);
        const first = h.body.replace(/^\s*try \{\s*/, '').trim().split('\n')[0].trim();
        assert.match(first, /^const refused = await requireAdminRouteAsync\(req(, \{ mutating: true \})?\);$/, `${h.method}: the gate is the first statement, got: ${first}`);
        if (!['GET', 'HEAD', 'OPTIONS'].includes(h.method)) {
          assert.match(first, /\{ mutating: true \}/, `${h.method}: writes run the same-origin check`);
        }
        const second = h.body.replace(/^\s*try \{\s*/, '').trim().split('\n')[1].trim();
        assert.equal(second, 'if (refused) return refused;', `${h.method}: the refusal is returned`);
      }
    });
  }

  it('no API route keeps its own copy of the admin check', async () => {
    const offenders = walk(path.join(WEB, 'app', 'api'))
      .filter((f) => /\.(ts|tsx|js)$/.test(f))
      .filter((f) => /gatetest-admin-v1|function (isAuthenticatedAdmin|checkPwCookie|checkPasswordCookie)\b/.test(read(f)))
      .map(rel);
    assert.deepEqual(offenders, [], 'the admin HMAC is derived only in lib/admin-auth.ts and lib/admin-session.ts');
  });
});

describe('no legacy admin credentials anywhere under website/app', () => {
  const files = walk(path.join(WEB, 'app')).filter((f) => /\.(ts|tsx|js|jsx|mjs|cjs)$/.test(f));

  it('scans the app tree (anti-vacuity)', async () => {
    assert.ok(files.length > 200, `only ${files.length} files`);
  });

  it('nothing reads a cookie named gatetest_admin', async () => {
    const offenders = files.filter((f) => /cookies\.get\(\s*["'`]gatetest_admin["'`]\s*\)/.test(read(f))).map(rel);
    assert.deepEqual(offenders, []);
    assert.ok(/cookies\.get\(\s*["'`]gatetest_admin["'`]\s*\)/.test('req.cookies.get("gatetest_admin")'), 'positive control');
  });

  it('nothing sends or reads a plaintext-password header', async () => {
    const offenders = files.filter((f) => /x-admin-password/i.test(read(f))).map(rel);
    assert.deepEqual(offenders, []);
  });
});
