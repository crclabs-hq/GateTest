#!/usr/bin/env node
/**
 * 20-Account End-to-End Customer Onboarding, Auth, Scan-Claim, Checkout,
 * Webhook & Entitlement Verification Harness (real website/app/lib modules).
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const lib = (name) => require(path.join(ROOT, 'website/app/lib', name));

const authCore = lib('password-auth-core.js');
const authLimits = lib('password-auth-limits.js');
const { TIERS } = lib('checkout-tiers.ts');
const checkoutHelper = lib('stripe-checkout.js');
const sigVerifier = lib('stripe-signature.js');
const eventLedger = lib('stripe-event-ledger.js');
const billingEvents = lib('stripe-webhook-events.js');
const salesPause = lib('sales-pause.js');
const repoUrlLib = lib('repo-url.js');
const sessionGate = lib('session-gate.js');
const scanClaim = lib('scan-claim.js');
const shareToken = lib('share-token.js');
const licensedEnt = lib('licensed-entitlement.js');
const paidSession = lib('paid-session.js');
const mcpFixEnt = lib('mcp-fix-entitlement.js');
const continuousStore = lib('continuous-subscription-store.js');
const mcpStore = lib('mcp-subscription-store.js');
const consentReceipt = lib('consent-receipt.js');
const schemaGate = lib('migrate/require-schema.js');

const ORIGIN = 'https://gatetest.io';
const WH_KEY = 'whsec_test_20_persona_e2e_signing_fixture';
const CLAIM_SECRET = 'session-secret-20-persona-e2e-fixture-0123456789';
const T0 = Date.parse('2026-12-15T12:00:00Z');
const CONSENT_OK = { termsAccepted: true, businessInTrade: 'business', immediateDeliveryWaiver: true, termsVersion: consentReceipt.CURRENT_TERMS_VERSION };
const OPEN_LIMITS = { async hit() { return { allowed: true, retryAfterSec: 1 }; } };

export function createAuthStore() {
  const customers = new Map();
  const tokens = [];
  const failures = [];
  let seq = 0;
  return {
    customers, tokens, failures,
    async findCustomerByEmail(email) { return customers.has(email) ? { ...customers.get(email) } : null; },
    async ensureCustomer(email) {
      if (!customers.has(email)) customers.set(email, { id: `cust_${++seq}`, email, github_login: null, password_hash: null, email_verified_at: null });
      return { ...customers.get(email) };
    },
    async setPassword(id, hash, { verifiedAt, now }) {
      for (const c of customers.values()) {
        if (c.id === id) { c.password_hash = hash; c.password_updated_at = now; c.email_verified_at = c.email_verified_at || (verifiedAt ? new Date(verifiedAt) : null); }
      }
    },
    async insertToken(t) { tokens.push({ ...t, used_at: null }); },
    async findToken(kind, tokenHash) {
      const t = tokens.find((x) => x.kind === kind && x.tokenHash === tokenHash);
      if (!t) return null;
      const c = [...customers.values()].find((x) => x.id === t.customerId);
      return { id: t.id, customer_id: t.customerId, kind: t.kind, payload: t.payload, expires_at: new Date(t.expiresAt), used_at: t.used_at, email: c.email, github_login: c.github_login };
    },
    async consumeToken(id, now) { const t = tokens.find((x) => x.id === id); if (t && !t.used_at) t.used_at = now; },
    async invalidateTokens(cid, kind, now) { for (const t of tokens) if (t.customerId === cid && t.kind === kind && !t.used_at) t.used_at = now; },
    async countFailures(key, since) { return failures.filter((f) => f.key === key && f.at > since).length; },
    async recordFailure(key, at) { failures.push({ key, at }); },
    async clearFailures(key) { for (let i = failures.length - 1; i >= 0; i -= 1) if (failures[i].key === key) failures.splice(i, 1); },
  };
}

export function createMemorySql() {
  const events = new Map(); const lifecycle = new Map(); const continuous = new Map();
  const mcpSubs = new Map(); const scans = new Map(); const receipts = new Map();
  let rowSeq = 0;

  function exec(text, v) {
    if (text.includes('set_config')) return [{ ok: 1 }];
    if (text.includes('INSERT INTO stripe_events')) {
      const cur = events.get(v[0]);
      if (!cur || cur.status === 'failed') { events.set(v[0], { event_id: v[0], event_type: v[1], status: 'processing', attempts: (cur ? cur.attempts : 0) + 1 }); return [{ event_id: v[0] }]; }
      return [];
    }
    if (text.includes('SELECT status FROM stripe_events')) { const cur = events.get(v[0]); return cur ? [{ status: cur.status }] : []; }
    if (text.includes('UPDATE stripe_events')) { const cur = events.get(v[2]); if (cur) { cur.status = v[0]; cur.processed_at = v[1]; } return []; }
    if (text.includes('INSERT INTO stripe_subscription_lifecycle')) {
      const [subId, status, at] = v; const cur = lifecycle.get(subId);
      const apply = !cur || cur.last_event_at < at || (cur.last_event_at === at && (cur.status !== 'canceled' || status === 'canceled'));
      if (!apply) return [];
      lifecycle.set(subId, { stripe_subscription_id: subId, status, last_event_at: at });
      return [{ stripe_subscription_id: subId }];
    }
    if (text.includes('SELECT status, last_event_at FROM stripe_subscription_lifecycle')) { const cur = lifecycle.get(v[0]); return cur ? [{ status: cur.status, last_event_at: cur.last_event_at }] : []; }
    if (text.includes('INSERT INTO continuous_subscriptions')) {
      const [subId, custId, repo, , since, safeStatus, periodEnd, email, slack] = v;
      const lc = lifecycle.get(subId); const eff = lc && lc.status === 'canceled' && lc.last_event_at >= since ? 'canceled' : safeStatus;
      const prev = continuous.get(subId);
      const next = { id: prev ? prev.id : ++rowSeq, stripe_subscription_id: subId, stripe_customer_id: custId, repo_url: repo, status: prev && prev.status === 'canceled' ? 'canceled' : eff, current_period_end: periodEnd, customer_email: email || (prev ? prev.customer_email : null), slack_webhook_url: slack || (prev ? prev.slack_webhook_url : null) };
      continuous.set(subId, next); return [next];
    }
    if (text.includes('UPDATE continuous_subscriptions') && text.includes('SET status')) { const cur = continuous.get(v[1]); if (!cur) return []; cur.status = v[0]; return [{ id: cur.id, stripe_subscription_id: v[1], status: v[0] }]; }
    if (text.includes('FROM continuous_subscriptions')) {
      const prefix = v[1] ? v[1].slice(0, -1) : null;
      const hit = [...continuous.values()].find((r) => r.status === 'active' && (r.repo_url === v[0] || (prefix && r.repo_url.startsWith(prefix))));
      return hit ? [hit] : [];
    }
    if (text.includes('INSERT INTO mcp_subscriptions')) {
      const [subId, custId, hash, prefix, , since, safeStatus, email] = v;
      const lc = lifecycle.get(subId); const eff = lc && lc.status === 'canceled' && lc.last_event_at >= since ? 'canceled' : safeStatus;
      const prev = mcpSubs.get(subId); const keepKey = Boolean(prev && prev.key_emailed_at);
      const next = { id: prev ? prev.id : ++rowSeq, stripe_subscription_id: subId, stripe_customer_id: custId || (prev ? prev.stripe_customer_id : null), api_key_hash: keepKey ? prev.api_key_hash : hash, api_key_prefix: keepKey ? prev.api_key_prefix : prefix, key_emailed_at: prev ? prev.key_emailed_at : null, status: prev ? (eff === 'canceled' ? 'canceled' : prev.status) : eff, customer_email: email || (prev ? prev.customer_email : null) };
      mcpSubs.set(subId, next); return [next];
    }
    if (text.includes('UPDATE mcp_subscriptions') && text.includes('SET key_emailed_at')) { const cur = mcpSubs.get(v[0]); if (!cur) return []; cur.key_emailed_at = new Date().toISOString(); return [{ id: cur.id }]; }
    if (text.includes('UPDATE mcp_subscriptions') && text.includes('SET status')) { const cur = mcpSubs.get(v[1]); if (!cur) return []; cur.status = v[0]; return [{ id: cur.id, stripe_subscription_id: v[1], status: v[0] }]; }
    if (text.includes('FROM mcp_subscriptions') && text.includes('WHERE api_key_hash')) { const hit = [...mcpSubs.values()].find((r) => r.api_key_hash === v[0]); return hit ? [hit] : []; }
    if (text.includes('INSERT INTO scans')) { if (!scans.has(v[0])) scans.set(v[0], { id: v[0], session_id: v[1], customer_email: v[2], repo_url: v[3], tier: v[4], scanned_at: v[5], results: v[6] }); return []; }
    if (text.includes('SELECT id FROM scans')) { const cur = scans.get(v[0]); return cur && cur.customer_email.toLowerCase() === v[1] ? [{ id: cur.id }] : []; }
    if (text.includes('INSERT INTO checkout_consent_receipts')) { receipts.set(v[0], { id: v[0], tenant: v[1], tier: v[2], ver: v[3], trade: v[4], consumed: false, session: null }); return [{ receipt_id: v[0], created_at: 'now' }]; }
    if (text.includes('SET consumed_at = NOW()')) { const r = receipts.get(v[0]); if (!r || r.tenant !== v[1] || r.tier !== v[2] || r.consumed) return []; r.consumed = true; return [{ receipt_id: v[0], business_in_trade: r.trade, terms_version: r.ver }]; }
    if (text.includes('SET consumed_at = NULL')) { const r = receipts.get(v[0]); if (r) r.consumed = false; return []; }
    if (text.includes('SET stripe_session_id')) { const r = receipts.get(v[1]); if (r) r.session = v[0]; return []; }
    throw new Error(`Unexpected SQL: ${text.slice(0, 80)}`);
  }

  const sql = (strings, ...values) => Promise.resolve(exec(strings.join('?'), values));
  sql.transaction = async (fn) => fn((strings, ...values) => ({ text: strings.join('?'), values })).map((q) => exec(q.text, q.values));
  return { sql, events, lifecycle, continuous, mcpSubs, scans, receipts };
}

const makeMailbox = () => { const sent = []; const mail = async (msg) => { sent.push(msg); return { ok: true }; }; mail.sent = sent; return mail; };
const tokenFromMail = (msg) => { const m = /[?&]token=([A-Za-z0-9_%-]+)/.exec((msg && msg.text) || ''); return m ? decodeURIComponent(m[1]) : null; };
const signWebhook = (payload, tSec, secret = WH_KEY) => `t=${tSec},v1=${crypto.createHmac('sha256', secret).update(`${tSec}.${payload}`).digest('hex')}`;

async function onboardAccount(store, mail, email, password, ip, now) {
  const reg = await authCore.register({ store, mail, origin: ORIGIN, email, password, ip, limits: OPEN_LIMITS, now });
  const vTok = tokenFromMail(mail.sent[mail.sent.length - 1]);
  const ver = await authCore.verify({ store, token: vTok, now: now + 1000 });
  const sin = await authCore.login({ store, mail, origin: ORIGIN, email, password, ip, now: now + 2000 });
  return { reg, ver, sin, verifyToken: vTok };
}

async function verifyWebhookAndLedger(db, eventId, tier, meta, nowMs) {
  const tSec = Math.floor(nowMs / 1000);
  const body = JSON.stringify({ id: eventId, type: 'checkout.session.completed', created: tSec, data: { object: { id: `cs_${eventId}`, payment_status: 'paid', metadata: { tier, ...meta } } } });
  const validSig = sigVerifier.verifyStripeSignature(body, signWebhook(body, tSec), WH_KEY, { now: () => nowMs });
  const forgedSig = sigVerifier.verifyStripeSignature(body, signWebhook(body, tSec, 'whsec_wrong_secret'), WH_KEY, { now: () => nowMs });
  const expiredSig = sigVerifier.verifyStripeSignature(body, signWebhook(body, tSec - sigVerifier.DEFAULT_TOLERANCE_SEC - 30), WH_KEY, { now: () => nowMs });
  const first = await eventLedger.claimEvent(db.sql, { eventId, type: 'checkout.session.completed' });
  await eventLedger.finishEvent(db.sql, eventId, true);
  const replay = await eventLedger.claimEvent(db.sql, { eventId, type: 'checkout.session.completed' });
  return { validSig, forgedSig, expiredSig, first, replay };
}

export async function run20PersonaSuite({ now = T0 } = {}) {
  schemaGate.useAdapterForTests({ async query() { return [{ version: 25 }]; }, async transaction() { throw new Error('no DDL'); } });
  const prevSecret = process.env.SESSION_SECRET;
  process.env.SESSION_SECRET = CLAIM_SECRET;
  const personas = [];
  const check = (cond, label, checks) => { checks.push({ label, passed: Boolean(cond) }); return Boolean(cond); };
  const record = (id, group, tier, email, checks) => personas.push({ id, group, tier, email, passed: checks.every((c) => c.passed), checks });

  try {
    const store = createAuthStore();
    const db = createMemorySql();
    const mail = makeMailbox();
    const setters = { continuous: continuousStore.setSubscriptionStatus, mcp: mcpStore.setMcpSubscriptionStatus, noSlop: async () => null, syncPacks: async () => true };
    const log = { warn: () => {}, error: () => {} };

    // Personas 1-8: Full 8-tier product purchase matrix
    const matrix = [
      { id: 'P01', tier: 'quick', repoUrl: 'github.com/acme-p01/api-core', kind: 'repo' },
      { id: 'P02', tier: 'full', repoUrl: 'https://github.com/acme-p02/web-app', kind: 'repo' },
      { id: 'P03', tier: 'scan_fix', repoUrl: 'https://github.com/acme-p03/payments-svc', kind: 'repo' },
      { id: 'P04', tier: 'nuclear', repoUrl: 'https://merjax.com/acme-p04/sovereign-core', kind: 'repo' },
      { id: 'P05', tier: 'web_scan', url: 'https://shop-p05.example.com', kind: 'url' },
      { id: 'P06', tier: 'wp_health', url: 'https://wp-p06.example.org', kind: 'url' },
      { id: 'P07', tier: 'continuous', repoUrl: 'https://github.com/acme-p07/monorepo', kind: 'continuous' },
      { id: 'P08', tier: 'mcp', kind: 'mcp' },
    ];
    for (let i = 0; i < matrix.length; i += 1) {
      const s = matrix[i]; const checks = [];
      const email = `persona-${s.id.toLowerCase()}@customer-example.test`;
      const ip = `198.51.100.${i + 1}`;
      const auth = await onboardAccount(store, mail, email, `StrongPass-${s.id}-Cobalt-91!`, ip, now);
      check(auth.reg.status === 200 && auth.ver.status === 200 && auth.sin.status === 200, 'auth_register_verify_login', checks);
      const tierDef = TIERS[s.tier];
      check(Boolean(tierDef && tierDef.priceInCents > 0), 'tier_present_in_catalog', checks);
      const tenantInput = s.kind === 'url' ? { url: s.url } : s.kind === 'mcp' ? {} : { repoUrl: s.repoUrl };
      const { receiptId } = await consentReceipt.recordConsentReceipt(db.sql, { tenantId: consentReceipt.tenantIdForCheckout(s.tier, tenantInput), tier: s.tier, input: CONSENT_OK, ip });
      check(receiptId.startsWith('cr_'), 'consent_receipt_logged', checks);

      if (s.kind === 'repo') {
        const parsed = repoUrlLib.parseHostedRepoUrl(s.repoUrl);
        check(Boolean(parsed && parsed.owner && parsed.repo), 'repo_url_parsed', checks);
        if (s.repoUrl.includes('merjax.com')) {
          check(repoUrlLib.boundHostMatches(parsed.host, 'merjax.com'), 'merjax_host_bound', checks);
        } else {
          const val = checkoutHelper.validateCheckoutInput({ tier: s.tier, repoUrl: s.repoUrl });
          const params = checkoutHelper.buildStripeCheckoutParams({ tier: val.tier, tierKey: val.tierKey, repoUrl: val.repoUrl, baseUrl: ORIGIN });
          check(val.ok && params.get('line_items[0][price_data][unit_amount]') === String(tierDef.priceInCents), 'checkout_params_valid', checks);
        }
        const scanDec = paidSession.decidePaidSession({ capability: 'scan', session: { paid: true, tier: s.tier, repoUrl: s.repoUrl }, target: { repoUrl: s.repoUrl } });
        const fixDec = paidSession.decidePaidSession({ capability: 'fix', session: { paid: true, tier: s.tier, repoUrl: s.repoUrl }, target: { repoUrl: s.repoUrl } });
        const foreignDec = paidSession.decidePaidSession({ capability: 'scan', session: { paid: true, tier: s.tier, repoUrl: s.repoUrl }, target: { repoUrl: 'https://github.com/other/foreign' } });
        check(scanDec.ok && fixDec.ok === (s.tier === 'scan_fix' || s.tier === 'nuclear') && !foreignDec.ok && foreignDec.reason === 'target_mismatch', 'paid_session_capability_bound', checks);
        const mods = licensedEnt.licensedModulesForTier(s.tier);
        check(s.tier === 'quick' ? mods.length === 0 : mods.includes('noSlop'), 'licensed_module_entitlement', checks);
      } else if (s.kind === 'url') {
        const cap = s.tier === 'web_scan' ? 'full_report_web' : 'full_report_wp';
        const wrong = s.tier === 'web_scan' ? 'full_report_wp' : 'full_report_web';
        const okUrl = paidSession.decidePaidSession({ capability: cap, session: { paid: true, tier: s.tier, targetUrl: s.url }, target: { url: s.url } });
        const badHost = paidSession.decidePaidSession({ capability: cap, session: { paid: true, tier: s.tier, targetUrl: s.url }, target: { url: 'https://other.example.net' } });
        const badCap = paidSession.decidePaidSession({ capability: wrong, session: { paid: true, tier: s.tier, targetUrl: s.url }, target: { url: s.url } });
        check(tierDef.target === 'url' && okUrl.ok && !badHost.ok && !badCap.ok, 'url_tier_full_report_entitlement', checks);
      } else if (s.kind === 'continuous') {
        const row = await continuousStore.upsertSubscription(db.sql, { stripeSubscriptionId: 'sub_p07_cont', stripeCustomerId: 'cus_p07', repoUrl: s.repoUrl, status: 'active', customerEmail: email });
        const sibling = await continuousStore.findActiveByRepo(db.sql, 'https://github.com/acme-p07/sibling-service');
        check(tierDef.recurring === true && row && row.status === 'active' && Boolean(sibling) && licensedEnt.licensedModulesForRun({ tier: 'deterministic', continuous: true }).includes('noSlop'), 'continuous_org_entitlement', checks);
      } else {
        const apiKey = mcpStore.generateApiKey();
        const row = await mcpStore.upsertMcpSubscription(db.sql, { stripeSubscriptionId: 'sub_p08_mcp', stripeCustomerId: 'cus_p08', apiKey, status: 'active', customerEmail: email });
        await mcpStore.markKeyEmailed(db.sql, 'sub_p08_mcp');
        const okEnt = await mcpFixEnt.verifyMcpFixEntitlement({ headers: { authorization: `Bearer ${apiKey}` }, sql: db.sql, findByApiKey: mcpStore.findByApiKey });
        const badEnt = await mcpFixEnt.verifyMcpFixEntitlement({ headers: { authorization: `Bearer gtmcp_${'a'.repeat(64)}` }, sql: db.sql, findByApiKey: mcpStore.findByApiKey });
        check(tierDef.recurring === true && row && row.status === 'active' && okEnt.state === 'active' && badEnt.state === 'inactive', 'mcp_key_entitlement', checks);
      }
      const wh = await verifyWebhookAndLedger(db, `evt_${s.id.toLowerCase()}_${s.tier}`, s.tier, tenantInput, now);
      check(wh.validSig.ok && !wh.forgedSig.ok && wh.forgedSig.reason === 'no_match' && !wh.expiredSig.ok && wh.expiredSig.reason === 'timestamp_outside_tolerance', 'webhook_hmac_fail_closed', checks);
      check(wh.first === 'claimed' && wh.replay === 'duplicate', 'webhook_idempotency_ledger', checks);
      record(s.id, '8-tier-matrix', s.tier, email, checks);
    }

    // Personas 9-12: Subscription lifecycle, out-of-order race, sales-pause fail-closed
    {
      const checks = []; const subId = 'sub_p09_lifecycle';
      await continuousStore.upsertSubscription(db.sql, { stripeSubscriptionId: subId, repoUrl: 'https://github.com/acme-p09/app', status: 'active', customerEmail: 'persona-p09@customer-example.test' });
      const r1 = await billingEvents.handleBillingEvent({ id: 'evt_p09_fail', type: 'invoice.payment_failed', created: 2001, data: { object: { subscription: subId } } }, { ledger: eventLedger, sql: db.sql, setters, log });
      const a1 = await continuousStore.findActiveByRepo(db.sql, 'https://github.com/acme-p09/app');
      const r2 = await billingEvents.handleBillingEvent({ id: 'evt_p09_upd', type: 'customer.subscription.updated', created: 2002, data: { object: { id: subId, status: 'active' } } }, { ledger: eventLedger, sql: db.sql, setters, log });
      const a2 = await continuousStore.findActiveByRepo(db.sql, 'https://github.com/acme-p09/app');
      const r3 = await billingEvents.handleBillingEvent({ id: 'evt_p09_del', type: 'customer.subscription.deleted', created: 2003, data: { object: { id: subId, status: 'canceled' } } }, { ledger: eventLedger, sql: db.sql, setters, log });
      const a3 = await continuousStore.findActiveByRepo(db.sql, 'https://github.com/acme-p09/app');
      check(r1.status === 200 && a1 === null && r2.status === 200 && Boolean(a2) && r3.status === 200 && a3 === null, 'continuous_lifecycle_transitions', checks);
      record('P09', 'subscription-lifecycle', 'continuous', 'persona-p09@customer-example.test', checks);
    }
    {
      const checks = []; const subId = 'sub_p10_mcp_life'; const apiKey = mcpStore.generateApiKey();
      await mcpStore.upsertMcpSubscription(db.sql, { stripeSubscriptionId: subId, apiKey, status: 'active', customerEmail: 'persona-p10@customer-example.test' });
      const e1 = await mcpFixEnt.verifyMcpFixEntitlement({ headers: { authorization: `Bearer ${apiKey}` }, sql: db.sql, findByApiKey: mcpStore.findByApiKey });
      await billingEvents.handleBillingEvent({ id: 'evt_p10_pd', type: 'customer.subscription.updated', created: 3001, data: { object: { id: subId, status: 'past_due' } } }, { ledger: eventLedger, sql: db.sql, setters, log });
      const e2 = await mcpFixEnt.verifyMcpFixEntitlement({ headers: { authorization: `Bearer ${apiKey}` }, sql: db.sql, findByApiKey: mcpStore.findByApiKey });
      await billingEvents.handleBillingEvent({ id: 'evt_p10_del', type: 'customer.subscription.deleted', created: 3002, data: { object: { id: subId, status: 'canceled' } } }, { ledger: eventLedger, sql: db.sql, setters, log });
      const e3 = await mcpFixEnt.verifyMcpFixEntitlement({ headers: { authorization: `Bearer ${apiKey}` }, sql: db.sql, findByApiKey: mcpStore.findByApiKey });
      check(e1.state === 'active' && e2.state === 'inactive' && e3.state === 'inactive', 'mcp_entitlement_tracks_lifecycle', checks);
      record('P10', 'subscription-lifecycle', 'mcp', 'persona-p10@customer-example.test', checks);
    }
    {
      const checks = []; const cSub = 'sub_p11_race_cont'; const mSub = 'sub_p11_race_mcp';
      await billingEvents.handleBillingEvent({ id: 'evt_p11_c1', type: 'customer.subscription.deleted', created: 5000, data: { object: { id: cSub, status: 'canceled' } } }, { ledger: eventLedger, sql: db.sql, setters, log });
      await billingEvents.handleBillingEvent({ id: 'evt_p11_m1', type: 'customer.subscription.deleted', created: 5000, data: { object: { id: mSub, status: 'canceled' } } }, { ledger: eventLedger, sql: db.sql, setters, log });
      const lateC = await continuousStore.upsertSubscription(db.sql, { stripeSubscriptionId: cSub, repoUrl: 'https://github.com/acme-p11/race', status: 'active', notCancelledSince: 4995 });
      const lateM = await mcpStore.upsertMcpSubscription(db.sql, { stripeSubscriptionId: mSub, apiKey: mcpStore.generateApiKey(), status: 'active', notCancelledSince: 4995 });
      const stale = await billingEvents.handleBillingEvent({ id: 'evt_p11_stale', type: 'customer.subscription.updated', created: 4998, data: { object: { id: cSub, status: 'active' } } }, { ledger: eventLedger, sql: db.sql, setters, log });
      check(lateC && lateC.status === 'canceled' && lateM && lateM.status === 'canceled' && stale.body && stale.body.note === 'stale_lifecycle_event', 'cancel_before_complete_race_stays_canceled', checks);
      record('P11', 'subscription-lifecycle', 'continuous+mcp', 'persona-p11@customer-example.test', checks);
    }
    {
      const checks = []; let fetchCalls = 0;
      const blocked = await checkoutHelper.createCheckoutSession({
        input: { tier: 'full', repoUrl: 'https://github.com/acme-p12/app' },
        env: { GATETEST_SALES_PAUSED: '1' },
        fetchImpl: async () => { fetchCalls += 1; return { ok: true, status: 200, json: async () => ({}) }; },
      });
      check(salesPause.salesPaused({ GATETEST_SALES_PAUSED: '1' }) && salesPause.salesPaused({}) && salesPause.salesPaused({ GATETEST_SALES_PAUSED: 'false' }) && !salesPause.salesPaused({ GATETEST_SALES_PAUSED: '0' }), 'sales_pause_fail_closed_switch', checks);
      check(!blocked.ok && blocked.status === 503 && blocked.code === 'sales_paused' && fetchCalls === 0, 'checkout_blocked_503_zero_network', checks);
      record('P12', 'subscription-lifecycle', 'sales_pause', 'persona-p12@customer-example.test', checks);
    }

    // Personas 13-16: Anonymous scan claim & account recovery
    const sampleScan = { scanId: 'scn_131313131313131313', repo_url: 'https://github.com/acme-p13/anon-repo', scannedAt: new Date(now - 60000).toISOString(), healthScore: 92, grade: 'A', blockingCount: 0, warningCount: 2, totalIssues: 2, modules: [{ name: 'syntax' }, { name: 'secrets' }], totalModules: 2, coverage: { wallMs: 750 }, gradeSummary: '0 blocking, 2 warnings' };
    {
      const checks = []; const email = 'persona-p13@customer-example.test';
      const signed = scanClaim.signClaim(scanClaim.claimFromResult(sampleScan), CLAIM_SECRET);
      const auth = await onboardAccount(store, mail, email, 'StrongPass-P13-Amber-72!', '198.51.100.13', now);
      const readOk = scanClaim.readClaim(signed, CLAIM_SECRET, { now });
      const readBad = scanClaim.readClaim(`${signed}tamper`, CLAIM_SECRET, { now });
      const claimStore = scanClaim.createClaimStore(db.sql);
      const saved = await claimStore.save(readOk.claim, email);
      const st = await claimStore.state(sampleScan.scanId, email);
      check(auth.sin.status === 200 && Boolean(readOk.claim) && readBad.error === 'invalid' && saved.ok && st === 'saved' && db.scans.get(saved.id).tier === scanClaim.FREE_TIER, 'anon_scan_claimed_and_verified', checks);
      record('P13', 'scan-claim-recovery', 'free', email, checks);
    }
    {
      const checks = []; const claimStore = scanClaim.createClaimStore(db.sql);
      const otherState = await claimStore.state(sampleScan.scanId, 'persona-p14@customer-example.test');
      const idA = scanClaim.claimRowId(sampleScan.scanId, 'persona-p13@customer-example.test');
      const idB = scanClaim.claimRowId(sampleScan.scanId, 'persona-p14@customer-example.test');
      const signed = scanClaim.signClaim(scanClaim.claimFromResult(sampleScan), CLAIM_SECRET);
      const expired = scanClaim.readClaim(signed, CLAIM_SECRET, { now: Date.parse(sampleScan.scannedAt) + shareToken.SHARE_MAX_AGE_MS + 1000 });
      const shareAsClaim = scanClaim.readClaim(shareToken.signShare(sampleScan), CLAIM_SECRET, { now });
      check(otherState === 'not_saved' && idA !== idB && !idB.includes('persona-p14') && expired.error === 'expired' && shareAsClaim.error === 'invalid', 'claim_isolation_expiry_and_key_separation', checks);
      record('P14', 'scan-claim-recovery', 'free', 'persona-p14@customer-example.test', checks);
    }
    {
      const checks = []; const email = 'persona-p15@customer-example.test'; const oldPass = 'StrongPass-P15-OldKey-44!'; const newPass = 'StrongPass-P15-NewKey-88!';
      await onboardAccount(store, mail, email, oldPass, '198.51.100.15', now);
      const fgKnown = await authCore.forgot({ store, mail, origin: ORIGIN, email, ip: '198.51.100.15', limits: OPEN_LIMITS, now: now + 5000 });
      const resetTok = tokenFromMail(mail.sent[mail.sent.length - 1]);
      const fgUnknown = await authCore.forgot({ store, mail, origin: ORIGIN, email: 'nobody-p15@customer-example.test', ip: '198.51.100.15', limits: OPEN_LIMITS, now: now + 6000 });
      const rstOk = await authCore.reset({ store, token: resetTok, password: newPass, ip: '198.51.100.15', limits: OPEN_LIMITS, now: now + 7000 });
      const rstReplay = await authCore.reset({ store, token: resetTok, password: 'StrongPass-P15-Third-99!', ip: '198.51.100.15', limits: OPEN_LIMITS, now: now + 8000 });
      const oldIn = await authCore.login({ store, email, password: oldPass, ip: '198.51.100.15', now: now + 9000 });
      const newIn = await authCore.login({ store, email, password: newPass, ip: '198.51.100.15', now: now + 10000 });
      check(fgKnown.status === 200 && fgUnknown.status === 200 && fgKnown.code === fgUnknown.code && rstOk.status === 200 && rstReplay.status === 400 && oldIn.status === 401 && newIn.status === 200, 'forgot_reset_single_use_and_non_enumeration', checks);
      record('P15', 'scan-claim-recovery', 'auth', email, checks);
    }
    {
      const checks = []; const email = 'persona-p16@customer-example.test'; const p1 = 'StrongPass-P16-First-31!'; const p2 = 'StrongPass-P16-Second-62!';
      await onboardAccount(store, mail, email, p1, '198.51.100.16', now);
      const wrongCur = await authCore.change({ store, email, currentPassword: 'WrongCurrentPassword-99!', newPassword: p2, now: now + 5000 });
      const weakNew = await authCore.change({ store, email, currentPassword: p1, newPassword: 'short', now: now + 6000 });
      const chOk = await authCore.change({ store, email, currentPassword: p1, newPassword: p2, now: now + 7000 });
      const oldIn = await authCore.login({ store, email, password: p1, ip: '198.51.100.16', now: now + 8000 });
      const newIn = await authCore.login({ store, email, password: p2, ip: '198.51.100.16', now: now + 9000 });
      check(wrongCur.status === 400 && wrongCur.code === 'current_wrong' && weakNew.status === 400 && chOk.status === 200 && oldIn.status === 401 && newIn.status === 200, 'password_change_validation_and_rotation', checks);
      record('P16', 'scan-claim-recovery', 'auth', email, checks);
    }

    // Personas 17-20: Adversarial & customer failure-mode protection
    {
      const checks = []; const emailDup = 'persona-p17-dup@customer-example.test'; const passDup = 'StrongPass-P17-Original-55!';
      const orig = await onboardAccount(store, mail, emailDup, passDup, '198.51.100.17', now);
      const mailBeforeDup = mail.sent.length;
      const dup = await authCore.register({ store, mail, origin: ORIGIN, email: emailDup, password: 'StrongPass-P17-Attacker-66!', ip: '198.51.100.17', limits: OPEN_LIMITS, now: now + 5000 });
      const mailAfterDup = mail.sent.length;
      const origWorks = await authCore.login({ store, email: emailDup, password: passDup, ip: '198.51.100.17', now: now + 6000 });
      const emailUnv = 'persona-p17-unv@customer-example.test'; const passUnv = 'StrongPass-P17-Unverified-77!';
      const unvCust = await store.ensureCustomer(emailUnv);
      await store.setPassword(unvCust.id, await authCore.hashPassword(passUnv), { verifiedAt: null, now });
      const mailBeforeUnv = mail.sent.length;
      const unvLogin = await authCore.login({ store, mail, origin: ORIGIN, email: emailUnv, password: passUnv, ip: '198.51.100.17', now: now + 7000 });
      check(orig.reg.status === 200 && dup.status === 200 && dup.code === orig.reg.code && mailAfterDup === mailBeforeDup + 1 && origWorks.status === 200, 'duplicate_registration_non_enumerating', checks);
      check(unvLogin.status === 403 && unvLogin.code === 'unverified' && mail.sent.length === mailBeforeUnv + 1 && Boolean(tokenFromMail(mail.sent[mail.sent.length - 1])), 'unverified_login_403_and_resends_link', checks);
      record('P17', 'adversarial-protection', 'auth', emailDup, checks);
    }
    {
      const checks = [];
      const badEmail = await authCore.register({ store, mail, origin: ORIGIN, email: 'not-an-email', password: 'StrongPass-P18-Valid-19!', ip: '198.51.100.18', limits: OPEN_LIMITS, now });
      const shortPw = await authCore.register({ store, mail, origin: ORIGIN, email: 'persona-p18@customer-example.test', password: 'short123', ip: '198.51.100.18', limits: OPEN_LIMITS, now });
      const commonPw = await authCore.register({ store, mail, origin: ORIGIN, email: 'persona-p18@customer-example.test', password: 'Password1234!', ip: '198.51.100.18', limits: OPEN_LIMITS, now });
      const csrfOk = authCore.checkSameOrigin({ secFetchSite: 'same-origin' }, ORIGIN);
      const csrfBad = authCore.checkSameOrigin({ secFetchSite: 'cross-site', origin: 'https://evil.example' }, ORIGIN);
      check(badEmail.status === 400 && badEmail.code === 'email_invalid' && shortPw.status === 400 && commonPw.status === 400 && csrfOk.ok && !csrfBad.ok, 'weak_password_invalid_email_and_csrf_rejected', checks);
      record('P18', 'adversarial-protection', 'auth', 'persona-p18@customer-example.test', checks);
    }
    {
      const checks = []; const email = 'persona-p19@customer-example.test'; const pass = 'StrongPass-P19-Vault-42!'; const ip = '198.51.100.19';
      await onboardAccount(store, mail, email, pass, ip, now);
      let all401 = true;
      for (let i = 0; i < authCore.THROTTLE_MAX_FAILURES; i += 1) {
        if ((await authCore.login({ store, email, password: `WrongAttempt-${i}-xxxx`, ip, now: now + 5000 + i * 100 })).status !== 401) all401 = false;
      }
      const locked = await authCore.login({ store, email, password: pass, ip, now: now + 9000 });
      const fakeRes = { headers: new Headers() };
      authLimits.withRetryAfter(fakeRes, locked, false);
      check(all401 && locked.status === 429 && locked.code === 'throttled' && Number(fakeRes.headers.get('Retry-After')) > 0, '10_failure_throttle_429_with_retry_after', checks);
      record('P19', 'adversarial-protection', 'auth', email, checks);
    }
    {
      const checks = [];
      const badTier = checkoutHelper.validateCheckoutInput({ tier: 'nonexistent_tier', repoUrl: 'https://github.com/acme/app' });
      const badRepos = ['https://evil.com/acme/app', 'https://github.com.evil.com/acme/app', 'https://u:p@github.com/acme/app', 'git@github.com:acme/app', 'javascript:alert(1)'];
      const badRedirects = ['https://evil.com', '//evil.com', '/\\evil.com', '/login', '/api/checkout'];
      const anonGate = sessionGate.requireSession({ pathname: '/dashboard', search: '', cookie: '', secret: CLAIM_SECRET, verify: () => null });
      check(!badTier.ok && badTier.status === 400, 'bad_tier_rejected_400', checks);
      check(badRepos.every((u) => repoUrlLib.parseHostedRepoUrl(u) === null) && Boolean(repoUrlLib.parseHostedRepoUrl('https://github.com/acme/app')) && Boolean(repoUrlLib.parseHostedRepoUrl('https://merjax.com/acme/app')), 'non_github_merjax_repo_urls_rejected', checks);
      check(badRedirects.every((n) => sessionGate.safeNext(n) === null) && sessionGate.safeNext('/dashboard?tab=scans') === '/dashboard?tab=scans' && !anonGate.ok && anonGate.location === '/login?next=%2Fdashboard', 'open_redirect_neutralized_and_gate_enforced', checks);
      record('P20', 'adversarial-protection', 'security', 'persona-p20@customer-example.test', checks);
    }
  } finally {
    schemaGate.useAdapterForTests(null);
    if (prevSecret === undefined) delete process.env.SESSION_SECRET;
    else process.env.SESSION_SECRET = prevSecret;
  }

  const passedCount = personas.filter((p) => p.passed).length;
  return { generatedAt: new Date().toISOString(), totalPersonas: personas.length, passed: passedCount, failed: personas.length - passedCount, allPassed: passedCount === 20 && personas.length === 20, personas };
}

async function main() {
  const args = process.argv.slice(2);
  const outIdx = args.indexOf('--out');
  const report = await run20PersonaSuite();
  const json = JSON.stringify(report, null, 2);
  if (outIdx >= 0 && args[outIdx + 1]) { fs.mkdirSync(path.dirname(path.resolve(args[outIdx + 1])), { recursive: true }); fs.writeFileSync(args[outIdx + 1], `${json}\n`, 'utf8'); }
  process.stdout.write(`${json}\n`);
  if (!report.allPassed) process.exit(1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((err) => { process.stderr.write(`verify-20-customer-onboarding failed: ${err && err.stack ? err.stack : String(err)}\n`); process.exit(1); });
}
