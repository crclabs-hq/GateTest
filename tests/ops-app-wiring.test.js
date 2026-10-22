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
const { NOW, createFakeSql, makePhone, pairPhone, headersOf, bearer, makeSource, greenChecks, approvalComment, SHA } = require('./ops-app-helpers');
const api = require('../website/app/lib/ops-app/app-api');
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
      assert.match(src, /return runOpsRoute\(req, \(ctx\) => appApi\.\w+\(ctx(, \w+)?\)\);/);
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

describe('authentication shape in app-api.js', () => {
  const src = stripComments(read(path.join(LIB_DIR, 'app-api.js')));
  const body = (name) => new RegExp(`const ${name} = [^\\n]*withDevice\\(ctx, \\{([^}]*)\\}`).exec(src);

  it('every read goes through withDevice unsigned', () => {
    for (const name of ['overview', 'merges', 'owner', 'support', 'spend', 'registerApns']) {
      const m = body(name);
      assert.ok(m, `${name} uses withDevice`);
      assert.equal(m[1].trim(), '', `${name} is a read: no signature required`);
    }
  });

  it('both state-changing actions require a signature', () => {
    for (const name of ['mergeAction', 'ownerDone']) {
      const m = body(name);
      assert.ok(m, `${name} uses withDevice`);
      assert.match(m[1], /signed: true/, name);
    }
  });

  it('pair is the only app route with no device auth, and the tick is cron-authed', () => {
    assert.doesNotMatch(/const pair = [^\n]*\n[^\n]*\n/.exec(src)[0], /withDevice/);
    assert.match(src, /const alertsTick = async[\s\S]*?cronAuthorised\(ctx\.headers, ctx\.deps\.env\)/);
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
      ['overview', 'GET', '/api/admin/app/overview', '', () => api.overview],
      ['merges', 'GET', '/api/admin/app/merges', '', () => api.merges],
      ['owner', 'GET', '/api/admin/app/owner', '', () => api.owner],
      ['support', 'GET', '/api/admin/app/support', '', () => api.support],
      ['spend', 'GET', '/api/admin/app/spend', '', () => api.spend],
      ['apns', 'POST', '/api/admin/app/devices/apns', JSON.stringify({ token: 'c'.repeat(64), environment: 'sandbox' }), () => api.registerApns],
    ].map(([name, method, p, rawBody, fn]) => ({ name, method, path: p, rawBody, fn: fn(), phone, signs }));
    const bodies = [];
    for (const who of [a, b]) {
      for (const c of calls(who, false)) {
        const res = await c.fn({ sql, headers: headersOf(bearer(who.deviceToken)), method: c.method, path: c.path, rawBody: c.rawBody, now: NOW, deps });
        assert.ok(res.status < 500, `${c.name} -> ${res.status}`);
        bodies.push({ who, text: JSON.stringify(res.body) });
      }
      const path = '/api/admin/app/owner/apple-key/done';
      const done = await api.ownerDone({ sql, headers: headersOf({ ...bearer(who.deviceToken), ...who.phone.sign({ method: 'POST', path, rawBody: '{}' }) }), method: 'POST', path, rawBody: '{}', now: NOW, deps }, 'apple-key');
      bodies.push({ who, text: JSON.stringify(done.body) });
    }
    const mergePath = '/api/admin/app/merges/12/merge';
    const mergeBody = JSON.stringify({ head: HEAD });
    const merged = await api.mergeAction({ sql, headers: headersOf({ ...bearer(a.deviceToken), ...a.phone.sign({ method: 'POST', path: mergePath, rawBody: mergeBody }) }), method: 'POST', path: mergePath, rawBody: mergeBody, now: NOW, deps }, 12);
    bodies.push({ who: a, text: JSON.stringify(merged.body) });
    const tick = await api.alertsTick({ sql, headers: headersOf({ authorization: `Bearer ${SECRETS.CRON_SECRET}` }), method: 'POST', path: '/api/admin/app/alerts/tick', rawBody: '', now: NOW, deps: { ...deps, http2: { connect() { throw new Error('no network'); } } } });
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
    const unauth = await api.spend({ sql, headers: headersOf({}), method: 'GET', path: '/p', rawBody: '', now: NOW, deps: {} });
    assert.deepEqual(Object.keys(unauth.body).sort(), ['code', 'error']);
  });
});
