'use strict';
/** GT-F.12 inbound support mail. Control pairs: flag off, auth, valid, malformed/oversize, store error. */
const { describe, it, beforeEach, afterEach } = require('node:test');
const ledger = require('./helpers/schema-ledger');

// The tables are created by the migration runner (ADR-003): the store only asks the ledger.
beforeEach(() => ledger.at(1));
afterEach(() => ledger.reset());
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { handleInbound, readBodyCapped, MAX_TEXT_CHARS, MAX_RAW_BYTES } = require('../website/app/lib/support/inbound');

const SECRET = 'inbound-secret-for-tests';
const ON = { GATETEST_SUPPORT_INBOUND_ENABLED: '1', GATETEST_SUPPORT_INBOUND_SECRET: SECRET };
const GOOD = JSON.stringify({ from: 'Jane <jane@customer.example>', subject: 'Help', text: 'My scan failed' });
const bearer = `Bearer ${SECRET}`;

const allow = () => ({ check: async () => ({ allowed: true }) });
const LIMITERS = { sender: allow(), global: allow() };

/** A fake sql: `dup` makes the insert conflict (a replay); `fail` throws on every statement. */
function harness(fail, dup) {
  const h = { calls: [], getSql() {
    h.calls.push('getSql');
    return async (strings) => {
      const text = strings.join('?').replace(/\s+/g, ' ').trim();
      h.calls.push(text);
      if (fail) throw new Error('db down with body secret');
      if (/RETURNING id/.test(text)) return dup ? [] : [{ id: 'sc_new' }];
      if (/^SELECT id FROM support_conversations/.test(text)) return [{ id: 'sc_prior' }];
      return [];
    };
  } };
  return h;
}
const run = (h, over = {}) => handleInbound({ rawBody: GOOD, authorization: bearer, env: ON, getSql: () => h.getSql(), limiters: LIMITERS, ...over });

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
    assert.ok(h.calls.some((c) => /INSERT INTO support_conversations/.test(c) && /ON CONFLICT/.test(c)));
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
  it('schema behind or ledger unreadable -> 503 NOT recorded and no statement (control: current files the ticket); the unique-ref index is baseline-owned', async () => {
    for (const arm of [() => ledger.at(0), () => ledger.unreadable()]) {
      arm();
      const h = harness();
      const r = await run(h);
      assert.equal(r.status, 503);
      assert.equal(r.body.handled, false);
      assert.match(r.body.reason, /NOT recorded/);
      assert.equal(r.body.error, 'SchemaNotCheckedError');
      assert.deepEqual(h.calls, ['getSql'], 'no statement of any kind is issued');
    }
    ledger.at(1);
    assert.equal((await run(harness())).status, 201);
    const src = fs.readFileSync(path.join(__dirname, '..', 'website', 'app', 'lib', 'support', 'inbound.js'), 'utf8');
    assert.doesNotMatch(src, /CREATE\s+(UNIQUE\s+)?(TABLE|INDEX)/i);
    const baseline = fs.readFileSync(path.join(__dirname, '..', 'website', 'migrations', 'schema', '0001_baseline.sql'), 'utf8').replace(/\s+/g, ' ');
    assert.match(baseline, /CREATE UNIQUE INDEX IF NOT EXISTS idx_support_inbound_ref ON support_conversations \(ticket_ref\) WHERE ticket_ref LIKE 'mail:%'/);
  });
  it('replay: an identical mail returns the existing ticket (200 duplicate) and adds no message; a first mail does add one', async () => {
    const first = harness();
    await run(first);
    assert.ok(first.calls.some((c) => /INSERT INTO support_messages/.test(c)));
    const h = harness(false, true);
    const r = await run(h);
    assert.equal(r.status, 200);
    assert.equal(r.body.duplicate, true);
    assert.equal(r.body.ticket, 'sc_prior');
    assert.ok(!h.calls.some((c) => /INSERT INTO support_messages/.test(c)));
  });
  it('rate limit: over the cap -> 429 with no DB; allowed -> 201; checked only after auth', async () => {
    const deny = { check: async () => ({ allowed: false, resetMs: 1000 }) };
    const h = harness();
    const r = await run(h, { limiters: { sender: deny, global: allow() } });
    assert.equal(r.status, 429);
    assert.deepEqual(h.calls, []);
    let checked = 0;
    const counting = { check: async () => { checked += 1; return { allowed: true }; } };
    const bad = await run(harness(), { authorization: 'Bearer nope', limiters: { sender: counting, global: counting } });
    assert.equal(bad.status, 401);
    assert.equal(checked, 0);
    assert.equal((await run(harness())).status, 201);
  });
  it('rate limiter store down (failedClosed or throws) -> 503 not handled, no DB, never open', async () => {
    const closed = { check: async () => ({ allowed: false, failedClosed: true }) };
    const boom = { check: async () => { throw new Error('x'); } };
    for (const lim of [{ sender: closed, global: allow() }, { sender: allow(), global: boom }]) {
      const h = harness();
      const r = await run(h, { limiters: lim });
      assert.equal(r.status, 503);
      assert.equal(r.body.handled, false);
      assert.deepEqual(h.calls, []);
    }
  });
  it('body cap: Content-Length over 64 KB -> tooLarge without reading; a streamed body without a length is cut at the cap; a small one reads', async () => {
    let pulled = false;
    const big = { headers: new Headers({ 'content-length': String(MAX_RAW_BYTES + 1) }), get body() { pulled = true; return null; } };
    assert.deepEqual(await readBodyCapped(big), { tooLarge: true });
    assert.equal(pulled, false);
    let sent = 0;
    const stream = new ReadableStream({ pull(c) { sent += 16384; c.enqueue(new Uint8Array(16384)); } });
    const streamed = { headers: new Headers(), body: stream };
    assert.deepEqual(await readBodyCapped(streamed), { tooLarge: true });
    assert.ok(sent <= MAX_RAW_BYTES + 3 * 16384, 'stopped reading near the cap');
    const ok = await readBodyCapped(new Request('http://x.example/', { method: 'POST', body: GOOD }));
    assert.equal(ok.text, GOOD);
  });
  it('the route reads the body only after the flag check, through the capped reader, and never logs', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'website/app/api/support/inbound/route.ts'), 'utf8');
    assert.ok(src.indexOf('inboundEnabled') < src.indexOf('readBodyCapped'));
    assert.ok(!/req\.text\(\)/.test(src));
    assert.ok(!/console\./.test(src));
  });
});
