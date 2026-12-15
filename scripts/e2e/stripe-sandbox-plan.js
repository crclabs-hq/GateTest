'use strict';
/**
 * GT-C.28 Stripe Sandbox proof: the pure parts (no network, no process spawn), shared by the runner
 * (scripts/e2e/stripe-sandbox-proof.js) and the Playwright spec (website/e2e/stripe-sandbox-skus.spec.ts).
 * The SKU list is the catalog's self-serve set (sale === 'checkout'), never typed here (Doctrine #4).
 * Three states per SKU: PASSED, FAILED, NOT CHECKED (with the missing variable named).
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const KEY_FILE = path.join(os.homedir(), '.gatetest-secrets', 'stripe-sandbox.env');

/**
 * Where the key comes from: the environment first, else the operator's key file (parsed line by line, never
 * sourced). A file readable by anyone but its owner is refused. The key value is never put in a reason.
 * @returns {{ key: string|null, source: 'env'|'file'|null, reason: string|null }}
 */
function loadStripeKey(env = process.env, file = KEY_FILE) {
  if (String(env.STRIPE_SECRET_KEY || '').trim()) return { key: String(env.STRIPE_SECRET_KEY).trim(), source: 'env', reason: null };
  let st;
  try { st = fs.statSync(file); } catch { return { key: null, source: null, reason: `STRIPE_SECRET_KEY is not set and ${file} does not exist` }; }
  if (!st.isFile()) return { key: null, source: null, reason: `${file} is not a regular file` };
  const mode = st.mode & 0o777;
  if (mode !== 0o600 && mode !== 0o400) return { key: null, source: null, reason: `${file} is readable by others (mode ${mode.toString(8)}); chmod 600 it` };
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch { return { key: null, source: null, reason: `${file} could not be read` }; }
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?STRIPE_SECRET_KEY\s*=\s*(['"]?)([^'"\s]+)\1\s*$/.exec(line);
    if (m) return { key: m[2], source: 'file', reason: null };
  }
  return { key: null, source: null, reason: `${file} has no STRIPE_SECRET_KEY line` };
}

const REQUIRED_ENV = Object.freeze(['STRIPE_SECRET_KEY', 'STRIPE_WEBHOOK_SECRET', 'DATABASE_URL', 'SESSION_SECRET']);
const REPO_TIERS = Object.freeze(['quick', 'full', 'scan_fix', 'nuclear']);
const STATES = Object.freeze({ PASSED: 'PASSED', FAILED: 'FAILED', NOT_CHECKED: 'NOT CHECKED' });
const TEST_REPO = 'https://github.com/gatetest-sandbox/proof';
const TEST_SITE = 'https://example.com';

/** Hard refusal of any non-test key. Pure: it never reaches the network. @returns {{ ok: boolean, reason?: string }} */
function checkStripeKey(key) {
  if (typeof key !== 'string' || !key) return { ok: false, reason: 'STRIPE_SECRET_KEY is not set' };
  if (/^(sk|rk)_live_/.test(key)) return { ok: false, reason: 'a live Stripe key is refused: the proof runs on a sandbox key (sk_test_ or rk_test_) only' };
  if (!/^(sk|rk)_test_[A-Za-z0-9]{8,}$/.test(key)) return { ok: false, reason: 'STRIPE_SECRET_KEY must start with sk_test_ or rk_test_' };
  return { ok: true };
}

/** Names of required variables that are unset or empty. */
function missingEnv(env) { return REQUIRED_ENV.filter((k) => !String(env[k] || '').trim()); }

/** The self-serve SKUs, straight from the catalog. */
function selfServeSkus(catalog) { return catalog.ALL_SKUS.filter((s) => s.sale === 'checkout'); }

/** How one SKU is bought, fulfilled, evidenced and (for subscriptions) cancelled. */
function planFor(sku) {
  const subscription = Boolean(sku.interval);
  const base = { sku: sku.id, subscription, priceCents: sku.priceCents };
  if (sku.kind === 'audit' && REPO_TIERS.includes(sku.checkoutTier)) {
    return { ...base, route: '/api/checkout', body: { skus: [sku.id] }, mode: 'payment', fulfilment: 'credit', redeemTier: sku.checkoutTier, signedIn: true };
  }
  if (sku.kind === 'audit') {
    return { ...base, route: '/api/checkout', body: { tier: sku.checkoutTier, url: TEST_SITE }, mode: 'payment', fulfilment: 'paid-session', deliveryRoute: sku.checkoutTier === 'wp_health' ? '/api/wp/scan' : '/api/web/scan', signedIn: false };
  }
  if (sku.id === 'no-slop-gate') {
    return { ...base, route: '/api/no-slop-gate/checkout', body: { owner: 'gatetest-sandbox', email: 'sandbox-proof@example.com' }, mode: 'subscription', fulfilment: 'subscription-row', table: 'no_slop_gate_subscriptions', cancelStatus: 'canceled', signedIn: false };
  }
  if (sku.kind === 'addon-subscription') {
    return { ...base, route: '/api/checkout', body: { tier: sku.checkoutTier, repoUrl: TEST_REPO }, mode: 'subscription', fulfilment: 'subscription-row', table: `${sku.checkoutTier}_subscriptions`, cancelStatus: 'canceled', signedIn: false };
  }
  if ((sku.kind === 'org-subscription' || sku.kind === 'pack-suite') && subscription) {
    return { ...base, route: '/api/checkout', body: { sku: sku.id }, mode: 'subscription', fulfilment: 'subscription-row', table: 'account_entitlements', cancelStatus: 'revoked', signedIn: true };
  }
  // No silent fallthrough: a SKU with no delivery plan cannot be proven, so it is a hard error (never a pass).
  throw new Error(`no Sandbox delivery plan for SKU "${sku.id}" (kind ${sku.kind}): add one to planFor before it can be proven`);
}

/**
 * The delivery verdict for one SKU from DATABASE evidence only. PASSED needs positive evidence; missing evidence is
 * NOT CHECKED with a reason, never PASSED. An unknown fulfilment throws.
 * evidence: { fullReportUnlocked?: boolean, paidStatus?: number, paidError?: string, scanRows?: number, rowStatus?: string, queuedTiers?: string[], accountShowsCredit?: boolean }
 */
function deliveryVerdict(p, evidence = {}) {
  const ev = evidence || {};
  if (p.fulfilment === 'paid-session') {
    // URL-target tiers write no scans row (no repo_url): delivery is the paid scan route unlocking the full report for the session.
    const n = Number(ev.scanRows || 0);
    if (n > 0) return { state: STATES.PASSED, step: `scans row exists for the paid session (${n})` };
    return ev.fullReportUnlocked === true
      ? { state: STATES.PASSED, step: `${p.deliveryRoute} returned the full (non-preview) report for the paid session` }
      : { state: STATES.NOT_CHECKED, reason: `no delivery evidence: neither a scans row nor a full report from ${p.deliveryRoute} for the paid session${ev.paidStatus ? ` (paid call answered HTTP ${Number(ev.paidStatus)}${ev.paidError ? `: ${String(ev.paidError).slice(0, 200)}` : ''})` : ''}` };
  }
  if (p.fulfilment === 'subscription-row') {
    return ev.rowStatus === 'active' ? { state: STATES.PASSED, step: `${p.table} row active` }
      : { state: STATES.NOT_CHECKED, reason: `no active ${p.table} row for the subscription: delivery evidence not found` };
  }
  if (p.fulfilment === 'credit') {
    const ok = ev.accountShowsCredit === true && Array.isArray(ev.queuedTiers) && ev.queuedTiers.includes(p.redeemTier);
    return ok ? { state: STATES.PASSED, step: `credit redeemed, scan queued at ${p.redeemTier}` }
      : { state: STATES.NOT_CHECKED, reason: `credit not shown on /account or no scan queued at ${p.redeemTier}` };
  }
  throw new Error(`unknown fulfilment "${p.fulfilment}" for SKU "${p.sku}": no delivery verdict`);
}

/** One result per SKU: all NOT CHECKED (naming why) unless the environment is complete and the key is a test key. */
function preflight(skus, env) {
  const key = checkStripeKey(env.STRIPE_SECRET_KEY);
  const missing = missingEnv(env);
  let reason = null;
  if (!key.ok) reason = key.reason;
  else if (missing.length) reason = `${missing.join(', ')} not set`;
  return { runnable: reason === null, reason, results: skus.map((s) => ({ sku: s.id, state: reason ? STATES.NOT_CHECKED : null, reason })) };
}

/** The signed evidence document. `results` rows: { sku, state, reason?, checkoutSessionId?, steps? }. */
function buildEvidence(results, { now = new Date(), secret = '' } = {}) {
  const rows = results.map((r) => ({ sku: r.sku, state: r.state, reason: r.reason || null, checkoutSessionId: r.checkoutSessionId || null, steps: r.steps || {}, at: r.at || now.toISOString() }));
  const body = { schema: 'gatetest.stripe-sandbox-proof/1', generatedAt: now.toISOString(), mode: 'stripe-sandbox', results: rows };
  const canonical = JSON.stringify(body);
  const sha256 = crypto.createHash('sha256').update(canonical).digest('hex');
  const hmac = secret ? crypto.createHmac('sha256', secret).update(canonical).digest('hex') : null;
  return { ...body, sha256, hmacSha256: hmac };
}

/** Filter self-serve SKUs by SANDBOX_PROOF_ONLY (comma-separated SKU ids) when set. */
function filterSkus(skus, env = process.env) {
  const only = String((env && env.SANDBOX_PROOF_ONLY) || '').split(',').map((s) => s.trim()).filter(Boolean);
  return only.length ? skus.filter((s) => only.includes(s.id)) : skus;
}

/**
 * Reconcile Playwright's written rows against every expected SKU so a partial/crashed run or
 * non-zero Playwright exit can NEVER report all-PASSED / exit 0.
 */
function reconcileResults(expectedSkus, rawResults, exitStatus) {
  const rows = Array.isArray(rawResults) ? rawResults : [];
  const bySku = new Map(rows.filter((r) => r && r.sku).map((r) => [r.sku, r]));
  const out = expectedSkus.map((s) => {
    if (bySku.has(s.id)) return bySku.get(s.id);
    const failed = exitStatus !== 0;
    return {
      sku: s.id,
      state: failed ? STATES.FAILED : STATES.NOT_CHECKED,
      reason: `missing from spec results (playwright exit ${exitStatus})`,
    };
  });
  if (exitStatus !== 0 && !out.some((r) => r.state === STATES.FAILED || r.state === STATES.NOT_CHECKED)) {
    out.push({ sku: '_playwright', state: STATES.FAILED, reason: `playwright exited ${exitStatus} after writing passing SKU rows` });
  }
  return out;
}

/** Exit code: 0 only when non-empty and every SKU PASSED; FAILED is 1; empty or NOT CHECKED is 3 (never 0). */
function exitCodeOf(results) {
  if (!Array.isArray(results) || results.length === 0) return 3;
  if (results.some((r) => r.state === STATES.FAILED)) return 1;
  if (results.some((r) => r.state !== STATES.PASSED)) return 3;
  return 0;
}

function summaryLines(results) {
  const lines = results.map((r) => `${String(r.state).padEnd(11)} ${r.sku}${r.reason ? `  (${r.reason})` : ''}`);
  const n = (st) => results.filter((r) => r.state === st).length;
  lines.push(`SUMMARY: ${n(STATES.PASSED)} PASSED, ${n(STATES.FAILED)} FAILED, ${n(STATES.NOT_CHECKED)} NOT CHECKED of ${results.length}`);
  return lines;
}

module.exports = { KEY_FILE, loadStripeKey, REQUIRED_ENV, STATES, checkStripeKey, missingEnv, selfServeSkus, filterSkus, planFor, deliveryVerdict, preflight, buildEvidence, reconcileResults, exitCodeOf, summaryLines, TEST_REPO, TEST_SITE };
