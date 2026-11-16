'use strict';
/**
 * GT-F.111: the admin cookie grants the admin privilege on a mutating public
 * route only with the same-origin check; the X-Admin-Token header and the
 * CRON_SECRET bearer are unchanged; a cross-origin cookie request is just a
 * non-admin request (not refused).
 */
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const crypto = require('node:crypto');
const { fakeAdminSessionDb } = require('./helpers/admin-session-db');

const ROOT = path.join(__dirname, '..');
const WEB = path.join(ROOT, 'website');
const LIB = path.join(WEB, 'app', 'lib');
const API = path.join(WEB, 'app', 'api');
const read = (p) => fs.readFileSync(p, 'utf8');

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

function fakeReq({ cookies = {}, headers = {} } = {}) {
  return {
    headers: new Headers(headers),
    cookies: { get: (n) => (Object.prototype.hasOwnProperty.call(cookies, n) ? { name: n, value: cookies[n] } : undefined) },
  };
}

const PASSWORD = 'csrf-test-' + crypto.randomBytes(6).toString('hex');
const TOKEN = crypto.createHmac('sha256', PASSWORD).update('gatetest-admin-v1').digest('hex');
const HOST = 'gatetest.example';
let origin, saved, cookie;

before(async () => {
  saved = [process.env.GATETEST_ADMIN_PASSWORD, process.env.NEXT_PUBLIC_BASE_URL, process.env.DATABASE_URL, process.env.SESSION_SECRET];
  process.env.DATABASE_URL = 'postgres://fake';
  process.env.SESSION_SECRET = 'csrf-test-secret-' + crypto.randomBytes(6).toString('hex');
  process.env.GATETEST_ADMIN_PASSWORD = PASSWORD;
  process.env.NEXT_PUBLIC_BASE_URL = 'https://' + HOST;
  const policy = require(path.join(LIB, 'password-auth-policy.js'));
  const { siteUrl } = require(path.join(LIB, 'site-url.js'));
  // Same call as csrfOk() in password-auth-http.ts (pinned in admin-route-guard.test.js).
  const csrfOk = (req) => {
    const h = req.headers;
    return policy.checkSameOrigin({
      origin: h.get('origin'), secFetchSite: h.get('sec-fetch-site'), host: h.get('host'),
      forwardedHost: h.get('x-forwarded-host'), forwardedProto: h.get('x-forwarded-proto'),
    }, siteUrl()).ok;
  };
  const store = loadTs(path.join(LIB, 'admin-session-store.ts'), { './db': fakeAdminSessionDb().module });
  const session = loadTs(path.join(LIB, 'admin-session.ts'), {
    './admin-allowlist': loadTs(path.join(LIB, 'admin-allowlist.ts'), {}),
    './customer-session': loadTs(path.join(LIB, 'customer-session.ts'), {}),
    './admin-session-store': store,
  });
  const auth = loadTs(path.join(LIB, 'admin-auth.ts'), { 'next/server': {}, './admin-session': session });
  cookie = { gatetest_admin_session: (await session.issueAdminSession('admin', 'password')).token };
  origin = loadTs(path.join(LIB, 'admin-auth-origin.ts'), { './admin-auth': auth, './admin-session': session, './password-auth-http': { csrfOk } });
});
after(() => {
  const [pw, base, dbUrl, secret] = saved;
  if (dbUrl === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = dbUrl;
  if (secret === undefined) delete process.env.SESSION_SECRET; else process.env.SESSION_SECRET = secret;
  if (pw === undefined) delete process.env.GATETEST_ADMIN_PASSWORD; else process.env.GATETEST_ADMIN_PASSWORD = pw;
  if (base === undefined) delete process.env.NEXT_PUBLIC_BASE_URL; else process.env.NEXT_PUBLIC_BASE_URL = base;
});


describe('isAdminRequestSameOriginAsync', () => {
  it('admin cookie + Sec-Fetch-Site same-origin is admin', async () => {
    assert.equal((await origin.isAdminRequestSameOriginAsync(fakeReq({ cookies: cookie, headers: { 'sec-fetch-site': 'same-origin' } }))), true);
  });
  it('admin cookie + matching Origin is admin', async () => {
    assert.equal((await origin.isAdminRequestSameOriginAsync(fakeReq({ cookies: cookie, headers: { origin: 'https://' + HOST, host: HOST } }))), true);
  });
  it('admin cookie + cross-site is NOT admin', async () => {
    assert.equal((await origin.isAdminRequestSameOriginAsync(fakeReq({ cookies: cookie, headers: { 'sec-fetch-site': 'cross-site', origin: 'https://evil.example' } }))), false);
  });
  it('admin cookie + no origin signal is NOT admin (fail closed)', async () => {
    assert.equal((await origin.isAdminRequestSameOriginAsync(fakeReq({ cookies: cookie }))), false);
  });
  it('X-Admin-Token header stays admin without any origin signal', async () => {
    assert.equal((await origin.isAdminRequestSameOriginAsync(fakeReq({ headers: { 'x-admin-token': TOKEN } }))), true);
  });
  it('wrong cookie, same-origin: not admin', async () => {
    assert.equal((await origin.isAdminRequestSameOriginAsync(fakeReq({ cookies: { gt_admin: 'x' }, headers: { 'sec-fetch-site': 'same-origin' } }))), false);
  });
  it('a CRON_SECRET bearer is not an admin credential here (the tick reads it separately)', async () => {
    assert.equal((await origin.isAdminRequestSameOriginAsync(fakeReq({ headers: { authorization: 'Bearer s3cret' } }))), false);
  });
});

describe('every mutating route uses the same-origin variant', () => {
  const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]));
  const files = [
    ...walk(API).filter((f) => /route\.ts$/.test(f)),
    ...fs.readdirSync(LIB).filter((f) => /\.ts$/.test(f)).map((f) => path.join(LIB, f)),
  ];
  const helpers = new Set(['admin-auth.ts', 'admin-auth-origin.ts', 'admin-guard.ts']);
  // Admin routes own their csrf check (requireAdminRouteAsync). Routes with no
  // mutating method may keep the read-only variant. Shared libs are mutating
  // by assumption (their callers are POST routes).
  const offenders = (list) => list.filter((f) => {
    const rel = path.relative(WEB, f).split(path.sep).join('/');
    if (rel.startsWith('app/api/admin/') || helpers.has(path.basename(f))) return false;
    const src = read(f).replace(/\/\*[\s\S]*?\*\//g, '');
    if (!/\bisAdminRequestAsync\(/.test(src)) return false;
    return /export (async )?function (POST|PUT|PATCH|DELETE)\b/.test(src) || !/route\.ts$/.test(f);
  });
  it('planted control: a POST route calling isAdminRequestAsync( is flagged', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-f111-'));
    const tmp = path.join(dir, 'route.ts');
    fs.writeFileSync(tmp, 'export async function POST(req){ return isAdminRequestAsync(req); }');
    const quiet = path.join(dir, 'ok-route.ts');
    fs.writeFileSync(quiet, 'export async function POST(req){ return isAdminRequestSameOriginAsync(req); }');
    try {
      assert.equal(offenders([tmp]).length, 1);
      assert.equal(offenders([quiet]).length, 0);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
  it('no mutating route or shared helper calls the bare cookie check', async () => {
    assert.deepEqual(offenders(files).map((f) => path.relative(ROOT, f)), []);
  });
  for (const r of ['scan/run', 'scan/fix', 'scan/server-fix', 'scan/worker/tick']) {
    it(`${r} grants admin through isAdminRequestSameOriginAsync`, async () => {
      assert.match(read(path.join(API, r, 'route.ts')), /isAdminRequestSameOriginAsync\(req\)/);
    });
  }
  it('the tick still accepts the CRON_SECRET bearer', async () => {
    assert.match(read(path.join(API, 'scan/worker/tick/route.ts')), /authHeader\.startsWith\("Bearer "\)/);
  });
});
