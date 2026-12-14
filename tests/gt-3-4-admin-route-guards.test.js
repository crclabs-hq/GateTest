'use strict';
/**
 * GT-3.4 — a control pair for EVERY mutating admin route.
 *
 * The list of routes is generated from the tree (every exported POST / PUT /
 * PATCH / DELETE handler under website/app/api/admin), never typed (Doctrine 7).
 * For each handler the test reads the guard it really calls and its options,
 * then drives the real admin gate (lib/admin-guard.ts, with the real admin
 * session store on an in-memory table) with exactly those options:
 *   - cross-origin write with a live admin session  -> 403 cross_origin
 *   - no credential / forged session / forged cookie / wrong X-Admin-Token -> 401
 *   - revoked session                                -> 401
 *   - destructive handlers: a same-origin admin without the step-up cookie
 *     -> 403 step_up_required; a step-up cookie minted in ANOTHER session -> refused
 *   - the control: a same-origin live admin (plus a matching step-up cookie
 *     where required) passes.
 * Handlers that do not use the admin gate (device-token app routes, cron,
 * login, pairing, logout) are classified from their source, and an
 * unclassified handler fails the test. No new auth scheme is introduced.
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
const ADMIN_API = path.join(WEB, 'app', 'api', 'admin');
const read = (p) => fs.readFileSync(p, 'utf8');
const rel = (p) => path.relative(ROOT, p).split(path.sep).join('/');
const MUTATING = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

function loadTs(file, mocks) {
  const ts = require(path.join(WEB, 'node_modules', 'typescript', 'lib', 'typescript.js'));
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
  NextResponse: { json: (body, init = {}) => ({ body, status: init.status ?? 200, headers: { ...(init.headers || {}) } }) },
};

function fakeReq({ method = 'POST', cookies = {}, headers = {} } = {}) {
  return {
    method,
    headers: new Headers(headers),
    cookies: { get: (name) => (Object.prototype.hasOwnProperty.call(cookies, name) ? { name, value: cookies[name] } : undefined) },
  };
}

// ─── generated inventory ────────────────────────────────────────────────────

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (/^route\.(ts|tsx|js)$/.test(e.name)) out.push(p);
  }
  return out.sort();
}

function stripComments(src) {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
    .replace(/^[ \t]*\/\/[^\n]*/gm, '')
    .replace(/([;{}(,)])[ \t]*\/\/[^\n]*/g, '$1');
}

function mutatingHandlers() {
  const out = [];
  for (const file of walk(ADMIN_API)) {
    const src = stripComments(read(file));
    const re = /export (?:async )?function (POST|PUT|PATCH|DELETE)\s*\(/g;
    let m;
    while ((m = re.exec(src))) {
      const body = src.slice(m.index + m[0].length).split(/\nexport /)[0];
      out.push({ file: rel(file), method: m[1], body });
    }
    const c = /export const (POST|PUT|PATCH|DELETE)\b/g;
    while ((m = c.exec(src))) out.push({ file: rel(file), method: m[1], body: src.slice(m.index) });
  }
  return out;
}

const ADMIN_GATE_RE = /\b(requireAdminRouteAsync|requireAdminAsync)\(\s*req\s*(?:,\s*\{([^}]*)\})?\s*\)/;

