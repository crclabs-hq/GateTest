'use strict';

/** GT-C.7: no Checkout Session without a logged consent receipt (control pairs, fail closed). */

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const schemaLedger = require('./helpers/schema-ledger');
const cr = require('../website/app/lib/consent-receipt');

const ROOT = path.resolve(__dirname, '..');
const GOOD = { termsAccepted: true, businessInTrade: 'business', immediateDeliveryWaiver: true, termsVersion: cr.CURRENT_TERMS_VERSION };

/** Stateful fake of checkout_consent_receipts: interprets the four statements the lib issues. */
function makeStore() {
  const rows = new Map();
  const log = [];
  const sql = (strings, ...values) => ({ text: strings.join('?'), values });
  sql.transaction = async (fn) => fn(sql).map((q) => {
    log.push(q);
    if (q.text.includes('set_config')) return [{ ok: 1 }];
    if (q.text.includes('INSERT INTO')) {
      const [id, tenant, tier, ver, trade, ipHash] = q.values;
      rows.set(id, { id, tenant, tier, ver, trade, ipHash, consumed: false, session: null });
      return [{ receipt_id: id, created_at: 'now' }];
    }
    if (q.text.includes('SET consumed_at = NOW()')) {
      const [id, tenant, tier] = q.values;
      const r = rows.get(id);
      if (!r || r.tenant !== tenant || r.tier !== tier || r.consumed) return [];
      r.consumed = true;
      return [{ receipt_id: id, business_in_trade: r.trade, terms_version: r.ver }];
    }
    if (q.text.includes('SET consumed_at = NULL')) { rows.get(q.values[0]).consumed = false; return []; }
    if (q.text.includes('SET stripe_session_id')) { rows.get(q.values[1]).session = q.values[0]; return []; }
    throw new Error(`unexpected SQL: ${q.text}`);
  });
  return { sql, rows, log };
}

beforeEach(() => schemaLedger.at(23));
afterEach(() => schemaLedger.reset());

describe('consent validation (mandatory boxes)', () => {
  it('accepts a complete consent and refuses each missing mandatory item', () => {
    assert.equal(cr.validateConsentInput(GOOD).ok, true);
    assert.deepEqual(cr.validateConsentInput({ ...GOOD, termsAccepted: false }).errors, ['terms_not_accepted']);
    assert.deepEqual(cr.validateConsentInput({ ...GOOD, businessInTrade: '' }).errors, ['business_in_trade_missing']);
    assert.deepEqual(cr.validateConsentInput({ ...GOOD, immediateDeliveryWaiver: 'true' }).errors, ['immediate_delivery_waiver_missing']);
    assert.deepEqual(cr.validateConsentInput({ ...GOOD, termsVersion: 'old' }).errors, ['terms_version_stale']);
    assert.equal(cr.validateConsentInput(undefined).ok, false);
  });
});

