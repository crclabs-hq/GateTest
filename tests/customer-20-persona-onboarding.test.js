'use strict';
/**
 * Permanent 20-Persona End-to-End Customer Onboarding, Auth, Scan-Claim,
 * Checkout, Webhook & Entitlement Control-Pair Regression Suite.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const consentReceipt = require('../website/app/lib/consent-receipt.js');
const sigVerifier = require('../website/app/lib/stripe-signature.js');
const salesPause = require('../website/app/lib/sales-pause.js');
const paidSession = require('../website/app/lib/paid-session.js');
const repoUrlLib = require('../website/app/lib/repo-url.js');
const sessionGate = require('../website/app/lib/session-gate.js');

const HARNESS_URL = pathToFileURL(path.resolve(__dirname, '../scripts/ops/verify-20-customer-onboarding.mjs')).href;

describe('20-persona end-to-end customer onboarding & entitlement suite', () => {
  it('passes all 20 distinct customer personas across auth, 8 tiers, webhooks, races, claims & abuse', async () => {
    const { run20PersonaSuite } = await import(HARNESS_URL);
    const report = await run20PersonaSuite();
    assert.equal(report.totalPersonas, 20);
    assert.equal(report.passed, 20, `failing personas: ${JSON.stringify(report.personas.filter((p) => !p.passed))}`);
    assert.equal(report.failed, 0);
    assert.equal(report.allPassed, true);

    const byId = new Map(report.personas.map((p) => [p.id, p]));
    for (let n = 1; n <= 20; n += 1) {
      const id = `P${String(n).padStart(2, '0')}`;
      const p = byId.get(id);
      assert.ok(p, `missing persona ${id}`);
      assert.equal(p.passed, true, `${id} failed: ${JSON.stringify(p.checks.filter((c) => !c.passed))}`);
      assert.ok(p.checks.length > 0, `${id} must record concrete checks`);
    }
    const tiers = report.personas.slice(0, 8).map((p) => p.tier);
    assert.deepEqual(tiers, ['quick', 'full', 'scan_fix', 'nuclear', 'web_scan', 'wp_health', 'continuous', 'mcp']);
  });
});

describe('control-pair regression guards (real website/app/lib modules)', () => {
  it('consent-receipt tenantIdForCheckout accepts schemeless repo URLs and rejects unsafe schemes', () => {
    assert.equal(consentReceipt.tenantIdForCheckout('quick', { repoUrl: 'github.com/Acme/app' }), 'checkout:github.com/Acme');
    assert.equal(consentReceipt.tenantIdForCheckout('nuclear', { repoUrl: 'merjax.com/Acme/core' }), 'checkout:merjax.com/Acme');
    assert.equal(consentReceipt.tenantIdForCheckout('full', { repoUrl: 'https://github.com/Acme/app' }), 'checkout:github.com/Acme');
    for (const bad of ['javascript:alert(1)', '//evil.com/a/b', 'git@github.com:acme/app', 'not a url']) {
      assert.throws(() => consentReceipt.tenantIdForCheckout('full', { repoUrl: bad }), { code: 'consent_required' });
    }
  });

  it('Stripe HMAC signature verification passes valid headers and fails closed on forgery, expiry & missing secret', () => {
    const secret = 'whsec_control_pair_fixture';
    const nowMs = Date.parse('2026-12-15T12:00:00Z');
    const tSec = Math.floor(nowMs / 1000);
    const body = JSON.stringify({ id: 'evt_cp_1', type: 'checkout.session.completed' });
    const sign = (t, s) => `t=${t},v1=${crypto.createHmac('sha256', s).update(`${t}.${body}`).digest('hex')}`;
    assert.equal(sigVerifier.verifyStripeSignature(body, sign(tSec, secret), secret, { now: () => nowMs }).ok, true);
    assert.equal(sigVerifier.verifyStripeSignature(body, sign(tSec, 'whsec_wrong'), secret, { now: () => nowMs }).reason, 'no_match');
    assert.equal(sigVerifier.verifyStripeSignature(body, sign(tSec - 400, secret), secret, { now: () => nowMs }).reason, 'timestamp_outside_tolerance');
    assert.equal(sigVerifier.verifyStripeSignature(body, sign(tSec, secret), '', { now: () => nowMs }).reason, 'no_secret');
  });

  it('sales-pause fails closed unless GATETEST_SALES_PAUSED is exactly "0"', () => {
    assert.equal(salesPause.salesPaused({ GATETEST_SALES_PAUSED: '0' }), false);
    for (const env of [{}, { GATETEST_SALES_PAUSED: '1' }, { GATETEST_SALES_PAUSED: 'false' }, { GATETEST_SALES_PAUSED: '' }]) {
      assert.equal(salesPause.salesPaused(env), true);
    }
  });

  it('paid-session enforces payment, capability tier and canonical target binding', () => {
    const repo = 'https://github.com/acme/payments';
    assert.equal(paidSession.decidePaidSession({ capability: 'fix', session: { paid: true, tier: 'scan_fix', repoUrl: repo }, target: { repoUrl: repo } }).ok, true);
    assert.equal(paidSession.decidePaidSession({ capability: 'fix', session: { paid: false, tier: 'scan_fix', repoUrl: repo }, target: { repoUrl: repo } }).reason, 'not_paid');
    assert.equal(paidSession.decidePaidSession({ capability: 'fix', session: { paid: true, tier: 'quick', repoUrl: repo }, target: { repoUrl: repo } }).reason, 'tier_not_entitled');
    assert.equal(paidSession.decidePaidSession({ capability: 'fix', session: { paid: true, tier: 'scan_fix', repoUrl: repo }, target: { repoUrl: 'https://github.com/acme/other' } }).reason, 'target_mismatch');
  });

  it('safeNext and parseHostedRepoUrl allow legitimate inputs and reject spoofing / open redirects', () => {
    assert.equal(sessionGate.safeNext('/dashboard?tab=scans'), '/dashboard?tab=scans');
    for (const badNext of ['https://evil.com', '//evil.com', '/\\evil.com', '/login', '/api/checkout']) {
      assert.equal(sessionGate.safeNext(badNext), null);
    }
    assert.ok(repoUrlLib.parseHostedRepoUrl('https://github.com/acme/app'));
    assert.ok(repoUrlLib.parseHostedRepoUrl('https://merjax.com/acme/app'));
    for (const badRepo of ['https://evil.com/acme/app', 'https://github.com.evil.com/acme/app', 'https://u:p@github.com/acme/app']) {
      assert.equal(repoUrlLib.parseHostedRepoUrl(badRepo), null);
    }
  });
});
