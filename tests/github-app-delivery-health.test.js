'use strict';
/**
 * GitHub's delivery log as an admin readiness row. fetch is stubbed: no
 * network, no credential. Every state, and a control pair for each red rule.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { fetchGithubAppRaw, classifyGithubAppHealth, WEBHOOK_PATH } = require('../website/app/lib/github-app-delivery-health.js');
const { siteUrl } = require('../website/app/lib/site-url.js');

const NOW = Date.parse('2026-11-23T12:00:00Z');
const hoursAgo = (h) => new Date(NOW - h * 3600e3).toISOString();
const OURS = siteUrl() + WEBHOOK_PATH;
const ENV = { GATETEST_APP_ID: '1', GATETEST_PRIVATE_KEY: 'x' };
const del = (h, code = 200) => ({ status: code === 200 ? 'OK' : 'Invalid HTTP Response: ' + code, status_code: code, event: 'push', action: null, delivered_at: hoursAgo(h), payload: 'SECRET-BODY' });

function stub({ hookUrl = OURS, deliveries = [], installs = [{ id: 1 }], fail = null } = {}) {
  return async (url) => {
    if (fail) return { status: fail, json: async () => ({}) };
    const body = url.includes('/app/hook/config') ? { url: hookUrl, content_type: 'json', secret: '********' }
      : url.includes('/app/hook/deliveries') ? deliveries : installs;
    return { status: 200, json: async () => body };
  };
}
const judge = async (opts, ctx = {}) =>
  classifyGithubAppHealth(await fetchGithubAppRaw({ env: ENV, fetchImpl: stub(opts), signJwt: () => 'jwt' }), { nowMs: NOW, env: {}, lastAcceptedAt: hoursAgo(1), ...ctx });

describe('GitHub App delivery health', () => {
  it('healthy: recent 2xx deliveries, our host, an installation -> green', async () => {
    const r = await judge({ deliveries: [del(1), del(5)] });
    assert.equal(r.verdict, 'green');
    assert.equal(r.facts.hookIsOurs, true);
    assert.equal(r.facts.statusClasses['2xx'], 2);
  });
  it('no installations -> green with the note, even with no deliveries (control for the stale rule)', async () => {
    const r = await judge({ installs: [], deliveries: [], }, { lastAcceptedAt: null });
    assert.equal(r.verdict, 'green');
    assert.match(r.facts.note, /no installations/);
  });
  it('stale: installed but the newest delivery is 72 h old -> red; the same age with no installation stays green', async () => {
    const stale = await judge({ deliveries: [del(72)] }, { lastAcceptedAt: hoursAgo(72) });
    assert.equal(stale.verdict, 'red');
    assert.match(stale.reasons[0], /older than 48 h/);
    assert.equal((await judge({ installs: [], deliveries: [del(72)] }, { lastAcceptedAt: hoursAgo(72) })).verdict, 'green');
  });
  it('the age limit comes from GATETEST_GITHUB_DELIVERY_MAX_AGE_HOURS', async () => {
    const raw = await fetchGithubAppRaw({ env: ENV, fetchImpl: stub({ deliveries: [del(72)] }), signJwt: () => 'j' });
    const r = classifyGithubAppHealth(raw, { nowMs: NOW, env: { GATETEST_GITHUB_DELIVERY_MAX_AGE_HOURS: '100' }, lastAcceptedAt: hoursAgo(72) });
    assert.equal(r.verdict, 'green');
  });
  it('401s: red with the count and the secret hint; one 500 among 2xx is red without the hint', async () => {
    const r = await judge({ deliveries: [del(1, 401), del(2, 401), del(3)] });
    assert.equal(r.verdict, 'red');
    assert.match(r.reasons[0], /GitHub is delivering but our endpoint rejects it: 401 \(2 of last 3\)/);
    assert.match(r.reasons[0], /the webhook secret in GitHub and GITHUB_WEBHOOK_SECRET differ/);
    assert.deepEqual(r.facts.newestFailure, { event: 'push', statusCode: 401 });
    const five = await judge({ deliveries: [del(1), del(2, 500)] });
    assert.equal(five.verdict, 'red');
    assert.doesNotMatch(five.reasons[0], /GITHUB_WEBHOOK_SECRET/);
  });
  it('only failures older than the last 20 deliveries are not counted (control)', async () => {
    const d = [...Array.from({ length: 20 }, (_, i) => del(1 + i * 0.1)), del(30, 401)];
    assert.equal((await judge({ deliveries: d })).verdict, 'green');
  });
  it('wrong host -> red; wrong path -> red; our URL -> green', async () => {
    const host = await judge({ hookUrl: 'https://old.example.test/api/webhook', deliveries: [del(1)] });
    assert.equal(host.verdict, 'red');
    assert.match(host.reasons[0], /old\.example\.test/);
    const p = await judge({ hookUrl: siteUrl() + '/hooks', deliveries: [del(1)] });
    assert.match(p.reasons[0], /path is not \/api\/webhook/);
  });
  it('sending but not accepted: GitHub delivered an hour ago, our last accepted push is 72 h old -> red; recent accepted -> green', async () => {
    const r = await judge({ deliveries: [del(1)] }, { lastAcceptedAt: hoursAgo(72) });
    assert.equal(r.verdict, 'red');
    assert.match(r.reasons.join(), /our last accepted push is older/);
    assert.equal((await judge({ deliveries: [del(1)] }, { lastAcceptedAt: null })).verdict, 'red');
  });
  it('missing credentials -> not checked with the reason, and no request is made', async () => {
    let calls = 0;
    const r = await fetchGithubAppRaw({ env: {}, fetchImpl: async () => { calls++; }, signJwt: () => 'j' });
    assert.equal(r.state, 'not-checked');
    assert.match(r.reason, /GATETEST_APP_ID/);
    assert.equal(calls, 0);
  });
  it('a failing GitHub call or a signer error -> not checked, never green', async () => {
    const r = classifyGithubAppHealth(await fetchGithubAppRaw({ env: ENV, fetchImpl: stub({ fail: 401 }), signJwt: () => 'j' }), { nowMs: NOW });
    assert.equal(r.state, 'not-checked');
    assert.match(r.reason, /answered 401/);
    const bad = await fetchGithubAppRaw({ env: ENV, fetchImpl: stub(), signJwt: () => { throw new Error('bad key'); } });
    assert.equal(bad.state, 'not-checked');
  });
  it('sends only a Bearer JWT, GET only, and carries no payload or secret into the output', async () => {
    const seen = [];
    const base = stub({ deliveries: [del(1)] });
    const raw = await fetchGithubAppRaw({ env: ENV, signJwt: () => 'jwt', fetchImpl: async (u, init) => { seen.push({ u, init }); return base(u); } });
    assert.ok(seen.length === 3 && seen.every((s) => s.init.method === 'GET' && s.init.headers.Authorization === 'Bearer jwt'));
    assert.ok(seen.every((s) => s.u.startsWith('https://api.github.com/app/')));
    assert.doesNotMatch(JSON.stringify(classifyGithubAppHealth(raw, { nowMs: NOW, env: {} })), /SECRET-BODY|\*\*\*\*/);
  });
  it('the webhook path is a real route', () => {
    assert.ok(fs.existsSync(path.join(__dirname, '..', 'website/app' + WEBHOOK_PATH.replace(/^\/(?=api)/, '/') , 'route.ts')));
  });
});