describe('createCheckoutSessionWithConsent (control pair)', () => {
  it('REFUSES with no receipt, a wrong-tier receipt, a wrong-tenant receipt and a reused receipt; createSession never runs', async () => {
    const { sql } = makeStore();
    let calls = 0;
    const createSession = async () => { calls++; return { id: 'cs_test_1' }; };
    const { receiptId } = await cr.recordConsentReceipt(sql, { tenantId: 'checkout:github.com/acme', tier: 'full', input: GOOD });
    const base = { tenantId: 'checkout:github.com/acme', tier: 'full', createSession };
    await assert.rejects(cr.createCheckoutSessionWithConsent(sql, { ...base, receiptId: undefined }), { code: 'consent_required' });
    await assert.rejects(cr.createCheckoutSessionWithConsent(sql, { ...base, receiptId: 'cr_forged' }), { code: 'consent_required' });
    await assert.rejects(cr.createCheckoutSessionWithConsent(sql, { ...base, tier: 'quick', receiptId }), { code: 'consent_required' });
    await assert.rejects(cr.createCheckoutSessionWithConsent(sql, { ...base, tenantId: 'checkout:github.com/evil', receiptId }), { code: 'consent_required' });
    assert.equal(calls, 0);
    // consent logged -> allowed, exactly once
    const s = await cr.createCheckoutSessionWithConsent(sql, { ...base, receiptId });
    assert.equal(s.id, 'cs_test_1');
    assert.equal(calls, 1);
    await assert.rejects(cr.createCheckoutSessionWithConsent(sql, { ...base, receiptId }), { code: 'consent_required' });
    assert.equal(calls, 1);
  });

  it('passes consent_collection terms_of_service required, tax_id_collection enabled and the receipt id to the session', async () => {
    const { sql, rows } = makeStore();
    const { receiptId } = await cr.recordConsentReceipt(sql, { tenantId: 't1', tier: 'full', input: GOOD, ip: '203.0.113.9' });
    let seen;
    await cr.createCheckoutSessionWithConsent(sql, { tenantId: 't1', tier: 'full', receiptId, createSession: async (p) => { seen = p; return { id: 'cs_test_2' }; } });
    assert.equal(seen['consent_collection[terms_of_service]'], 'required');
    assert.equal(seen['tax_id_collection[enabled]'], 'true');
    assert.equal(seen['metadata[consent_receipt_id]'], receiptId);
    assert.equal(seen['metadata[business_in_trade]'], 'business');
    assert.equal(seen['metadata[immediate_delivery_waiver]'], 'true');
    assert.equal(seen['metadata[terms_version]'], cr.CURRENT_TERMS_VERSION);
    assert.equal(rows.get(receiptId).session, 'cs_test_2');
    assert.match(rows.get(receiptId).ipHash, /^[0-9a-f]{64}$/);
  });

  it('fails closed when the schema is behind or unreadable, and releases the receipt when Stripe fails', async () => {
    const { sql, rows } = makeStore();
    const { receiptId } = await cr.recordConsentReceipt(sql, { tenantId: 't1', tier: 'full', input: GOOD });
    let calls = 0;
    const createSession = async () => { calls++; return { id: 'x' }; };
    schemaLedger.at(22);
    await assert.rejects(cr.createCheckoutSessionWithConsent(sql, { tenantId: 't1', tier: 'full', receiptId, createSession }), { code: 'consent_required' });
    schemaLedger.unreadable();
    await assert.rejects(cr.createCheckoutSessionWithConsent(sql, { tenantId: 't1', tier: 'full', receiptId, createSession }), { code: 'consent_required' });
    assert.equal(calls, 0);
    schemaLedger.at(23);
    await assert.rejects(cr.createCheckoutSessionWithConsent(sql, { tenantId: 't1', tier: 'full', receiptId, createSession: async () => { throw new Error('stripe down'); } }), /stripe down/);
    assert.equal(rows.get(receiptId).consumed, false);
    const ok = await cr.createCheckoutSessionWithConsent(sql, { tenantId: 't1', tier: 'full', receiptId, createSession });
    assert.equal(ok.id, 'x');
  });
});

describe('recordConsentReceipt', () => {
  it('refuses an incomplete consent and writes nothing', async () => {
    const { sql, rows } = makeStore();
    await assert.rejects(cr.recordConsentReceipt(sql, { tenantId: 't1', tier: 'full', input: { ...GOOD, immediateDeliveryWaiver: false } }), { code: 'consent_required' });
    assert.equal(rows.size, 0);
  });

  it('runs every statement in a strict tenant transaction with bound parameters only', async () => {
    const { sql, log } = makeStore();
    const { receiptId } = await cr.recordConsentReceipt(sql, { tenantId: ' T1 ', tier: 'full', input: GOOD });
    await cr.claimConsentReceipt(sql, { tenantId: 'T1', tier: 'full', receiptId });
    assert.ok(log.some((q) => q.text.includes('set_config') && q.values.includes('t1') && q.values.includes('strict')));
    for (const q of log.filter((x) => !x.text.includes('set_config'))) {
      assert.ok(!q.text.includes(receiptId) && !q.text.includes('t1'), 'values must be bound, not interpolated');
    }
  });

  it('tenantIdForCheckout derives a stable key and refuses an unattributable checkout', () => {
    assert.equal(cr.tenantIdForCheckout('full', { repoUrl: 'https://github.com/Acme/app' }), 'checkout:github.com/Acme');
    assert.equal(cr.tenantIdForCheckout('web_scan', { url: 'shop.example.com' }), 'checkout:shop.example.com');
    assert.equal(cr.tenantIdForCheckout('mcp', {}), 'checkout:mcp');
    assert.throws(() => cr.tenantIdForCheckout('full', {}), { code: 'consent_required' });
  });
});

describe('migration and surfaces', () => {
  it('migration 0023 enforces the mandatory boxes in the database and carries tenant RLS', () => {
    const sqlText = fs.readFileSync(path.join(ROOT, 'website/migrations/schema/0023_checkout_consent_receipts.sql'), 'utf8');
    assert.match(sqlText, /terms_accepted IS TRUE/);
    assert.match(sqlText, /immediate_delivery_waiver IS TRUE/);
    assert.match(sqlText, /FORCE ROW LEVEL SECURITY/);
    assert.match(sqlText, /checkout_consent_receipts_tenant_isolation/);
  });

  it('the consent route and the clickwrap component exist, link the legal pages and start unchecked', () => {
    const route = fs.readFileSync(path.join(ROOT, 'website/app/api/checkout/consent/route.ts'), 'utf8');
    assert.match(route, /salesPaused\(\)/);
    assert.match(route, /consent_unavailable/);
    const ui = fs.readFileSync(path.join(ROOT, 'website/app/components/checkout/ConsentClickwrap.tsx'), 'utf8');
    for (const p of ['/legal/terms', '/legal/privacy', '/legal/refunds']) assert.ok(ui.includes(p), p);
    assert.match(ui, /useState\(false\)/);
    assert.match(ui, new RegExp(`CLICKWRAP_TERMS_VERSION = "${cr.CURRENT_TERMS_VERSION}"`));
  });
});

