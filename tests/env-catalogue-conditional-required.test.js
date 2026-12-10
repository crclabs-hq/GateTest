'use strict';
/**
 * REQUIRED is conditional, from the one catalogue: the AI key is optional under
 * BYOK, the payment key is optional while sales are paused. Control pairs:
 * the opposite state makes each required again, so ready() stays honest.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert');
const { ready, catalogueEntries } = require('../website/app/lib/env-catalogue');

const real = {
  DATABASE_URL: 'postgres://app:s3cr3t-Zk81qpLm@db.internal:5432/gatetest',
  SESSION_SECRET: 'q8Zr1vK0pLmN4xW7cB2dF5gH9jT3yU6e',
  NEXT_PUBLIC_BASE_URL: 'https://gatetest.io',
};
const stripe = { STRIPE_SECRET_KEY: 'sk_live_' + 'a1b2c3d4e5f6g7h8i9j0K1L2' };
const ai = { ANTHROPIC_API_KEY: 'sk-ant-' + 'api03-Zx81qpLmN4xW7cB2dF5gH9jT3yU6eR0' };

function missing(env) { return ready(env).missing.map((m) => m.name).sort(); }

describe('conditional REQUIRED', () => {
  it('BYOK + sales paused: neither AI nor Stripe key is required, ready is true', () => {
    const env = { ...real, GATETEST_AI_MODE: 'byok', GATETEST_SALES_PAUSED: '1' };
    assert.deepStrictEqual(missing(env), []);
    assert.strictEqual(ready(env).ready, true);
  });
  it('control: not BYOK => the AI key is required again', () => {
    const env = { ...real, ...stripe, GATETEST_SALES_PAUSED: '1' };
    assert.deepStrictEqual(missing(env), ['ANTHROPIC_API_KEY']);
    assert.strictEqual(ready(env).ready, false);
  });
  it('control: sales open (GATETEST_SALES_PAUSED=0) => the Stripe key is required again', () => {
    const env = { ...real, ...ai, GATETEST_SALES_PAUSED: '0' };
    assert.deepStrictEqual(missing(env), ['STRIPE_SECRET_KEY']);
    assert.strictEqual(ready(env).ready, false);
  });
  it('sales open and a real key present => ready', () => {
    assert.strictEqual(ready({ ...real, ...ai, ...stripe, GATETEST_SALES_PAUSED: '0' }).ready, true);
  });
  it('exactly one REQUIRED entry is sales-gated (the payment key)', () => {
    const gated = catalogueEntries({ GATETEST_SALES_PAUSED: '1' }).filter((x) => x.tier === 'optional' && /sales are paused/.test(x.why));
    assert.strictEqual(gated.length, 1);
  });
  it('the paused Stripe entry is optional with its reason', () => {
    const e = catalogueEntries({ GATETEST_SALES_PAUSED: '1' }).find((x) => x.name === 'STRIPE_SECRET_KEY');
    assert.strictEqual(e.tier, 'optional');
    const o = catalogueEntries({ GATETEST_SALES_PAUSED: '0' }).find((x) => x.name === 'STRIPE_SECRET_KEY');
    assert.strictEqual(o.tier, 'required');
  });
});

describe('the admin payments probe', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const health = fs.readFileSync(path.join(__dirname, '..', 'website/app/api/admin/health/route.ts'), 'utf8');
  it('checkPayments reports Paused (not fail) before it looks for a key while sales are paused', () => {
    const body = health.slice(health.indexOf('async function checkPayments'));
    const paused = body.indexOf('salesPaused(env())');
    assert.ok(paused > 0 && paused < body.indexOf('is not set'), 'paused branch comes first');
    assert.match(body, /"warn", "Paused:/);
  });
});
