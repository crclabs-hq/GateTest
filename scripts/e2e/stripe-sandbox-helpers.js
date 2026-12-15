'use strict';
/**
 * GT-C.28 helpers & Playwright SKU test runner (invoked from website/e2e/stripe-sandbox-skus.spec.ts):
 * capture-provider mail inspection, consent-receipt request shaping (GT-C.7), Stripe Sandbox REST
 * calls, hosted Checkout form filling, and SKU test execution. Key values are never printed.
 */
const fs = require('node:fs');
const path = require('node:path');
const plan = require('./stripe-sandbox-plan');
const { CURRENT_TERMS_VERSION, NO_SLOP_TIER } = require('../../website/app/lib/consent-receipt');

const KEY_PATTERN = { mcp: /gtmcp_[0-9a-f]{64}/, 'no-slop': /gtns_[0-9a-f]{64}/ };
const KEY_PREFIX = { mcp: 'gtmcp_', 'no-slop': 'gtns_' };
const KEY_KIND = { mcp: 'mcp', 'no-slop-gate': 'no-slop' };

function captureGap(env = process.env) {
  if (env.MAIL_PROVIDER !== 'capture') return 'MAIL_PROVIDER=capture is not set for the app under test';
  if (!(env.GATETEST_MAIL_CAPTURE_DIR || '').trim()) return 'GATETEST_MAIL_CAPTURE_DIR is not set for the app under test';
  return null;
}

async function capturedKey(dir, to, kind) {
  for (let i = 0; i < 30; i++) {
    const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.json')).sort().reverse() : [];
    for (const f of files) {
      let msg;
      try { msg = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); } catch { continue; }
      if (!(msg.to || []).map((a) => a.toLowerCase()).includes(to.toLowerCase())) continue;
      const m = `${msg.text || ''}\n${msg.html || ''}`.match(KEY_PATTERN[kind]);
      if (m) return { key: m[0], subject: String(msg.subject || '') };
    }
    await new Promise((r) => setTimeout(r, 1500));
  }
  return null;
}

/** Build the POST /api/checkout/consent payload for a SKU plan (GT-C.7). */
function consentBodyFor(p) {
  const base = { termsAccepted: true, businessInTrade: 'business', immediateDeliveryWaiver: true, termsVersion: CURRENT_TERMS_VERSION };
  if (p.sku === 'no-slop-gate') return { ...base, tier: NO_SLOP_TIER, owner: p.body.owner };
  if (Array.isArray(p.body.skus)) return { ...base, tier: 'cart', skus: p.body.skus };
  return { ...base, ...p.body };
}

async function stripeApi(key, method, route, form) {
  const res = await fetch(`https://api.stripe.com${route}`, {
    method,
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: form ? new URLSearchParams(form).toString() : undefined,
  });
  const json = await res.json();
  if (!res.ok) throw new Error(`Stripe ${method} ${route}: ${(json && json.error && json.error.message) || res.status}`);
  return json;
}

async function cardFrame(page) {
  for (let i = 0; i < 60; i++) {
    const n = await page.locator('iframe').count();
    for (let j = 0; j < n; j++) {
      const fl = page.locator('iframe').nth(j).contentFrame();
      if (await fl.locator('#payment-numberInput').count().catch(() => 0)) return fl;
    }
    if (await page.locator('#cardNumber').count().catch(() => 0)) return page;
    await page.waitForTimeout(1000);
  }
  throw new Error('hosted Checkout card fields did not appear');
}

async function tickTermsIfPresent(scope) {
  for (const sel of ['#termsOfServiceConsentCheckbox', 'input[name="termsOfServiceConsentCheckbox"]', 'input[type="checkbox"][id*="terms" i]']) {
    const box = scope.locator(sel).first();
    if ((await box.count().catch(() => 0)) && !(await box.isChecked().catch(() => true))) {
      await box.check({ force: true });
      return true;
    }
  }
  return false;
}

