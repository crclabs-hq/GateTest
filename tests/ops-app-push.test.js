'use strict';

/**
 * GateTest Ops app: APNs sender (ES256 provider token, HTTP/2, three-state
 * result), the alert rules and the once-only tick. http2 is mocked; the JWT
 * is verified with the matching public key, so the signature is real.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const { NOW, createFakeSql, pairPhone, headersOf, makeSource, store, guarded } = require('./ops-app-helpers');
const apns = require('../website/app/lib/ops-app/apns');
const alerts = require('../website/app/lib/ops-app/alerts');
const { ALERT_DEDUPE_MS } = require('../website/app/lib/ops-app/config');

const KEY = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const P8 = KEY.privateKey.export({ format: 'pem', type: 'pkcs8' });
const ENV = { APNS_KEY_P8: P8, APNS_KEY_ID: 'ABC123DEFG', APNS_TEAM_ID: 'TEAM123456' };
const b64urlJson = (s) => JSON.parse(Buffer.from(s, 'base64url').toString('utf8'));

/** A fake node:http2 recording every request; `answer(token)` -> { status, reason }. */
function fakeHttp2(answer = () => ({ status: 200 })) {
  const log = { hosts: [], requests: [], closed: 0 };
  return {
    log,
    connect(host) {
      log.hosts.push(host);
      const session = new EventEmitter();
      session.close = () => { log.closed += 1; };
      session.request = (headers) => {
        const req = new EventEmitter();
        req.setTimeout = () => {};
        req.close = () => {};
        req.end = (body) => {
          const token = headers[':path'].split('/').pop();
          log.requests.push({ headers, payload: JSON.parse(body), token, host });
          const a = answer(token);
          setImmediate(() => { req.emit('response', { ':status': a.status }); if (a.reason) req.emit('data', JSON.stringify({ reason: a.reason })); req.emit('end'); });
        };
        return req;
      };
      return session;
    },
  };
}

async function deviceWithPush(sql, token, environment = 'production') {
  const paired = await pairPhone(sql);
  await store.setApnsToken(sql, paired.deviceId, token, environment);
  return paired;
}
const TOKEN_A = 'a'.repeat(64);
const TOKEN_B = 'b'.repeat(64);
const note = { category: 'main_red', title: 'Main is red', body: 'The merge gate failed on main (run 251).', url: 'https://gluecron.com/ccantynz/gatetest/actions/runs/1' };

