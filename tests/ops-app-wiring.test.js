'use strict';

/**
 * GateTest Ops app: wiring guards (the route files are compiled by Next, so
 * they are pinned by source, like tests/admin-secrets-wiring.test.js) and the
 * "no response ever contains a secret" sweep across every endpoint.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { NOW, createFakeSql, makePhone, pairPhone, headersOf, bearer, makeSource, greenChecks, approvalComment, SHA, guarded, DEVICE_ROUTES } = require('./ops-app-helpers');
const api = require('../website/app/lib/ops-app/app-api');
const AuthBypass = require('../src/modules/auth-bypass');
const catalogue = require('../website/app/lib/env-catalogue');

const ROOT = path.join(__dirname, '..');
const APP_DIR = path.join(ROOT, 'website', 'app', 'api', 'admin', 'app');
const LIB_DIR = path.join(ROOT, 'website', 'app', 'lib', 'ops-app');
const read = (p) => fs.readFileSync(p, 'utf8');
// A throwaway P-256 key minted per run: no private-key material is ever committed.
const TEST_APNS_KEY_P8 = require('node:crypto').generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey.export({ type: 'pkcs8', format: 'pem' });
const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]));
const rel = (p) => path.relative(APP_DIR, p).split(path.sep).join('/');
const stripComments = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^[ \t]*\/\/.*$/gm, '');

const EXPECTED = {
  'pair/route.ts': ['POST'], 'overview/route.ts': ['GET'], 'merges/route.ts': ['GET'], 'merges/[number]/merge/route.ts': ['POST'],
  'owner/route.ts': ['GET'], 'owner/[id]/done/route.ts': ['POST'], 'support/route.ts': ['GET'], 'spend/route.ts': ['GET'],
  'devices/apns/route.ts': ['POST'], 'alerts/tick/route.ts': ['POST'],
};

describe('the route inventory matches the contract', () => {
  const files = walk(APP_DIR).filter((f) => f.endsWith('route.ts'));

  it('exactly the ten endpoints, with exactly the specified methods (anti-vacuity)', () => {
    assert.deepEqual(files.map(rel).sort(), Object.keys(EXPECTED).sort());
    for (const f of files) {
      const methods = [...stripComments(read(f)).matchAll(/export async function (GET|POST|PUT|PATCH|DELETE)\(/g)].map((m) => m[1]);
      assert.deepEqual(methods, EXPECTED[rel(f)], rel(f));
    }
  });

  for (const f of files) {
    it(`${rel(f)}: answers only through runOpsRoute (no response of its own), no console, force-dynamic`, () => {
      const src = stripComments(read(f));
      assert.match(src, /return runOpsRoute\(req, \(ctx\) => appApi\.(?:pair\(ctx\)|requireDeviceAuth\(ctx, .*\)|requireCronSecret\(ctx, .*\))\);\n/);
      assert.doesNotMatch(src, /NextResponse|new Response\(|console\./);
      assert.match(src, /export const dynamic = "force-dynamic"/);
      assert.match(src, /export const runtime = "nodejs"/);
    });
  }

  it('the shared runner answers no-store and 503s when the database is unavailable', () => {
    const http = read(path.join(LIB_DIR, 'http.ts'));
    assert.match(http, /"cache-control": "no-store"/);
    assert.match(http, /store_unavailable/);
    assert.doesNotMatch(stripComments(http), /console\./);
  });
});

// The guard lives in each ROUTE FILE, where a reviewer and the authBypass
// scanner can see it. These pin that shape: delete a guard and this fails,
// and so does the scanner (negative control below).
describe('authentication shape: the guard is in the route file', () => {
  const files = walk(APP_DIR).filter((f) => f.endsWith('route.ts'));
  const source = (relPath) => stripComments(read(path.join(APP_DIR, relPath)));
  const deviceCall = /return runOpsRoute\(req, \(ctx\) => appApi\.requireDeviceAuth\(ctx, (\{[^}]*\}), \(device\) => appApi\.(\w+)\(ctx, device(, \w+)?\)\)\);/;

  it('every device route calls requireDeviceAuth itself: signed for the two actions, unsigned for the reads', () => {
    for (const [handler, { file, signed }] of Object.entries(DEVICE_ROUTES)) {
      const m = deviceCall.exec(source(file));
      assert.ok(m, `${file} wraps ${handler} in requireDeviceAuth`);
      assert.equal(m[2], handler, `${file} runs ${handler}`);
      if (signed) assert.match(m[1], /^\{\s*signed: true\s*\}$/, `${file} is a state-changing action: signature required`);
      else assert.equal(m[1], '{}', `${file} is a read: no signature required`);
    }
    assert.deepEqual(['merges/[number]/merge/route.ts', 'owner/[id]/done/route.ts'].sort(), Object.values(DEVICE_ROUTES).filter((r) => r.signed).map((r) => r.file).sort());
  });

  it('the tick route calls requireCronSecret itself, and pair is the only route with no guard at all', () => {
    assert.match(source('alerts/tick/route.ts'), /appApi\.requireCronSecret\(ctx, \(\) => appApi\.alertsTick\(ctx\)\)/);
    const covered = new Set([...Object.values(DEVICE_ROUTES).map((r) => r.file), 'alerts/tick/route.ts']);
    const bare = files.map(rel).filter((f) => !covered.has(f));
    assert.deepEqual(bare, ['pair/route.ts']);
    assert.doesNotMatch(source('pair/route.ts'), /requireDeviceAuth|requireCronSecret/);
    assert.match(read(path.join(APP_DIR, 'pair/route.ts')), /^\/\/ auth-public — .*single use/ms, 'the exception and its reason sit above the handler');
  });

  it('handlers do not authenticate again (a signed action\'s nonce is single use)', () => {
    const src = stripComments(read(path.join(LIB_DIR, 'app-api.js')));
    assert.equal((src.match(/\bauthenticate\(/g) || []).length, 1, 'authenticate() is called exactly once, inside requireDeviceAuth');
    assert.match(src, /async function requireDeviceAuth\(ctx[\s\S]*?authenticate\(\{/);
    for (const name of Object.keys(DEVICE_ROUTES)) assert.doesNotMatch(src, new RegExp(`const ${name} = [^\\n]*requireDeviceAuth`), name);
  });
});

describe('the guards as the routes use them', () => {
  const ctxOf = (sql, headers, over = {}) => ({ sql, headers: headersOf(headers), method: 'GET', path: '/api/admin/app/spend', rawBody: '', now: NOW, deps: { env: {} }, ...over });
  const actionCtx = (sql, headers, rawBody = '{}') => ({ sql, headers: headersOf(headers), method: 'POST', path: '/api/admin/app/owner/apple-key/done', rawBody, now: NOW, deps: { source: makeSource({ files: {} }) } });

  it('a read: no token 401, wrong token 401, paired token passes (control)', async () => {
    const sql = createFakeSql();
    const paired = await pairPhone(sql);
    assert.equal((await guarded.spend(ctxOf(sql, {}))).status, 401);
    assert.equal((await guarded.spend(ctxOf(sql, bearer('x'.repeat(43))))).status, 401);
    assert.equal((await guarded.spend(ctxOf(sql, bearer(paired.deviceToken)))).status, 200);
  });

  it('an action: unsigned 403, wrong token 401, a signed call passes (control), a replayed nonce 403', async () => {
    const sql = createFakeSql();
    const paired = await pairPhone(sql);
    const signedHeaders = paired.phone.sign({ method: 'POST', path: '/api/admin/app/owner/apple-key/done', rawBody: '{}' });
    const unsigned = await guarded.ownerDone(actionCtx(sql, bearer(paired.deviceToken)), 'apple-key');
    assert.equal(unsigned.status, 403);
    assert.equal(unsigned.body.code, 'signature_required');
    assert.equal((await guarded.ownerDone(actionCtx(sql, { ...bearer('x'.repeat(43)), ...signedHeaders }), 'apple-key')).status, 401);
    const first = await guarded.ownerDone(actionCtx(sql, { ...bearer(paired.deviceToken), ...signedHeaders }), 'apple-key');
    assert.notEqual(first.status, 401, 'the signed call is past the guard');
    assert.notEqual(first.status, 403, 'the signed call is past the guard');
    const replay = await guarded.ownerDone(actionCtx(sql, { ...bearer(paired.deviceToken), ...signedHeaders }), 'apple-key');
    assert.equal(replay.status, 403);
    assert.equal(replay.body.code, 'replayed_nonce');
  });

  it('the handler is not reached when the guard refuses (no unauthenticated read of the source)', async () => {
    const sql = createFakeSql();
    const source = makeSource({ files: {} });
    await guarded.owner({ ...ctxOf(sql, {}), deps: { source } });
    assert.deepEqual(source.calls, []);
  });

  it('the tick: no secret 401, wrong secret 401, no CRON_SECRET configured 401 even for an empty bearer, the right secret passes (control)', async () => {
    const sql = createFakeSql();
    const deps = (env) => ({ env, source: makeSource({ main: [{ sha: SHA('a'), date: NOW.toISOString() }] }), stamp: { commit: SHA('a') }, lastPullDeploy: null, loadSupportStore: () => null, http2: { connect() { throw new Error('no network'); } } });
    const tick = (headers, env) => guarded.alertsTick({ sql, headers: headersOf(headers), method: 'POST', path: '/api/admin/app/alerts/tick', rawBody: '', now: NOW, deps: deps(env) });
    assert.equal((await tick({}, { CRON_SECRET: 'right-secret' })).status, 401);
    assert.equal((await tick({ authorization: 'Bearer wrong-secret' }, { CRON_SECRET: 'right-secret' })).status, 401);
    assert.equal((await tick({ authorization: 'Bearer ' }, {})).status, 401);
    assert.equal((await tick({ authorization: 'Bearer anything' }, {})).status, 401);
    assert.notEqual((await tick({ authorization: 'Bearer right-secret' }, { CRON_SECRET: 'right-secret' })).status, 401);
  });
});

// Negative control for the scanner: the real route files with the guard cut out
// must make authBypass fire, and with the guard in place it must stay quiet.
// Without the fired case, "0 findings" would be indistinguishable from the
// scanner being unable to see these routes at all.
describe('authBypass sees the guard in the route file', () => {
  async function findingsFor(relPath, content) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-opsapp-authbypass-'));
    try {
      const full = path.join(root, 'website', 'app', 'api', 'admin', 'app', relPath);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content);
      const checks = [];
      await new AuthBypass().run({ addCheck(id, passed, meta) { checks.push({ id, passed, meta: meta || {} }); } }, { projectRoot: root });
      return checks.filter((c) => !c.passed).map((c) => ({ id: c.id, severity: c.meta.severity || 'error' }));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }
  const unguard = (src) => src
    .replace(/appApi\.requireDeviceAuth\(ctx, \{[^}]*\}, \(device\) => (appApi\.\w+)\(ctx, device((?:, \w+)?)\)\)/, '$1(ctx$2)')
    .replace(/appApi\.requireCronSecret\(ctx, \(\) => (appApi\.\w+\(ctx\))\)/, '$1');
  const routeFiles = [...Object.values(DEVICE_ROUTES).map((r) => r.file), 'alerts/tick/route.ts'];

  it('every guarded route is quiet as shipped and reported (POST: blocked) with its guard removed', async () => {
    assert.equal(routeFiles.length, 9, 'anti-vacuity: nine guarded routes');
    for (const file of routeFiles) {
      const src = read(path.join(APP_DIR, file));
      const stripped = unguard(src);
      assert.notEqual(stripped, src, `${file}: the guard was actually cut out`);
      assert.doesNotMatch(stripComments(stripped), /requireDeviceAuth|requireCronSecret/, file);
      assert.deepEqual(await findingsFor(file, src), [], `${file} as shipped: no finding of any severity`);
      const fired = await findingsFor(file, stripped);
      assert.ok(fired.length >= 1, `${file} without its guard must be reported`);
      // A POST/state-changing route without its guard is a blocking error, not a warning.
      if (/export async function POST/.test(src)) assert.ok(fired.some((f) => f.severity === 'error'), `${file} without its guard must block`);
    }
  });

  it('pair is quiet only because of its reviewed // auth-public reason; without it the scanner blocks', async () => {
    const src = read(path.join(APP_DIR, 'pair/route.ts'));
    assert.deepEqual(await findingsFor('pair/route.ts', src), []);
    const withoutMarker = src.replace(/^\/\/ auth-public/m, '// reviewed');
    assert.notEqual(withoutMarker, src);
    assert.ok((await findingsFor('pair/route.ts', withoutMarker)).some((f) => f.severity === 'error'));
  });
});

describe('hygiene of the library', () => {
  const files = fs.readdirSync(LIB_DIR).filter((f) => /\.(js|ts)$/.test(f));
  it('no console output, no eval, no private key material, no in-memory state beyond constants', () => {
    assert.ok(files.length >= 15);
    for (const f of files) {
      const src = stripComments(read(path.join(LIB_DIR, f)));
      assert.doesNotMatch(src, /console\.|\beval\(|BEGIN (EC )?PRIVATE KEY/, f);
    }
  });

  it('SQL is only ever a tagged template (every value a bound parameter): no sql("..."), .query() or .unsafe', () => {
    for (const f of files) {
      const src = stripComments(read(path.join(LIB_DIR, f)));
      assert.doesNotMatch(src, /\bsql\s*\(\s*[`'"]|\.query\(|\bsql\.unsafe/, f);
    }
  });

  it('every env var the app reads is catalogued (APNs set, so the secrets panel can show it)', () => {
    const all = new Set([...catalogue.REQUIRED, ...catalogue.IMPORTANT].map((v) => v.name).concat(catalogue.OPTIONAL));
    for (const name of ['APNS_KEY_P8', 'APNS_KEY_ID', 'APNS_TEAM_ID', 'APNS_BUNDLE_ID', 'CRON_SECRET', 'GLUECRON_API_TOKEN', 'GLUECRON_BASE_URL']) assert.ok(all.has(name), name);
    for (const name of ['APNS_KEY_P8', 'APNS_KEY_ID', 'APNS_TEAM_ID', 'APNS_BUNDLE_ID']) {
      assert.ok(catalogue.OPTIONAL_WHY[name] && catalogue.OPTIONAL_WHY[name].length > 20, `${name} has a why`);
      assert.match(read(path.join(ROOT, '.env.example')), new RegExp(`^${name}=`, 'm'), `${name} is in .env.example`);
    }
  });
});

describe('no response contains a token, a secret, or another device\'s key', () => {
  const SECRETS = { CRON_SECRET: 'cron-secret-zz9-do-not-leak', GLUECRON_API_TOKEN: 'glc_' + 'f'.repeat(64), APNS_KEY_P8: TEST_APNS_KEY_P8, APNS_KEY_ID: 'KEYID12345', APNS_TEAM_ID: 'TEAMID1234' };
  const HEAD = SHA('a');
  const detail = { number: 12, title: 'PR 12', state: 'open', baseBranch: 'main', isDraft: false, url: '/ccantynz/gatetest/pulls/12', comments: [approvalComment(HEAD)] };
  const queue = `${JSON.stringify({ updated: '2026-10-21', items: [{ id: 'apple-key', title: 'Apple', since: '2026-10-12', unblocks: 'push', step: 'do it', where: 'portal', priority: 1, done: false }] }, null, 10)}\n`;

  it('sweeps every endpoint for both phones and finds nothing that belongs to the other or to the server', async () => {
    const sql = createFakeSql();
    const a = await pairPhone(sql);
    const b = await pairPhone(sql);
    const source = makeSource({
      prs: [{ number: 12, title: 'PR 12', url: detail.url }], details: { 12: detail }, checks: { 12: greenChecks(HEAD) },
      main: [{ sha: HEAD, date: NOW.toISOString() }], runs: [], files: { 'docs/ops/blocking-on-craig.json': queue },
    });
    const deps = { source, stamp: { commit: HEAD, builtAt: null, version: '1' }, lastPullDeploy: { result: 'deployed' }, dbPing: async () => true, fetchSibling: async () => ({ healthy: true }), loadSupportStore: () => null, webBase: 'https://gluecron.test', env: SECRETS };
    const calls = (phone, signs) => [
      ['overview', 'GET', '/api/admin/app/overview', '', () => guarded.overview],
      ['merges', 'GET', '/api/admin/app/merges', '', () => guarded.merges],
      ['owner', 'GET', '/api/admin/app/owner', '', () => guarded.owner],
      ['support', 'GET', '/api/admin/app/support', '', () => guarded.support],
      ['spend', 'GET', '/api/admin/app/spend', '', () => guarded.spend],
      ['apns', 'POST', '/api/admin/app/devices/apns', JSON.stringify({ token: 'c'.repeat(64), environment: 'sandbox' }), () => guarded.registerApns],
    ].map(([name, method, p, rawBody, fn]) => ({ name, method, path: p, rawBody, fn: fn(), phone, signs }));
    const bodies = [];
    for (const who of [a, b]) {
      for (const c of calls(who, false)) {
        const res = await c.fn({ sql, headers: headersOf(bearer(who.deviceToken)), method: c.method, path: c.path, rawBody: c.rawBody, now: NOW, deps });
        assert.ok(res.status < 500, `${c.name} -> ${res.status}`);
        bodies.push({ who, text: JSON.stringify(res.body) });
      }
      const path = '/api/admin/app/owner/apple-key/done';
      const done = await guarded.ownerDone({ sql, headers: headersOf({ ...bearer(who.deviceToken), ...who.phone.sign({ method: 'POST', path, rawBody: '{}' }) }), method: 'POST', path, rawBody: '{}', now: NOW, deps }, 'apple-key');
      bodies.push({ who, text: JSON.stringify(done.body) });
    }
    const mergePath = '/api/admin/app/merges/12/merge';
    const mergeBody = JSON.stringify({ head: HEAD });
    const merged = await guarded.mergeAction({ sql, headers: headersOf({ ...bearer(a.deviceToken), ...a.phone.sign({ method: 'POST', path: mergePath, rawBody: mergeBody }) }), method: 'POST', path: mergePath, rawBody: mergeBody, now: NOW, deps }, 12);
    bodies.push({ who: a, text: JSON.stringify(merged.body) });
    const tick = await guarded.alertsTick({ sql, headers: headersOf({ authorization: `Bearer ${SECRETS.CRON_SECRET}` }), method: 'POST', path: '/api/admin/app/alerts/tick', rawBody: '', now: NOW, deps: { ...deps, http2: { connect() { throw new Error('no network'); } } } });
    bodies.push({ who: a, text: JSON.stringify(tick.body) });

    assert.ok(bodies.length >= 14, 'anti-vacuity: the sweep ran');
    const serverSecrets = [...Object.values(SECRETS), 'PRIVATE KEY'];
    for (const { who, text } of bodies) {
      const other = who === a ? b : a;
      for (const secret of serverSecrets) assert.ok(!text.includes(secret), `server secret in response: ${secret.slice(0, 12)}`);
      assert.ok(!text.includes(other.deviceToken), "another device's token");
      assert.ok(!text.includes(other.phone.publicKey), "another device's public key");
      assert.ok(!text.includes(who.deviceToken), "the caller's own token is never echoed back");
      assert.ok(!text.includes(who.phone.publicKey), 'public keys are never echoed back');
    }
  });

  it('control: the sweep CAN see a leak (a body carrying a token is caught by the same includes check)', () => {
    const leaky = JSON.stringify({ deviceToken: 'abc', note: SECRETS.CRON_SECRET });
    assert.ok(leaky.includes(SECRETS.CRON_SECRET));
  });

  it('control: the pairing response does carry the new device\'s own token, once (that is its job)', async () => {
    const sql = createFakeSql();
    const phone = makePhone();
    const { createPairingCode } = require('../website/app/lib/ops-app/device-store');
    const { code } = await createPairingCode(sql, { createdBy: 'x', now: NOW });
    const res = await api.pair({ sql, headers: headersOf({}), method: 'POST', path: '/api/admin/app/pair', rawBody: JSON.stringify({ code, devicePublicKey: phone.publicKey, deviceName: 'p' }), now: NOW, deps: {} });
    assert.equal(res.status, 200);
    assert.match(res.body.deviceToken, /^[A-Za-z0-9_-]{40,}$/);
  });

  it('error bodies are {error, code} only, and an unknown JSON body is a 400', async () => {
    const sql = createFakeSql();
    const bad = await api.pair({ sql, headers: headersOf({}), method: 'POST', path: '/p', rawBody: '[1,2]', now: NOW, deps: {} });
    assert.equal(bad.status, 400);
    assert.deepEqual(Object.keys(bad.body).sort(), ['code', 'error']);
    const unauth = await guarded.spend({ sql, headers: headersOf({}), method: 'GET', path: '/p', rawBody: '', now: NOW, deps: {} });
    assert.deepEqual(Object.keys(unauth.body).sort(), ['code', 'error']);
  });
});