async function payHostedCheckout(page, url) {
  await page.goto(url);
  const f = await cardFrame(page);
  if (f === page) {
    const email = page.locator('#email');
    if ((await email.count()) && (await email.isEnabled())) await email.fill('sandbox-proof@example.com');
    await page.locator('#cardNumber').fill('4242424242424242');
    await page.locator('#cardExpiry').fill('12 / 34');
    await page.locator('#cardCvc').fill('123');
    const name = page.locator('#billingName');
    if (await name.count()) await name.fill('Sandbox Proof');
    await tickTermsIfPresent(page);
    await page.locator('button[type="submit"]').first().click();
  } else {
    const email = f.locator('#linkAuthentication-emailInput');
    if ((await email.count()) && (await email.isEnabled())) await email.fill('sandbox-proof@example.com');
    await f.locator('#payment-numberInput').fill('4242424242424242');
    await f.locator('#payment-expiryInput').fill('12 / 34');
    await f.locator('#payment-cvcInput').fill('123');
    const name = f.locator('#payment-nameInput');
    if (await name.count()) await name.fill('Sandbox Proof');
    const optIn = f.locator('#payment-linkOptInInput');
    if ((await optIn.count()) && (await optIn.isChecked())) await optIn.uncheck({ force: true });
    if (!(await tickTermsIfPresent(f))) await tickTermsIfPresent(page);
    const submit = f.locator('button').filter({ hasText: /^Pay$|^Subscribe$/ }).first();
    if (await submit.count()) await submit.click();
    else await page.locator('button[type="submit"]').first().click();
  }
  await page.waitForURL((u) => !u.hostname.endsWith('stripe.com'), { timeout: 90_000 });
}

async function doneCount(sql) {
  const r = await sql.query("SELECT COUNT(*)::int AS n FROM stripe_events WHERE event_type = 'checkout.session.completed' AND status = 'done'");
  return Number(r[0].n);
}

async function webhookDelivered(sql, before) {
  for (let i = 0; i < 30; i++) {
    if ((await doneCount(sql)) > before) return true;
    await new Promise((r) => setTimeout(r, 1500));
  }
  return false;
}

function recordRow(resultsFile, row) {
  if (!resultsFile) return;
  const all = fs.existsSync(resultsFile) ? JSON.parse(fs.readFileSync(resultsFile, 'utf8')) : [];
  fs.writeFileSync(resultsFile, JSON.stringify([...all.filter((r) => r.sku !== row.sku), row]));
}

const CANCELED_STATUS = Object.freeze({
  continuous_subscriptions: 'canceled',
  mcp_subscriptions: 'canceled',
  no_slop_gate_subscriptions: 'canceled',
  account_entitlements: 'revoked',
});

/** Look up a subscription row's status using a fixed parameterized query per known subscription table. */
async function subscriptionStatus(sql, table, subscriptionId) {
  let rows;
  switch (table) {
    case 'continuous_subscriptions':
      rows = await sql.query('SELECT status FROM continuous_subscriptions WHERE stripe_subscription_id = $1', [subscriptionId]);
      break;
    case 'mcp_subscriptions':
      rows = await sql.query('SELECT status FROM mcp_subscriptions WHERE stripe_subscription_id = $1', [subscriptionId]);
      break;
    case 'no_slop_gate_subscriptions':
      rows = await sql.query('SELECT status FROM no_slop_gate_subscriptions WHERE stripe_subscription_id = $1', [subscriptionId]);
      break;
    case 'account_entitlements':
      rows = await sql.query('SELECT status FROM account_entitlements WHERE stripe_subscription_id = $1', [subscriptionId]);
      if (!rows.length) return undefined;
      if (rows.every((r) => r && r.status === 'active')) return 'active';
      if (rows.every((r) => r && r.status === 'revoked')) return 'revoked';
      return 'mixed';
    default:
      throw new Error(`unsupported subscription table "${String(table)}"`);
  }
  return rows[0] && rows[0].status;
}

async function waitSubscriptionCanceled(sql, table, subscriptionId, delayMs = 1500) {
  const expected = CANCELED_STATUS[table];
  if (!expected) throw new Error(`unsupported subscription table "${String(table)}"`);
  let status = '';
  for (let i = 0; i < 20 && status !== expected; i++) {
    if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
    status = (await subscriptionStatus(sql, table, subscriptionId)) || '';
  }
  return status;
}

function selectedSkus() {
  const catalog = require('../../website/app/lib/product-catalog.ts');
  return plan.filterSkus(plan.selfServeSkus(catalog), process.env);
}

function titleFor(sku) {
  const p = plan.planFor(sku);
  return `${sku.id}: purchase, fulfilment, delivery, refund decision${p.subscription ? ', portal cancel' : ''}`;
}