/** Classify a handler by the guard it really calls. */
function classify(h) {
  const g = ADMIN_GATE_RE.exec(h.body);
  if (g) {
    const opts = g[2] || '';
    const before = h.body.slice(0, g.index).replace(/(?:const|let)\s+\w+\s*=\s*(?:await\s+)?$/, '').replace(/(?:return\s+)?(?:await\s+)?$/, '');
    return {
      kind: 'admin-gate',
      mutating: /\bmutating:\s*true\b/.test(opts),
      fresh: /\bfresh:\s*true\b/.test(opts),
      // nothing that reads the body, awaits, or spends may run before the gate
      gateFirst: !/\bawait\b|\.json\(|\.text\(|\.formData\(/.test(before),
    };
  }
  if (/requireDeviceAuth\(/.test(h.body)) return { kind: 'device' };
  if (/requireCronSecret\(/.test(h.body)) return { kind: 'cron' };
  if (h.file.endsWith('app/pair/route.ts')) return { kind: 'pair' };
  if (h.file.endsWith('auth/route.ts') && h.method === 'POST') return { kind: 'login' };
  if (h.file.endsWith('auth/route.ts') && h.method === 'DELETE') return { kind: 'logout' };
  return { kind: 'unclassified' };
}

/** Destructive or credential-minting: must demand the step-up proof. */
function mustBeFresh(h) {
  const f = h.file;
  if (h.method === 'DELETE') return !f.endsWith('auth/route.ts'); // logout ends a session; it is not a removal
  if (/\/secrets\//.test(f)) return !f.endsWith('verify/route.ts'); // verify is a read-only probe
  return /\/(keys|mcp-keys|estate-keys)\/route\.ts$/.test(f) || /pairing-code\/route\.ts$/.test(f) || /auth\/revoke-all\/route\.ts$/.test(f);
}

// Exempt from step-up on purpose: it is the route that mints the proof.
const STEP_UP_MINTER = 'website/app/api/admin/step-up/route.ts';

const HANDLERS = mutatingHandlers().map((h) => ({ ...h, c: classify(h) }));
const label = (h) => `${h.method} ${h.file.replace('website/app/api/admin/', '').replace(/\/route\.\w+$/, '')}`;

// ─── harness (the real gate on an in-memory admin_sessions table) ───────────

const ENV_KEYS = ['GATETEST_ADMIN_PASSWORD', 'NEXT_PUBLIC_BASE_URL', 'SESSION_SECRET', 'GATETEST_ADMIN_USERNAMES', 'GATETEST_ADMIN_EMAILS', 'DATABASE_URL', 'GITHUB_CLIENT_ID', 'GITHUB_CLIENT_SECRET'];
const PASSWORD = 'gt34-' + crypto.randomBytes(6).toString('hex');
const hmac = (pw) => crypto.createHmac('sha256', pw).update('gatetest-admin-v1').digest('hex');
let guard, session, stepUp, saved;

before(() => {
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  process.env.GATETEST_ADMIN_PASSWORD = PASSWORD;
  process.env.GITHUB_CLIENT_ID = 'test-client';
  process.env.GITHUB_CLIENT_SECRET = 'test-secret';
  process.env.NEXT_PUBLIC_BASE_URL = 'https://gatetest.example';
  process.env.SESSION_SECRET = crypto.randomBytes(24).toString('hex');
  process.env.GATETEST_ADMIN_USERNAMES = 'owner-login';
  delete process.env.GATETEST_ADMIN_EMAILS;
  process.env.DATABASE_URL = 'postgres://fake';
  const policy = require(path.join(LIB, 'password-auth-policy.js'));
  const { siteUrl } = require(path.join(LIB, 'site-url.js'));
  const csrfOk = (req) => {
    const h = req.headers;
    return policy.checkSameOrigin({
      origin: h.get('origin'), secFetchSite: h.get('sec-fetch-site'), host: h.get('host'),
      forwardedHost: h.get('x-forwarded-host'), forwardedProto: h.get('x-forwarded-proto'),
    }, siteUrl()).ok;
  };
  const db = fakeAdminSessionDb();
  const store = loadTs(path.join(LIB, 'admin-session-store.ts'), { './db': db.module });
  const allowlist = loadTs(path.join(LIB, 'admin-allowlist.ts'), {});
  const customerSession = loadTs(path.join(LIB, 'customer-session.ts'), {});
  session = loadTs(path.join(LIB, 'admin-session.ts'), { './admin-allowlist': allowlist, './customer-session': customerSession, './admin-session-store': store });
  const auth = loadTs(path.join(LIB, 'admin-auth.ts'), { 'next/server': fakeNextServer, './admin-session': session });
  guard = loadTs(path.join(LIB, 'admin-guard.ts'), { 'next/server': fakeNextServer, './admin-auth': auth, './admin-session': session, './password-auth-http': { csrfOk } });
  stepUp = require(path.join(LIB, 'secrets', 'step-up.js'));
});

after(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

const SAME = { 'sec-fetch-site': 'same-origin' };
const CROSS = { 'sec-fetch-site': 'cross-site' };

async function liveAdmin() {
  const issued = await session.issueAdminSession('admin', 'password');
  return { cookies: { gatetest_admin_session: issued.token } };
}

async function freshFor(cookies) {
  const binding = await session.adminStepUpBindingAsync({ get: (n) => (cookies[n] === undefined ? undefined : { name: n, value: cookies[n] }) });
  return stepUp.mintFreshToken(stepUp.freshKey(process.env), binding).token;
}

// ─── the generated inventory is real and fully classified ───────────────────

describe('GT-3.4 inventory (generated from the tree)', () => {
  it('finds the mutating handlers and classifies every one', () => {
    // Floor 31: PR #11961 (GT-F.330) retired the mutating POST handlers of api/admin/hn-launch/draft and
    // api/admin/seo/submit (33 -> 31). hn-launch/poll and metrics/launch were GET-only; the replacement
    // api/control/launch is GET-only, so no mutating handler escaped the inventory.
    assert.ok(HANDLERS.length >= 31, `expected at least 31 mutating handlers, found ${HANDLERS.length}`);
    const unclassified = HANDLERS.filter((h) => h.c.kind === 'unclassified').map(label);
    assert.deepEqual(unclassified, [], 'a mutating admin handler calls no known guard');
  });

  it('positive control: the extractor sees a known route and its fresh option', () => {
    const del = HANDLERS.find((h) => h.file.endsWith('estate-keys/route.ts') && h.method === 'DELETE');
    assert.ok(del, 'estate-keys DELETE not found');
    assert.equal(del.c.kind, 'admin-gate');
    assert.equal(del.c.fresh, true);
  });

  it('negative control: a handler with no guard is classified unclassified', () => {
    assert.equal(classify({ file: 'x/route.ts', method: 'POST', body: 'return NextResponse.json({});' }).kind, 'unclassified');
  });
});

// ─── per-route control pairs ────────────────────────────────────────────────

describe('GT-3.4 every admin-gate mutating handler (one control pair each)', () => {
  for (const h of HANDLERS.filter((x) => x.c.kind === 'admin-gate')) {
    it(label(h), async () => {
      const opts = { mutating: h.c.mutating, fresh: h.c.fresh };
      assert.equal(h.c.mutating, true, 'the gate must be called with mutating: true (same-origin)');
      assert.equal(h.c.gateFirst, true, 'the gate must run before the handler reads the body or awaits');
      if (mustBeFresh(h) && h.file !== STEP_UP_MINTER) assert.equal(h.c.fresh, true, 'destructive route must require step-up (fresh: true)');

      const run = (req) => guard.requireAdminRouteAsync(req, opts);
      const m = h.method;
      const admin = await liveAdmin();

      // refused: no credential, forged cookies, wrong token
      assert.equal((await run(fakeReq({ method: m, headers: SAME }))).status, 401);
      assert.equal((await run(fakeReq({ method: m, headers: SAME, cookies: { gt_admin: hmac(PASSWORD) } }))).status, 401);
      const forged = session.signSession('admin', 'wrong-secret', 'jti-x');
      assert.equal((await run(fakeReq({ method: m, headers: SAME, cookies: { gatetest_admin_session: forged } }))).status, 401);
      assert.equal((await run(fakeReq({ method: m, headers: { ...SAME, 'x-admin-token': hmac('not-the-password') } }))).status, 401);

      // refused: a live admin session driven from another site
      const cross = await run(fakeReq({ method: m, headers: CROSS, cookies: admin.cookies }));
      assert.equal(cross.status, 403);
      assert.equal(cross.body.error, 'cross_origin');

      if (h.c.fresh) {
        const noFresh = await run(fakeReq({ method: m, headers: SAME, cookies: admin.cookies }));
        assert.equal(noFresh.status, 403);
        assert.equal(noFresh.body.error, 'step_up_required');
        // a step-up cookie minted for a different session is not accepted
        const other = await liveAdmin();
        const stolen = await freshFor(other.cookies);
        const bound = await run(fakeReq({ method: m, headers: SAME, cookies: { ...admin.cookies, [stepUp.FRESH_COOKIE_NAME]: stolen } }));
        assert.equal(bound.status, 403);
        assert.equal(bound.body.error, 'step_up_required');
        // control: the matching step-up cookie passes
        const good = await freshFor(admin.cookies);
        assert.equal(await run(fakeReq({ method: m, headers: SAME, cookies: { ...admin.cookies, [stepUp.FRESH_COOKIE_NAME]: good } })), null);
      } else {
        assert.equal(await run(fakeReq({ method: m, headers: SAME, cookies: admin.cookies })), null, 'control: same-origin live admin passes');
      }

      // a revoked session stops working
      await session.revokeCurrentAdminSession({ get: (n) => (admin.cookies[n] === undefined ? undefined : { name: n, value: admin.cookies[n] }) });
      const afterRevoke = await run(fakeReq({ method: m, headers: SAME, cookies: admin.cookies }));
      assert.equal(afterRevoke.status, 401);
    });
  }
});

describe('GT-3.4 step-up coverage', () => {
  it('every destructive or credential-minting handler demands step-up', () => {
    const missing = HANDLERS.filter((h) => h.c.kind === 'admin-gate' && mustBeFresh(h) && h.file !== STEP_UP_MINTER && !h.c.fresh).map(label);
    assert.deepEqual(missing, []);
  });

  it('the secrets-panel gate enforces the same fresh cookie as the shared gate', () => {
    const http = read(path.join(LIB, 'secrets', 'http.ts'));
    assert.match(http, /requireAdminRouteAsync\(req, \{ mutating: Boolean\(opts\.mutating\) \}\)/);
    assert.match(http, /verifyFreshToken\(req\.cookies\.get\(FRESH_COOKIE_NAME\)/);
    assert.match(http, /step_up_required/);
  });
});

describe('GT-3.4 handlers that do not use the admin gate', () => {
  it('device-token, cron, pairing, login and logout routes are the documented exceptions', () => {
    const others = HANDLERS.filter((h) => h.c.kind !== 'admin-gate').map((h) => `${label(h)} [${h.c.kind}]`);
    assert.deepEqual(others, [
      'POST app/alerts/tick [cron]',
      'POST app/devices/apns [device]',
      'POST app/merges/[number]/merge [device]',
      'POST app/owner/[id]/done [device]',
      'POST app/pair [pair]',
      'POST auth [login]',
      'DELETE auth [logout]',
    ]);
  });

  it('every state-changing device route needs a device token; actions are signed', () => {
    for (const h of HANDLERS.filter((x) => x.c.kind === 'device')) assert.match(h.body, /requireDeviceAuth\(ctx/, label(h));
    const merge = HANDLERS.find((h) => h.file.includes('merges/[number]/merge'));
    assert.match(merge.body, /signed: true/);
  });

  it('logout is same-origin checked before it revokes anything', () => {
    const h = HANDLERS.find((x) => x.c.kind === 'logout');
    assert.ok(h.body.indexOf('csrfOk(req)') !== -1 && h.body.indexOf('csrfOk(req)') < h.body.indexOf('revokeCurrentAdminSession'));
  });

  it('login authenticates by password in the body and cannot be driven by a cookie', () => {
    const h = HANDLERS.find((x) => x.c.kind === 'login');
    assert.match(h.body, /GATETEST_ADMIN_PASSWORD/);
    assert.doesNotMatch(h.body, /isAdminRequest/);
  });
});