describe('APNs provider token', () => {
  it('is an ES256 JWT {alg, kid}.{iss, iat}.sig that verifies with the key and carries no secret', () => {
    const cfg = apns.apnsConfig(ENV);
    const jwt = apns.buildProviderToken(cfg, NOW);
    const [h, c, s] = jwt.split('.');
    assert.deepEqual(b64urlJson(h), { alg: 'ES256', kid: 'ABC123DEFG' });
    assert.deepEqual(b64urlJson(c), { iss: 'TEAM123456', iat: Math.floor(NOW.getTime() / 1000) });
    assert.equal(Buffer.from(s, 'base64url').length, 64, 'raw r||s, 64 bytes');
    assert.ok(crypto.verify('sha256', Buffer.from(`${h}.${c}`), { key: KEY.publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(s, 'base64url')));
    assert.ok(!jwt.includes('PRIVATE KEY') && !jwt.includes(Buffer.from(P8).toString('base64url')));
  });

  it('is signed per call, not held in module memory (a later time gives a different token)', () => {
    const cfg = apns.apnsConfig(ENV);
    assert.notEqual(apns.buildProviderToken(cfg, NOW), apns.buildProviderToken(cfg, new Date(NOW.getTime() + 60000)));
  });

  it('accepts the key with literal \\n escapes (env files) and as base64 of the PEM', () => {
    const escaped = P8.replace(/\n/g, '\\n');
    for (const value of [escaped, Buffer.from(P8).toString('base64')]) {
      const cfg = apns.apnsConfig({ ...ENV, APNS_KEY_P8: value });
      assert.ok(cfg, 'configured');
      assert.ok(apns.buildProviderToken(cfg, NOW).split('.').length === 3);
    }
  });

  it('is not configured when any of key, key id or team id is missing; the topic defaults', () => {
    for (const drop of ['APNS_KEY_P8', 'APNS_KEY_ID', 'APNS_TEAM_ID']) {
      const env = { ...ENV }; delete env[drop];
      assert.equal(apns.apnsConfig(env), null, drop);
    }
    assert.equal(apns.apnsConfig(ENV).topic, 'io.gatetest.ops');
    assert.equal(apns.apnsConfig({ ...ENV, APNS_BUNDLE_ID: 'io.example.x' }).topic, 'io.example.x');
  });
});

describe('notifyAdmins', () => {
  it('sent: HTTP/2 POST /3/device/<token> with bearer jwt, topic, push type and the payload', async () => {
    const sql = createFakeSql();
    await deviceWithPush(sql, TOKEN_A);
    const http2 = fakeHttp2();
    const res = await apns.notifyAdmins(note, { sql, env: ENV, http2, now: NOW });
    assert.deepEqual(res, { result: 'sent', sent: 1, failed: 0, devices: 1 });
    const [r] = http2.log.requests;
    assert.equal(http2.log.hosts[0], 'https://api.push.apple.com');
    assert.equal(r.headers[':method'], 'POST');
    assert.equal(r.headers[':path'], `/3/device/${TOKEN_A}`);
    assert.match(r.headers.authorization, /^bearer [\w-]+\.[\w-]+\.[\w-]+$/);
    assert.equal(r.headers['apns-topic'], 'io.gatetest.ops');
    assert.equal(r.headers['apns-push-type'], 'alert');
    assert.deepEqual(r.payload.aps.alert, { title: 'Main is red', body: note.body });
    assert.equal(r.payload.category, 'main_red');
    assert.equal(r.payload.url, note.url);
    assert.equal(http2.log.closed, 1);
  });

  it('sandbox devices go to the sandbox host, production to production', async () => {
    const sql = createFakeSql();
    await deviceWithPush(sql, TOKEN_A, 'sandbox');
    await deviceWithPush(sql, TOKEN_B, 'production');
    const http2 = fakeHttp2();
    const res = await apns.notifyAdmins(note, { sql, env: ENV, http2, now: NOW });
    assert.equal(res.sent, 2);
    assert.deepEqual(http2.log.hosts.sort(), ['https://api.push.apple.com', 'https://api.sandbox.push.apple.com']);
    assert.equal(http2.log.requests.find((r) => r.token === TOKEN_A).host, 'https://api.sandbox.push.apple.com');
    assert.equal(http2.log.requests.find((r) => r.token === TOKEN_B).host, 'https://api.push.apple.com');
  });

  it('not-configured: missing key (control: configured sends), and no registered device', async () => {
    const sql = createFakeSql();
    await deviceWithPush(sql, TOKEN_A);
    const http2 = fakeHttp2();
    const missing = await apns.notifyAdmins(note, { sql, env: {}, http2, now: NOW });
    assert.equal(missing.result, 'not-configured');
    assert.equal(http2.log.requests.length, 0);
    const none = await apns.notifyAdmins(note, { sql: createFakeSql(), env: ENV, http2, now: NOW });
    assert.equal(none.result, 'not-configured');
    assert.match(none.detail, /no device/);
  });

  it('failed: APNs refuses; a dead token (410) is forgotten', async () => {
    const sql = createFakeSql();
    const paired = await deviceWithPush(sql, TOKEN_A);
    const http2 = fakeHttp2(() => ({ status: 410, reason: 'Unregistered' }));
    const res = await apns.notifyAdmins(note, { sql, env: ENV, http2, now: NOW });
    assert.equal(res.result, 'failed');
    assert.match(res.detail, /410 Unregistered/);
    assert.equal(sql.db.devices.get(paired.deviceId).apns_token, null);
  });

  it('a failing connection is failed, never a silent success', async () => {
    const sql = createFakeSql();
    await deviceWithPush(sql, TOKEN_A);
    const http2 = { connect() { throw new Error('ENOTFOUND api.push.apple.com'); } };
    const res = await apns.notifyAdmins(note, { sql, env: ENV, http2, now: NOW });
    assert.equal(res.result, 'failed');
    assert.match(res.detail, /ENOTFOUND/);
  });

  it('one device accepting counts as sent (the alert is not retried into a double push)', async () => {
    const sql = createFakeSql();
    await deviceWithPush(sql, TOKEN_A);
    await deviceWithPush(sql, TOKEN_B);
    const res = await apns.notifyAdmins(note, { sql, env: ENV, http2: fakeHttp2((t) => (t === TOKEN_A ? { status: 200 } : { status: 400, reason: 'BadDeviceToken' })), now: NOW });
    assert.equal(res.result, 'sent');
    assert.equal(res.failed, 1);
  });

  it('only the six categories are accepted, and the result never contains the key', async () => {
    const sql = createFakeSql();
    await deviceWithPush(sql, TOKEN_A);
    await assert.rejects(apns.notifyAdmins({ ...note, category: 'anything_else' }, { sql, env: ENV, http2: fakeHttp2(), now: NOW }), /unknown alert category/);
    for (const category of ['production_behind', 'deploy_failed', 'main_red', 'unapproved_merge', 'ticket_opened', 'spend_cap']) {
      assert.equal((await apns.notifyAdmins({ ...note, category }, { sql, env: ENV, http2: fakeHttp2(), now: NOW })).result, 'sent');
    }
    const res = await apns.notifyAdmins(note, { sql, env: ENV, http2: fakeHttp2(() => ({ status: 403, reason: 'InvalidProviderToken' })), now: NOW });
    assert.ok(!JSON.stringify(res).includes('PRIVATE KEY'));
  });

  it('a non-https url is not put in the payload', () => {
    assert.equal(apns.buildPayload({ category: 'main_red', title: 't', body: 'b', url: 'javascript:alert(1)' }).url, undefined);
  });
});

describe('computeAlerts', () => {
  const minutesAgo = (m) => new Date(NOW.getTime() - m * 60000).toISOString();
  const kinds = (facts) => alerts.computeAlerts({ now: NOW, ...facts }).map((a) => a.kind);

  it('lock-screen alert bodies carry no customer data: a ticket alert never shows the email or the text', () => {
    const [a] = alerts.computeAlerts({ now: NOW, tickets: [{ id: 't1', status: 'open', email: 'jane@customer.example', summary: 'My card was charged twice', createdAt: 'T' }] });
    assert.equal(a.kind, 'ticket_opened');
    assert.equal(a.body, 'Open the app to read it.');
    assert.ok(!JSON.stringify(a).includes('jane@customer.example') && !JSON.stringify(a).includes('charged twice'));
    const [none] = alerts.computeAlerts({ now: NOW, tickets: [{ id: 't2', status: 'open', createdAt: 'T' }] });
    assert.equal(none.body, 'Open the app to read it.', 'a ticket with neither field still has a body');
  });

  it('production_behind only once the oldest undeployed commit has waited over 30 minutes', () => {
    assert.deepEqual(kinds({ productionCommit: 'abc', behindBy: 2, behindSince: minutesAgo(10) }), []);
    assert.deepEqual(kinds({ productionCommit: 'abc', behindBy: 2, behindSince: minutesAgo(31) }), ['production_behind']);
    assert.deepEqual(kinds({ productionCommit: 'abc', behindBy: 0, behindSince: null }), []);
    assert.deepEqual(kinds({ productionCommit: 'abc', behindBy: null, behindSince: null }), [], 'unknown is not an alert (it is notChecked)');
  });

  it('deploy_failed, main_red, unapproved_merge, ticket_opened and spend_cap each fire on their own condition', () => {
    assert.deepEqual(kinds({ lastDeploy: { result: 'failed', at: 'T', reason: 'build error' } }), ['deploy_failed']);
    assert.deepEqual(kinds({ lastDeploy: { result: 'deployed' } }), []);
    assert.deepEqual(kinds({ mainCi: { status: 'failure', runNumber: 5, sha: 'abcdef123' } }), ['main_red']);
    assert.deepEqual(kinds({ mainCi: { status: 'success' } }), []);
    assert.deepEqual(kinds({ unapproved: [{ number: 6803, title: 'x', mergedAt: 'T', url: 'u' }] }), ['unapproved_merge']);
    assert.deepEqual(kinds({ tickets: [{ id: 't1', status: 'open', summary: 's', createdAt: 'T' }, { id: 't2', status: 'resolved' }] }), ['ticket_opened']);
    assert.deepEqual(kinds({ spend: { today: { usd: 20, capUsd: 20 } } }), ['spend_cap']);
    assert.deepEqual(kinds({ spend: { today: { usd: 19.99, capUsd: 20 } } }), []);
    assert.deepEqual(kinds({ spend: { today: { usd: 5, capUsd: null } } }), [], 'no cap configured is not "cap reached"');
    assert.deepEqual(kinds({ spend: { today: { usd: null, capUsd: 20 } } }), [], 'unreadable spend is not "cap reached"');
  });

  it('ids are stable per condition', () => {
    const a = alerts.computeAlerts({ now: NOW, unapproved: [{ number: 6803, title: 'x' }] })[0];
    const b = alerts.computeAlerts({ now: new Date(NOW.getTime() + 3600000), unapproved: [{ number: 6803, title: 'x' }] })[0];
    assert.equal(a.id, 'unapproved_merge:6803');
    assert.equal(a.id, b.id);
  });
});

describe('runAlertTick: at most once per condition', () => {
  const standing = { id: 'main_red:abc', key: 'main_red:abc', kind: 'main_red', title: 'Main is red', body: 'b', url: null, once: false };
  const event = { id: 'unapproved_merge:7', key: 'unapproved_merge:7', kind: 'unapproved_merge', title: 'PR #7', body: 'b', url: null, once: true };
  const sent = () => { const calls = []; const fn = async (a) => { calls.push(a); return { result: 'sent' }; }; fn.calls = calls; return fn; };

  it('a standing condition is sent once, skipped inside 6h, sent again after 6h (the dedupe is in the database)', async () => {
    const sql = createFakeSql();
    const notify = sent();
    assert.equal((await alerts.runAlertTick({ sql, alerts: [standing], notify, now: NOW })).sent, 1);
    assert.equal((await alerts.runAlertTick({ sql, alerts: [standing], notify, now: new Date(NOW.getTime() + ALERT_DEDUPE_MS - 60000) })).skipped, 1);
    assert.equal((await alerts.runAlertTick({ sql, alerts: [standing], notify, now: new Date(NOW.getTime() + ALERT_DEDUPE_MS + 60000) })).sent, 1);
    assert.equal(notify.calls.length, 2);
    assert.equal(ALERT_DEDUPE_MS, 6 * 3600 * 1000);
  });

  it('an event is pushed once and never again', async () => {
    const sql = createFakeSql();
    const notify = sent();
    await alerts.runAlertTick({ sql, alerts: [event], notify, now: NOW });
    const later = await alerts.runAlertTick({ sql, alerts: [event], notify, now: new Date(NOW.getTime() + 30 * 86400000) });
    assert.equal(later.skipped, 1);
    assert.equal(notify.calls.length, 1);
  });

  it('two overlapping ticks cannot both push (the claim is atomic)', async () => {
    const sql = createFakeSql();
    const notify = sent();
    const [a, b] = await Promise.all([alerts.runAlertTick({ sql, alerts: [event], notify, now: NOW }), alerts.runAlertTick({ sql, alerts: [event], notify, now: NOW })]);
    assert.equal(a.sent + b.sent, 1);
    assert.equal(notify.calls.length, 1);
  });

  it('not-configured and failed pushes release the claim, so the next tick retries (never marked sent when it was not)', async () => {
    const sql = createFakeSql();
    const notConfigured = await alerts.runAlertTick({ sql, alerts: [event], notify: async () => ({ result: 'not-configured' }), now: NOW });
    assert.equal(notConfigured.notConfigured, 1);
    assert.equal(sql.db.alerts.size, 0);
    const failed = await alerts.runAlertTick({ sql, alerts: [event], notify: async () => ({ result: 'failed', detail: 'boom' }), now: NOW });
    assert.equal(failed.failed, 1);
    assert.deepEqual(failed.errors, ['unapproved_merge: boom']);
    assert.equal(sql.db.alerts.size, 0);
    const notify = sent();
    assert.equal((await alerts.runAlertTick({ sql, alerts: [event], notify, now: NOW })).sent, 1);
  });

  it('a notifier that throws is counted failed and releases the claim', async () => {
    const sql = createFakeSql();
    const out = await alerts.runAlertTick({ sql, alerts: [event], notify: async () => { throw new Error('socket'); }, now: NOW });
    assert.equal(out.failed, 1);
    assert.equal(sql.db.alerts.size, 0);
  });
});

describe('POST /alerts/tick', () => {
  const run = (headers, deps) => guarded.alertsTick({ sql: deps.sql, headers: headersOf(headers), method: 'POST', path: '/api/admin/app/alerts/tick', rawBody: '', now: NOW, deps });
  const depsFor = (sql, env) => ({ env, sql, http2: fakeHttp2(), webBase: 'https://gluecron.test', loadSupportStore: () => null,
    stamp: { commit: 'b'.repeat(40) }, lastPullDeploy: { result: 'failed', at: '2026-10-22T17:00:00Z', reason: 'build error' },
    source: makeSource({ main: [{ sha: 'b'.repeat(40), date: NOW.toISOString() }], runs: [], merged: [] }) });

  it('needs Authorization: Bearer CRON_SECRET; no secret configured means nobody gets in', async () => {
    const sql = createFakeSql();
    assert.equal((await run({}, depsFor(sql, { CRON_SECRET: 's3cret-value' }))).status, 401);
    assert.equal((await run({ authorization: 'Bearer wrong-value!' }, depsFor(sql, { CRON_SECRET: 's3cret-value' }))).status, 401);
    assert.equal((await run({ authorization: 'Bearer s3cret-value' }, depsFor(sql, {}))).status, 401);
    assert.equal((await run({ authorization: 'Bearer ' }, depsFor(sql, { CRON_SECRET: '' }))).status, 401);
  });

  it('computes alerts, pushes each once, and says what it could not check', async () => {
    const sql = createFakeSql();
    await deviceWithPush(sql, TOKEN_A);
    const deps = depsFor(sql, { CRON_SECRET: 's3cret-value', ...ENV });
    const first = await run({ authorization: 'Bearer s3cret-value' }, deps);
    assert.equal(first.status, 200);
    assert.equal(first.body.sent, 1, 'deploy_failed');
    assert.ok(first.body.notChecked.some((n) => n.startsWith('ticket_opened: support-store not deployed')));
    const second = await run({ authorization: 'Bearer s3cret-value' }, deps);
    assert.equal(second.body.sent, 0);
    assert.equal(second.body.skipped, 1);
    assert.equal(deps.http2.log.requests.length, 1);
  });

  it('with APNs not configured it reports not-configured instead of sent', async () => {
    const sql = createFakeSql();
    await deviceWithPush(sql, TOKEN_A);
    const out = await run({ authorization: 'Bearer s3cret-value' }, depsFor(sql, { CRON_SECRET: 's3cret-value' }));
    assert.equal(out.body.sent, 0);
    assert.equal(out.body.notConfigured, 1);
  });
});

describe('POST /devices/apns', () => {
  it('stores the push token for the calling device; bad tokens and environments are 400', async () => {
    const sql = createFakeSql();
    const paired = await pairPhone(sql);
    const call = (body) => guarded.registerApns({ sql, headers: headersOf({ authorization: `Bearer ${paired.deviceToken}` }), method: 'POST', path: '/api/admin/app/devices/apns', rawBody: JSON.stringify(body), now: NOW, deps: {} });
    assert.deepEqual((await call({ token: TOKEN_A, environment: 'sandbox' })).body, { ok: true });
    assert.equal(sql.db.devices.get(paired.deviceId).apns_token, TOKEN_A);
    assert.equal((await call({ token: 'not hex!', environment: 'sandbox' })).status, 400);
    assert.equal((await call({ token: TOKEN_A, environment: 'mars' })).status, 400);
  });
});
