/**
 * Regression tests for two 2026-07-23 production-readiness fixes:
 *
 * 1. /checkout page EXISTS. Every upsell surface (playground findings,
 *    scan results) links to `/checkout?tier=...&repo=...`; before this fix
 *    there was no page at that route — only /checkout/success and
 *    /checkout/cancel — so every paid CTA outside the homepage 404'd at
 *    the exact moment of purchase intent.
 *
 * 2. /api/dashboard derives identity from the VERIFIED session cookie,
 *    never from the request body. The previous shape accepted any email
 *    in the POST body (rate-limited only), letting anyone enumerate any
 *    customer's scan history, repos scanned, and total spend.
 *
 * Source-text tests, same convention as tests/payment-gate-scan-routes.test.js —
 * Next.js route handlers can't be require()'d outside the Next build.
 */

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const CHECKOUT_PAGE = path.resolve(__dirname, '..', 'website', 'app', 'checkout', 'page.tsx');
const DASHBOARD_ROUTE = path.resolve(__dirname, '..', 'website', 'app', 'api', 'dashboard', 'route.ts');
const PLAYGROUND_PAGE = path.resolve(__dirname, '..', 'website', 'app', 'playground', 'page.tsx');

test('/checkout page exists (playground + scan upsell CTAs link to it)', () => {
  assert.ok(fs.existsSync(CHECKOUT_PAGE), 'website/app/checkout/page.tsx must exist — upsell surfaces link to /checkout?tier=...');
});

test('/checkout page POSTs /api/checkout and forwards to Stripe', () => {
  const src = fs.readFileSync(CHECKOUT_PAGE, 'utf8');
  assert.match(src, /fetch\("\/api\/checkout"/, 'must POST /api/checkout');
  assert.match(src, /checkoutUrl/, 'must follow the returned Stripe checkoutUrl');
  assert.match(src, /searchParams|URLSearchParams/, 'must read tier/repo from the query string');
});

test('playground upsell links still point at /checkout (the route the page now serves)', () => {
  const src = fs.readFileSync(PLAYGROUND_PAGE, 'utf8');
  assert.match(src, /\/checkout\?tier=/, 'playground must link to /checkout?tier=...');
});

test('scan_fix maps to the full engine suite in the shared dispatcher (no silent standard fallback)', () => {
  // "scan_fix" is a pricing tier, not an engine suite — getSuite() falls back
  // to the 45-module standard suite for unknown names, which quietly gave
  // $199 Scan+Fix customers a SHALLOWER scan than $99 Full customers. The
  // mapping moved from the route into scan-engine-dispatch.ts on 2026-08-18
  // so every hosted path (route, worker tick, Stripe job) shares it.
  const src = fs.readFileSync(
    path.resolve(__dirname, '..', 'website', 'app', 'lib', 'scan-engine-dispatch.ts'),
    'utf8'
  );
  assert.match(
    src,
    /(?:export\s+)?function engineSuiteForTier[\s\S]*?if \(tier === "nuclear"\) return "nuclear";\s*if \(tier === "quick"\) return "quick";\s*return "full";/,
    'engineSuiteForTier must map every CLI tier other than nuclear and quick (full, scan_fix, deterministic) to the "full" suite'
  );
  assert.match(src, /suite:\s*engineSuiteForTier\(tier\)/, 'runFullEngine must receive the mapped suite, not the raw tier');
});

test('/api/dashboard requires a verified customer session (no body-email lookup)', () => {
  const src = fs.readFileSync(DASHBOARD_ROUTE, 'utf8');
  assert.match(src, /accountFromToken\(/, 'must verify the session cookie through the one verified-account helper');
  assert.match(src, /emailNotVerified\(\)/, 'an unverified e-mail is refused (403), not queried');
  assert.match(src, /CUSTOMER_COOKIE_NAME/, 'must read the customer session cookie');
  assert.match(src, /status:\s*401/, 'must 401 when not signed in');
  assert.doesNotMatch(src, /body\.email/, 'must NOT read the lookup email from the request body — that allowed cross-customer scan-history enumeration');
  // The email used in the SQL lookup must come from the session payload.
  assert.match(src, /const email = account\.email;/, 'lookup email must come from the verified session account');
  assert.doesNotMatch(src, /session\.e\b/, 'the route never reads the raw session e-mail');
});

test('Continuous is org-flat: an active subscription on one repo covers sibling repos in the same org', async () => {
  const ledger = require('./helpers/schema-ledger');
  ledger.at(1); // continuous_subscriptions is the migration runner's (ADR-003)
  const store = require('../website/app/lib/continuous-subscription-store.js');
  const rows = [{ stripe_subscription_id: 'sub_1', stripe_customer_id: 'cus_1', repo_url: 'github.com/acme/api', status: 'active', current_period_end: null }];
  const queries = [];
  const sql = async (strings, ...vals) => { queries.push({ text: strings.join('?'), vals }); 
    return strings.join(' ').includes('SELECT') ? rows : []; };
  const hit = await store.findActiveByRepo(sql, 'https://github.com/acme/other-repo');
  assert.ok(hit, 'sibling repo in the same org must be covered (org-flat, Craig 2026-07-23)');
  const sel = queries.find(q => q.text.includes('SELECT'));
  assert.ok(sel.vals.includes('github.com/acme/%'), 'query must match by host/owner prefix');
  ledger.reset();
});

test('local MCP server has an empty gate — every stdio tool is free (KI #39)', () => {
  const src = fs.readFileSync(path.resolve(__dirname, '..', 'bin', 'gatetest-mcp.mjs'), 'utf8');
  assert.match(src, /const GATED_TOOLS = new Set\(\[\]\);/, 'GATED_TOOLS must stay empty — local tools run on the user\'s own machine');
  assert.doesNotMatch(src, /suite \|\| 'standard'\) !== 'quick'/, 'scan_local suite gate must not return');
});