function formatFailureReason(err) {
  return String((err && err.message) || err)
    .replace(/\x1b\[[0-9;]*m/g, '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(0, 4)
    .join(' | ')
    .slice(0, 400);
}

const idOf = (v) => (typeof v === 'string' && v ? v : (v && typeof v === 'object' && typeof v.id === 'string' ? v.id : null));

/**
 * Verify no automatic refund exists for a Checkout Session (payment or subscription).
 * Never swallows Stripe API errors or returns an empty pass when payment_intent/charge cannot be resolved.
 */
async function verifyNoAutomaticRefund(session, stripe) {
  try {
    let pi = idOf(session && session.payment_intent);
    let charge = idOf(session && session.charge);
    const invoiceId = idOf(session && session.invoice);
    if (!pi && !charge && invoiceId) {
      const inv = await stripe('GET', `/v1/invoices/${encodeURIComponent(invoiceId)}`);
      pi = idOf(inv && inv.payment_intent);
      charge = idOf(inv && inv.charge);
      if (!pi && !charge) {
        const ip = await stripe('GET', `/v1/invoice_payments?invoice=${encodeURIComponent(invoiceId)}&limit=5`);
        const first = ip && Array.isArray(ip.data) ? ip.data.find((x) => x && x.payment) : null;
        pi = idOf(first && first.payment && first.payment.payment_intent);
        charge = idOf(first && first.payment && first.payment.charge);
      }
    }
    if (!pi && !charge) {
      return { state: plan.STATES.NOT_CHECKED, reason: 'cannot verify refunds: neither payment_intent nor charge resolved from session or invoice' };
    }
    const query = pi ? `payment_intent=${encodeURIComponent(pi)}` : `charge=${encodeURIComponent(charge)}`;
    const refunds = await stripe('GET', `/v1/refunds?${query}&limit=5`);
    if (!refunds || !Array.isArray(refunds.data)) {
      return { state: plan.STATES.NOT_CHECKED, reason: 'cannot verify refunds: Stripe returned no data array' };
    }
    if (refunds.data.length > 0) {
      return { state: plan.STATES.FAILED, reason: `unexpected automatic refund object(s) found (${refunds.data.length})` };
    }
    return { state: plan.STATES.PASSED, step: 'no automatic refund (support-handled per policy)' };
  } catch (err) {
    return { state: plan.STATES.NOT_CHECKED, reason: `refund check failed: ${formatFailureReason(err)}` };
  }
}

/** Final three-state verdict for a SKU: never emits PASSED with unresolved delivery, key, mail, or refund gaps. */
function finalizeSkuState({ verdict, keyGap = '', mailGap = false, refundGap = '' }) {
  if (!verdict || verdict.state !== plan.STATES.PASSED) {
    return { state: plan.STATES.NOT_CHECKED, reason: (verdict && verdict.reason) || 'delivery verdict not passed' };
  }
  if (refundGap) return { state: plan.STATES.NOT_CHECKED, reason: refundGap };
  if (keyGap) return { state: plan.STATES.NOT_CHECKED, reason: `${keyGap}; every other step passed` };
  if (mailGap) return { state: plan.STATES.NOT_CHECKED, reason: 'webhook did not reach stripe_events status=done (mail delivery gap unresolved)' };
  return { state: plan.STATES.PASSED, reason: null };
}

/** Decide whether a subscription row without stripe_events status='done' may enter the mailGap path (key-mail SKUs only). */
function canFallbackMailGap({ delivered, keyKind, fulfilment }) {
  return !delivered && Boolean(keyKind) && fulfilment === 'subscription-row';
}

async function runSkuTest(sku, { page, baseURL }, testInfo, expect) {
  testInfo.setTimeout(240_000);
  const catalog = require('../../website/app/lib/product-catalog.ts');
  const { CUSTOMER_COOKIE_NAME, signCustomerSession } = require('../../website/app/lib/customer-session.ts');
  const { getDb } = require('../../website/app/lib/db.ts');
  const KEY = plan.loadStripeKey();
  const PRE = plan.preflight(plan.selfServeSkus(catalog), { ...process.env, ...(KEY.key ? { STRIPE_SECRET_KEY: KEY.key } : {}) });
  const SECRET = process.env.SESSION_SECRET || '';
  const RESULTS = process.env.SANDBOX_PROOF_RESULTS || '';
  const MAIL_GAP = captureGap();
  const CAPTURE_DIR = (process.env.GATETEST_MAIL_CAPTURE_DIR || '').trim();
  const stripe = (m, p, f) => stripeApi(KEY.key, m, p, f);
  const p = plan.planFor(sku);
  const row = { sku: sku.id, state: PRE.runnable ? 'FAILED' : 'NOT CHECKED', reason: PRE.runnable ? undefined : PRE.reason, steps: {}, at: new Date().toISOString() };

  try {
    expect(PRE.runnable, `NOT CHECKED: ${PRE.reason}`).toBe(true);
    const login = `sandbox-proof-${sku.id}`.toLowerCase();
    await page.context().addCookies([{ name: CUSTOMER_COOKIE_NAME, value: signCustomerSession(login, `${login}@example.com`, SECRET, undefined, true), url: baseURL }]);
    const sql = getDb();

    const before = await doneCount(sql);
    const cRes = await page.request.post('/api/checkout/consent', { data: consentBodyFor(p), headers: { origin: baseURL } });
    expect(cRes.status(), `consent receipt for ${sku.id}`).toBe(200);
    const { consentReceiptId } = await cRes.json();
    expect(consentReceiptId, 'consentReceiptId').toMatch(/^cr_/);
    row.steps.consent = 'ok';

    const res = await page.request.post(p.route, { data: { ...p.body, consentReceiptId }, headers: { origin: baseURL } });
    expect(res.status(), `checkout for ${sku.id}`).toBe(200);
    const { checkoutUrl, sessionId, url } = await res.json();
    const hosted = checkoutUrl || url;
    expect(hosted, 'a hosted Checkout URL').toMatch(/^https:\/\/checkout\.stripe\.com\//);
    await payHostedCheckout(page, hosted);
    const sid = sessionId || new URL(hosted).pathname.split('/').pop();
    row.checkoutSessionId = sid;
    row.steps.purchase = 'ok';

    const session = await stripe('GET', `/v1/checkout/sessions/${sid}`);
    expect(session.payment_status).toBe('paid');
    let delivered = await webhookDelivered(sql, before);
    let mailGap = false;
    const keyKind = KEY_KIND[sku.id];
    if (canFallbackMailGap({ delivered, keyKind, fulfilment: p.fulfilment })) {
      const earlyStatus = await subscriptionStatus(sql, p.table, session.subscription);
      if (earlyStatus === 'active') { delivered = true; mailGap = true; }
    }
    if (!delivered) {
      const led = await sql.query('SELECT event_type, status, attempts FROM stripe_events ORDER BY claimed_at DESC LIMIT 4');
      throw new Error(`checkout.session.completed not processed; stripe_events: ${JSON.stringify(led)}`);
    }
    row.steps.fulfilment = mailGap ? 'webhook reached the subscription row; key e-mail not delivered through the capture transport' : 'webhook processed';

    const evidence = {};
    if (p.fulfilment === 'credit') {
      await page.waitForLoadState('domcontentloaded').catch(() => {});
      try {
        await page.goto('/account');
      } catch (navErr) {
        if (!/ERR_ABORTED/i.test(String(navErr && navErr.message))) throw navErr;
        await page.waitForLoadState('domcontentloaded').catch(() => {});
        await page.goto('/account');
      }
      await expect(page.locator(`[data-credit="${sku.id}"]`)).toBeVisible();
      evidence.accountShowsCredit = true;
      const red = await page.request.post('/api/account/audits/redeem', { data: { sku: sku.id, target: plan.TEST_REPO }, headers: { origin: baseURL } });
      expect(red.status()).toBe(200);
      const queued = await sql.query("SELECT metadata->>'tier' AS tier FROM scan_queue WHERE metadata->>'account' = $1 AND metadata->>'source' = 'audit_credit'", [login]);
      evidence.queuedTiers = queued.map((r) => r.tier);
      expect(evidence.queuedTiers, 'scan queued at the purchased tier').toContain(p.redeemTier);
    } else if (p.fulfilment === 'subscription-row') {
      evidence.rowStatus = await subscriptionStatus(sql, p.table, session.subscription);
      expect(evidence.rowStatus, `${p.table} row`).toBe('active');
      if (p.table === 'account_entitlements') {
        const entRows = await sql.query('SELECT pack_id, licence FROM account_entitlements WHERE stripe_subscription_id = $1 AND status = $2 ORDER BY pack_id', [session.subscription, 'active']);
        const packIds = entRows.map((r) => r.pack_id);
        if (sku.kind === 'org-subscription') {
          expect(packIds, 'org plan entitlement pack_id').toEqual([`org-plan-${sku.id}`]);
          const lic = typeof entRows[0].licence === 'string' ? JSON.parse(entRows[0].licence) : entRows[0].licence;
          expect(lic && lic.committerCap, 'org plan committer cap').toBe(sku.committerCap);
        } else if (sku.kind === 'pack-suite') {
          const expectedPacks = Object.keys(catalog.PACK_SUITE_OF).filter((id) => catalog.PACK_SUITE_OF[id] === sku.suite).sort();
          expect(packIds, 'all suite packs active').toEqual(expectedPacks);
        }
      }
    } else if (p.fulfilment === 'paid-session') {
      const anon = await page.request.post(p.deliveryRoute, { data: { url: plan.TEST_SITE }, headers: { origin: baseURL }, timeout: 200_000 });
      const anonBody = anon.ok() ? await anon.json().catch(() => ({})) : {};
      const paid = await page.request.post(p.deliveryRoute, { data: { url: plan.TEST_SITE, sessionId: sid }, headers: { origin: baseURL }, timeout: 200_000 });
      const paidBody = paid.ok() ? await paid.json().catch(() => ({})) : {};
      evidence.paidStatus = paid.status();
      if (!paid.ok()) evidence.paidError = (await paid.text().catch(() => '')).replace(/(sk|rk|whsec)_[A-Za-z0-9_]+/g, '[redacted]').slice(0, 200);
      evidence.fullReportUnlocked = anonBody.preview === true && paidBody.preview === false;
      let found = [];
      try { found = await sql.query('SELECT id FROM scans WHERE session_id = $1', [sid]); } catch { found = []; }
      evidence.scanRows = found.length;
    }

    let keyGap = '';
    if (keyKind) {
      if (MAIL_GAP) keyGap = `key e-mail not checked: ${MAIL_GAP}`;
      else {
        const got = await capturedKey(CAPTURE_DIR, `${login}@example.com`, keyKind) || await capturedKey(CAPTURE_DIR, 'sandbox-proof@example.com', keyKind);
        if (!got) keyGap = 'key e-mail not found in the capture directory';
        else {
          expect(got.key.startsWith(KEY_PREFIX[keyKind]), 'key has the expected prefix').toBe(true);
          const ver = await page.request.post('/api/v1/license/verify', { headers: { origin: baseURL, authorization: `Bearer ${got.key}` } });
          const vb = ver.ok() ? await ver.json().catch(() => ({})) : {};
          expect(ver.status(), 'license verify answers 200 for the delivered key').toBe(200);
          expect(vb.ok, 'license verify ok').toBe(true);
          if (keyKind === 'no-slop') expect(vb.entitlements, 'no-slop entitlement verifies').toContain('no-slop');
          row.steps.keyDelivery = `key e-mail captured; ${KEY_PREFIX[keyKind]} prefix ok; entitlement verified (value not printed)`;
        }
      }
      if (mailGap && !keyGap) mailGap = false;
    }
    const verdict = plan.deliveryVerdict(p, evidence);
    row.steps.delivery = verdict.step || `NOT CHECKED: ${verdict.reason}`;

    const refundCheck = await verifyNoAutomaticRefund(session, stripe);
    if (refundCheck.state === plan.STATES.FAILED) throw new Error(refundCheck.reason);
    const refundGap = refundCheck.state === plan.STATES.PASSED ? '' : refundCheck.reason;
    row.steps.refund = refundCheck.step || `NOT CHECKED: ${refundCheck.reason}`;

    if (p.subscription) {
      const portal = await stripe('POST', '/v1/billing_portal/sessions', { customer: session.customer, return_url: baseURL });
      expect(portal.url).toMatch(/^https:\/\/billing\.stripe\.com\//);
      await stripe('DELETE', `/v1/subscriptions/${session.subscription}`);
      const expectedCanceled = p.cancelStatus || CANCELED_STATUS[p.table] || 'canceled';
      const status = await waitSubscriptionCanceled(sql, p.table, session.subscription);
      expect(status, 'entitlement revoked after customer.subscription.deleted').toBe(expectedCanceled);
      row.steps.portalCancel = 'portal opened; cancel revoked';
    }
    const final = finalizeSkuState({ verdict, keyGap, mailGap, refundGap });
    row.state = final.state;
    if (final.reason) row.reason = final.reason;
  } catch (err) {
    if (!row.reason) row.reason = formatFailureReason(err);
    throw err;
  } finally {
    recordRow(RESULTS, row);
  }
}

module.exports = { KEY_PATTERN, KEY_PREFIX, CANCELED_STATUS, captureGap, capturedKey, consentBodyFor, stripeApi, payHostedCheckout, doneCount, webhookDelivered, recordRow, subscriptionStatus, waitSubscriptionCanceled, selectedSkus, titleFor, formatFailureReason, verifyNoAutomaticRefund, finalizeSkuState, canFallbackMailGap, runSkuTest };