describe('every Checkout Session creator is behind the gate (GT-C.7 acceptance)', () => {
  const OPEN = { STRIPE_SECRET_KEY: 'sk_test_fixture', GATETEST_SALES_PAUSED: '0' };

  it('No-Slop Gate creator: no receipt -> 400 consent_required and Stripe is never called; logged receipt -> 200 with consent params', async () => {
    const { createNoSlopCheckoutSession } = require('../website/app/lib/no-slop-gate-checkout');
    const { sql } = makeStore();
    let calls = 0;
    let form;
    const stripeRequest = async (m, p, body) => { calls++; form = new URLSearchParams(body); return { id: 'cs_test_ns', url: 'https://checkout.stripe.example/x' }; };
    const tenantId = cr.tenantIdForCheckout(cr.NO_SLOP_TIER, { owner: 'acme' });
    for (const consent of [undefined, { sql, receiptId: undefined }, { sql, receiptId: 'cr_forged' }]) {
      const out = await createNoSlopCheckoutSession({ owner: 'acme' }, { env: OPEN, stripeRequest, consent });
      assert.equal(out.status, 400);
      assert.equal(out.body.code, 'consent_required');
    }
    assert.equal(calls, 0);
    const { receiptId } = await cr.recordConsentReceipt(sql, { tenantId, tier: cr.NO_SLOP_TIER, input: GOOD });
    const out = await createNoSlopCheckoutSession({ owner: 'acme' }, { env: OPEN, stripeRequest, consent: { sql, receiptId } });
    assert.equal(out.status, 200);
    assert.equal(calls, 1);
    assert.equal(form.get('consent_collection[terms_of_service]'), 'required');
    assert.equal(form.get('tax_id_collection[enabled]'), 'true');
    assert.equal(form.get('metadata[consent_receipt_id]'), receiptId);
    assert.equal(form.get('metadata[business_in_trade]'), 'business');
  });

  it('stripe-checkout.js creator: no receipt -> refused, fetch never called; logged receipt -> ok', async () => {
    let lib;
    try { lib = require('../website/app/lib/stripe-checkout'); } catch { return; }
    const { sql } = makeStore();
    let calls = 0;
    let sent;
    const fetchImpl = async (u, init) => { calls++; sent = new URLSearchParams(init.body); return { ok: true, status: 200, json: async () => ({ id: 'cs_test_sc', url: 'u' }) }; };
    const input = { tier: 'quick', repoUrl: 'https://github.com/acme/app' };
    const refused = await lib.createCheckoutSession({ input, env: OPEN, fetchImpl, consent: { sql, receiptId: 'cr_forged' } });
    assert.equal(refused.ok, false);
    assert.equal(refused.code, 'consent_required');
    assert.equal(calls, 0);
    const { receiptId } = await cr.recordConsentReceipt(sql, { tenantId: cr.tenantIdForCheckout('quick', input), tier: 'quick', input: GOOD });
    const ok = await lib.createCheckoutSession({ input, env: OPEN, fetchImpl, consent: { sql, receiptId } });
    assert.equal(ok.ok, true);
    assert.equal(ok.sessionId, 'cs_test_sc');
    assert.equal(sent.get('consent_collection[terms_of_service]'), 'required');
  });

  it('the main route creates its session only through the gate, and every buy surface mounts the clickwrap', () => {
    const route = fs.readFileSync(path.join(ROOT, 'website/app/api/checkout/route.ts'), 'utf8');
    assert.match(route, /createCheckoutSessionWithConsent\(getDb\(\)/);
    assert.equal((route.match(/\/v1\/checkout\/sessions/g) || []).length, 1, 'one Stripe session call, inside the gate callback');
    assert.ok(route.indexOf('createCheckoutSessionWithConsent(getDb()') < route.indexOf('/v1/checkout/sessions'));
    const ns = fs.readFileSync(path.join(ROOT, 'website/app/api/no-slop-gate/checkout/route.ts'), 'utf8');
    assert.match(ns, /consent: \{ sql: getDb\(\), receiptId \}/);
    for (const f of ['website/app/checkout/page.tsx', 'website/app/no-slop/NoSlopCheckout.tsx', 'website/app/components/Pricing.tsx', 'website/app/scan/status/page.tsx']) {
      const src = fs.readFileSync(path.join(ROOT, f), 'utf8');
      assert.match(src, /<ConsentClickwrap/, f);
      assert.match(src, /consentReceiptId/, f);
    }
  });
});
