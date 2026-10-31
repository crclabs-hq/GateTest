'use strict';
/** GT-F.12 inbound support mail. Control pairs: flag off, auth, valid, malformed/oversize, store error. */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { handleInbound, MAX_TEXT_CHARS, MAX_RAW_BYTES } = require('../website/app/lib/support/inbound');

const SECRET = 'inbound-secret-for-tests';
const ON = { GATETEST_SUPPORT_INBOUND_ENABLED: '1', GATETEST_SUPPORT_INBOUND_SECRET: SECRET };
const GOOD = JSON.stringify({ from: 'Jane <jane@customer.example>', subject: 'Help', text: 'My scan failed' });
const bearer = `Bearer ${SECRET}`;

function harness(fail) {
  const h = { calls: [], getSql() {
    h.calls.push('getSql');
    return async (strings) => {
      h.calls.push(strings.join('?').replace(/\s+/g, ' ').trim());
      if (fail) throw new Error('db down with body secret');
      return [];
    };
  } };
  return h;
}
const run = (h, over = {}) => handleInbound({ rawBody: GOOD, authorization: bearer, env: ON, getSql: () => h.getSql(), ...over });

describe('support inbound mail', () => {
  it('flag off (unset, "0", " 1") -> 404 and no DB call, even with good auth', async () => {
    for (const flag of [undefined, '0', ' 1', 'true']) {
      const h = harness();
      const r = await run(h, { env: { ...ON, GATETEST_SUPPORT_INBOUND_ENABLED: flag } });
      assert.equal(r.status, 404);
      assert.deepEqual(h.calls, []);
    }
  });
  it('flag on, secret missing -> 503 not configured, no DB call', async () => {
    const h = harness();
    const r = await run(h, { env: { GATETEST_SUPPORT_INBOUND_ENABLED: '1' } });
    assert.equal(r.status, 503);
    assert.equal(r.body.error, 'not configured');
    assert.deepEqual(h.calls, []);
  });
  it('missing or wrong auth -> 401, no DB call', async () => {
    for (const over of [{ authorization: null }, { authorization: 'Bearer nope' }, { authorization: null, signature: 'sha256=00' }]) {
      const h = harness();
      assert.equal((await run(h, over)).status, 401);
      assert.deepEqual(h.calls, []);
    }
  });
  it('valid bearer creates a ticket for a person, with parameterised SQL', async () => {
    const h = harness();
    const r = await run(h);
    assert.equal(r.status, 201);
    assert.equal(r.body.handled, false);
    assert.match(r.body.ticket, /^sc_/);
    assert.ok(h.calls.some((c) => /INSERT INTO support_conversations/.test(c)));
    assert.ok(h.calls.some((c) => /INSERT INTO support_messages/.test(c)));
    assert.ok(!h.calls.some((c) => /My scan failed|jane@customer/.test(c)), 'values are parameters, never in the SQL text');
  });
  it('valid HMAC signature also works', async () => {
    const sig = 'sha256=' + crypto.createHmac('sha256', SECRET).update(GOOD).digest('hex');
    const r = await run(harness(), { authorization: null, signature: sig });
    assert.equal(r.status, 201);
  });
  it('malformed or oversize -> 400/413, no DB call', async () => {
    const bad = [
      ['{nope', 400],
      [JSON.stringify({ from: 'not-an-address', text: 'x' }), 400],
      [JSON.stringify({ from: 'a@b.example', text: '   ' }), 400],
      [JSON.stringify({ from: 'a@b.example', text: 'x'.repeat(MAX_TEXT_CHARS + 1) }), 400],
      [JSON.stringify({ from: 'a@b.example', text: 'x'.repeat(MAX_RAW_BYTES + 1) }), 413],
    ];
    for (const [rawBody, status] of bad) {
      const h = harness();
      assert.equal((await run(h, { rawBody })).status, status);
      assert.deepEqual(h.calls, []);
    }
  });
  it('store error -> 503 with a visible not-handled reason, and the error text is not echoed', async () => {
    const r = await run(harness(true));
    assert.equal(r.status, 503);
    assert.equal(r.body.handled, false);
    assert.match(r.body.reason, /NOT recorded/);
    assert.ok(!JSON.stringify(r.body).includes('body secret'));
  });
  it('the route checks the flag before reading the body, and never logs', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'website/app/api/support/inbound/route.ts'), 'utf8');
    assert.ok(src.indexOf('inboundEnabled') < src.indexOf('req.text()'));
    assert.ok(!/console\./.test(src));
  });
});
