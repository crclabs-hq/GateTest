'use strict';
// Stripe webhook signature: timestamp tolerance, rotation, fail-closed parsing.
// Control pair throughout: the fresh, well-formed signature is accepted; each defect is refused.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { verifyStripeSignature } = require('../website/app/lib/stripe-signature');

const SECRET = 'whsec_fixture_new';
const OLD = 'whsec_fixture_old';
const NOW = 1_800_000_000_000; // ms, injected clock
const clock = { now: () => NOW };
const body = '{"id":"evt_1","type":"x"}';
const mac = (secret, t, payload = body) => crypto.createHmac('sha256', secret).update(`${t}.${payload}`).digest('hex');
const hdr = (t, ...sigs) => `t=${t},${sigs.map((s) => `v1=${s}`).join(',')}`;
const T = NOW / 1000;

describe('verifyStripeSignature', () => {
  it('accepts a fresh valid signature', () => {
    assert.deepEqual(verifyStripeSignature(body, hdr(T, mac(SECRET, T)), SECRET, clock), { ok: true });
  });
  it('accepts at the edge of tolerance, rejects past it (past and future)', () => {
    for (const d of [-300, 300]) assert.equal(verifyStripeSignature(body, hdr(T + d, mac(SECRET, T + d)), SECRET, clock).ok, true);
    for (const d of [-301, 301, -86400]) {
      const r = verifyStripeSignature(body, hdr(T + d, mac(SECRET, T + d)), SECRET, clock);
      assert.equal(r.ok, false);
      assert.equal(r.reason, 'timestamp_outside_tolerance');
    }
  });
  it('rejects a tampered body and a wrong secret', () => {
    assert.equal(verifyStripeSignature(body + ' ', hdr(T, mac(SECRET, T)), SECRET, clock).reason, 'no_match');
    assert.equal(verifyStripeSignature(body, hdr(T, mac('other', T)), SECRET, clock).reason, 'no_match');
  });
  it('accepts a two-signature header when either signature matches, and either configured secret', () => {
    const both = hdr(T, mac(OLD, T), mac(SECRET, T));
    assert.equal(verifyStripeSignature(body, both, SECRET, clock).ok, true);
    assert.equal(verifyStripeSignature(body, both, OLD, clock).ok, true);
    assert.equal(verifyStripeSignature(body, hdr(T, mac(OLD, T)), `${SECRET},${OLD}`, clock).ok, true);
    assert.equal(verifyStripeSignature(body, hdr(T, mac(OLD, T), mac(OLD, T)), SECRET, clock).ok, false, 'control: neither signature is for the configured secret');
  });
  it('fails closed on every parse problem', () => {
    const good = mac(SECRET, T);
    assert.equal(verifyStripeSignature(body, hdr(T, good), '', clock).reason, 'no_secret');
    assert.equal(verifyStripeSignature(body, '', SECRET, clock).reason, 'no_header');
    assert.equal(verifyStripeSignature(body, `v1=${good}`, SECRET, clock).reason, 'bad_timestamp');
    assert.equal(verifyStripeSignature(body, `t=abc,v1=${good}`, SECRET, clock).reason, 'bad_timestamp');
    assert.equal(verifyStripeSignature(body, `t=${T},t=${T},v1=${good}`, SECRET, clock).reason, 'bad_timestamp');
    assert.equal(verifyStripeSignature(body, `t=${T}`, SECRET, clock).reason, 'no_signature');
    assert.equal(verifyStripeSignature(body, `t=${T},v1=zz`, SECRET, clock).reason, 'no_signature');
    assert.equal(verifyStripeSignature(body, `t=${T},v1=${good.slice(2)}`, SECRET, clock).reason, 'no_signature');
  });
});
