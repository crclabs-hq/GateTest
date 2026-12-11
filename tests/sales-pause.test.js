'use strict';

// SALES PAUSE — Craig 2026-10-01: "we havent built the scan & repair tool
// properly yet … build the switch and pause sales." No customer may be
// charged until the paid tiers deliver what the site says. These tests pin:
//   - the switch fails CLOSED (only an explicit "0" reopens checkout);
//   - POST /api/checkout refuses before it reads the body or reaches Stripe;
//   - it is the ONLY place a Stripe Checkout Session is created, so no other
//     route can take money around the switch;
//   - every page that calls checkout says "not on sale" instead of selling.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const APP = path.join(ROOT, 'website', 'app');
const { salesPaused, salesPausedBody, SALES_PAUSED_MESSAGE } = require(path.join(APP, 'lib', 'sales-pause.js'));
const read = (rel) => fs.readFileSync(path.join(APP, rel), 'utf8');

function walk(dir, out = []) {
  for (const name of fs.readdirSync(dir)) {
    if (name === 'node_modules' || name === '__tests__') continue;
    const full = path.join(dir, name);
    if (fs.statSync(full).isDirectory()) walk(full, out);
    else if (/\.(ts|tsx|js)$/.test(name)) out.push(full);
  }
  return out;
}

describe('sales pause switch', () => {
  it('fails closed: unset, blank, "1", "false", "no" and typos all keep sales paused', () => {
    for (const v of [undefined, '', ' ', '1', 'true', 'false', 'no', 'off', 'O', '00', 'paused']) {
      assert.equal(salesPaused({ GATETEST_SALES_PAUSED: v }), true, `value ${JSON.stringify(v)} must keep sales paused`);
    }
    assert.equal(salesPaused({}), true);
  });

  it('only an explicit "0" reopens checkout (control)', () => {
    assert.equal(salesPaused({ GATETEST_SALES_PAUSED: '0' }), false);
    assert.equal(salesPaused({ GATETEST_SALES_PAUSED: ' 0\n' }), false);
  });

  it('the refusal says what is true and points to the free scan', () => {
    const body = salesPausedBody();
    assert.equal(body.code, 'sales_paused');
    assert.equal(body.error, SALES_PAUSED_MESSAGE);
    assert.match(SALES_PAUSED_MESSAGE, /not on sale/);
    assert.match(SALES_PAUSED_MESSAGE, /free scan/);
  });
});

describe('POST /api/checkout enforces it first', () => {
  const src = read('api/checkout/route.ts');
  const post = src.slice(src.indexOf('export async function POST'));

  it('the pause check is the first statement — before the Stripe key, the body and the rate limiter', () => {
    const pauseAt = post.indexOf('if (salesPaused())');
    assert.ok(pauseAt > 0, 'POST must check salesPaused()');
    for (const later of ['STRIPE_SECRET_KEY', 'req.json()', '_checkoutLimiter.guard', '/v1/checkout/sessions']) {
      assert.ok(post.indexOf(later) > pauseAt, `${later} must come after the pause check`);
    }
    assert.match(post.slice(pauseAt, pauseAt + 200), /salesPausedBody\(\), \{ status: 503/);
  });

  it('POST /api/checkout is the only place a Stripe Checkout Session is created', () => {
    const creators = [];
    for (const f of walk(APP)) {
      const s = fs.readFileSync(f, 'utf8');
      // A session is CREATED by POSTing to /v1/checkout/sessions with no id;
      // reading one back (/v1/checkout/sessions/${id}) is fine.
      if (/["'`](?:https:\/\/api\.stripe\.com)?\/v1\/checkout\/sessions["'`]/.test(s)) creators.push(path.relative(APP, f).split(path.sep).join("/"));
    }
    // lib/stripe-checkout.js is the test-only twin of the route; it is gated too.
    // lib/no-slop-gate-checkout.js builds the No-Slop Gate subscription session (ADR-011);
    // its route and the builder itself both check the switch first.
    assert.deepEqual(creators.sort(), ['api/checkout/route.ts', 'lib/no-slop-gate-checkout.js', 'lib/stripe-checkout.js'].sort(),
      'a new Checkout Session creator must go through lib/sales-pause.js');
    assert.match(read('lib/stripe-checkout.js'), /salesPaused\(/, 'the twin is gated as well');
    assert.match(read('lib/no-slop-gate-checkout.js'), /if \(salesPaused\(/, 'the No-Slop Gate session builder is gated');
    const nsRoute = read('api/no-slop-gate/checkout/route.ts');
    const nsPost = nsRoute.slice(nsRoute.indexOf('export async function POST'));
    assert.ok(nsPost.indexOf('if (salesPaused())') > 0, 'the No-Slop Gate route checks salesPaused() first');
    for (const later of ['req.json()', '_checkoutLimiter.guard', 'createNoSlopCheckoutSession']) {
      assert.ok(nsPost.indexOf(later) > nsPost.indexOf('if (salesPaused())'), `${later} must come after the pause check`);
    }
  });
});

describe('pages say "not on sale" instead of selling', () => {
  it('GET /api/sales-status reports the switch and is never cached', () => {
    const src = read('api/sales-status/route.ts');
    assert.match(src, /salesPaused\(\)/);
    assert.match(src, /no-store/);
  });

  it('every page that calls /api/checkout reads the sales status or handles the refusal', () => {
    const callers = walk(APP).filter((f) => /\.tsx$/.test(f) && fs.readFileSync(f, 'utf8').includes('fetch("/api/checkout"') || fs.readFileSync(f, 'utf8').includes("fetch('/api/checkout'"));
    assert.ok(callers.length >= 4, `control: found ${callers.length} checkout callers`);
    for (const f of callers) {
      const s = fs.readFileSync(f, 'utf8');
      assert.ok(/useSalesStatus\(|useSalesGate\(|sales_paused/.test(s), `${path.relative(APP, f)} must say when sales are paused`);
    }
  });

  it('every page that links to /checkout?tier= hides or replaces the link while paused', () => {
    const linkers = walk(APP).filter((f) => /\.tsx$/.test(f) && fs.readFileSync(f, 'utf8').includes('/checkout?tier='));
    assert.ok(linkers.length >= 1, 'control: the playground links to /checkout');
    for (const f of linkers) {
      // The /checkout page itself shows the server's sales_paused refusal.
      assert.match(fs.readFileSync(f, 'utf8'), /useSalesStatus\(|useSalesGate\(|<SalesGate\b|PaidOnly|"sales_paused"/, `${path.relative(APP, f)} must read the sales status`);
    }
  });

  it('the price table (home + /pricing) carries the paused notice', () => {
    assert.match(read('components/v2/Pricing.tsx'), /<SalesLine /);
    assert.match(read('components/ScanCta.tsx'), /readSalesState\(/);
  });

  it('the switch is listed in the secrets catalogue and .env.example (closed)', () => {
    const cat = require(path.join(APP, 'lib', 'env-catalogue.js'));
    assert.ok(cat.OPTIONAL.includes('GATETEST_SALES_PAUSED'));
    assert.match(fs.readFileSync(path.join(ROOT, 'website', '.env.example'), 'utf8'), /^GATETEST_SALES_PAUSED=1$/m);
  });
});

// ONE GATE FOR EVERY PAID PROMPT (docs/onboarding-audit/05-synthesis.md, PR 5).
// Before this, six onboarding surfaces sold through the pause: the /web
// paywall ("Unlock for $29"), the /scan/preview upsells, /github/setup and
// /github/installed, the quickstart "See pricing", the dashboard CTA, and
// /checkout showed its price before asking the server. The Playwright journey
// website/e2e/onboarding-sales-pause-single-gate.spec.ts proves the rendered
// pages; these pin the wiring so a new surface cannot skip the gate.
describe('one sales gate for every paid prompt', () => {
  const { SALES_PAUSED_LINE, SALES_UNKNOWN_LINE } = require(path.join(APP, 'lib', 'sales-pause.js'));
  const SELLING = /\$|Unlock|See pricing|Sign in to fix|charged upfront/i;

  it('the paused and cannot-tell lines sell nothing and point at the free paths', () => {
    for (const line of [SALES_PAUSED_LINE, SALES_UNKNOWN_LINE]) {
      assert.doesNotMatch(line, SELLING);
      assert.match(line, /free scan, App and CLI keep working/);
    }
  });

  it('one client read of /api/sales-status: only useSalesStatus.ts fetches it', () => {
    const readers = walk(APP)
      .filter((f) => /\.(ts|tsx|js)$/.test(f) && !f.includes(`${path.sep}api${path.sep}`))
      .filter((f) => /fetch\(\s*["'`]\/api\/sales-status/.test(fs.readFileSync(f, 'utf8')))
      .map((f) => path.relative(APP, f).split(path.sep).join('/'));
    assert.deepEqual(readers, ['components/useSalesStatus.ts']);
  });

  it('the gate fails closed: children render only when sales are known to be open', () => {
    const gate = read('components/SalesGate.tsx');
    assert.match(gate, /if \(gate\.state === "open"\) return <>\{children\}<\/>;/);
    assert.match(gate, /loading = null/, 'nothing paid flashes while the status loads');
    const hook = read('components/useSalesStatus.ts');
    assert.match(hook, /\{ state: "unknown"; reason: string \}/, 'an unreadable status is "cannot tell", not "open"');
  });

  it('every onboarding paid surface goes through the gate', () => {
    const surfaces = [
      'components/url-scan-flow-cards.tsx', // /web paywall + recommendation price
      'web/page.tsx',                        // /web price table
      'scan/preview/PreviewResults.tsx',     // /scan/preview upsells
      'github/setup/page.tsx',
      'github/installed/page.tsx',
      'components/NewScanLink.tsx',          // dashboard / intelligence / checkout-cancel CTA
      'checkout/page.tsx',
      'pricing/page.tsx',                    // the "charged upfront" lede
    ];
    for (const rel of surfaces) {
      assert.match(read(rel), /<SalesGate\b|useSalesGate\(|<PaidOnly\b/, `${rel} must read the one sales gate`);
    }
  });

  it('the /pricing lede says "charged upfront at checkout" only inside PaidOnly', () => {
    // The e2e "pricing-lede · sales open" case cannot open sales from the
    // browser since /pricing renders from the server switch (804731d5), so the
    // open-state copy is pinned here: the sentence exists, and it sits inside
    // <PaidOnly>, whose open/closed rendering tests/scan-cta.test.js covers.
    // Scope: the rendered hero lede (the `lede={...}` prop). The page's
    // metadata description is a separate surface and is not judged here.
    const page = read('pricing/page.tsx');
    const ledeProp = page.match(/lede=\{([\s\S]*?)\n\s*\}\n\s*\/>/);
    assert.ok(ledeProp, 'pricing/page.tsx passes a lede to its hero');
    const gated = ledeProp[1].match(/<PaidOnly>([\s\S]*?)<\/PaidOnly>/);
    assert.ok(gated, 'the lede wraps a block in <PaidOnly>');
    assert.match(gated[1], /charged upfront at checkout/, 'the open-state lede is inside the gate');
    const outside = ledeProp[1].replace(/<PaidOnly>[\s\S]*?<\/PaidOnly>/g, '');
    assert.doesNotMatch(outside, /charged upfront/i, 'no charging sentence in the lede outside the gate');
    // control: the same probe flags the sentence when it is moved out of the gate
    const leaked = 'plan. Everything is charged upfront at checkout. <PaidOnly>x</PaidOnly>';
    assert.match(leaked.replace(/<PaidOnly>[\s\S]*?<\/PaidOnly>/g, ''), /charged upfront/i);
  });

  it('the /blog/[slug] CTA hides "Pay per scan" inside PaidOnly when sales are paused', () => {
    const page = read('blog/[slug]/page.tsx');
    const gated = page.match(/<PaidOnly\b[^>]*>([\s\S]*?)<\/PaidOnly>/);
    assert.ok(gated, 'blog/[slug]/page.tsx wraps its paid CTA copy in <PaidOnly>');
    assert.match(gated[1], /Pay per scan/i, 'the open-state "Pay per scan" copy sits inside <PaidOnly>');
    const outside = page.replace(/<PaidOnly\b[^>]*>[\s\S]*?<\/PaidOnly>/g, '');
    assert.doesNotMatch(outside, /Pay per scan/i, 'no "Pay per scan" copy outside <PaidOnly>');
    // control: the same probe flags "Pay per scan" when moved outside <PaidOnly>
    const leaked = '125 modules. Pay per scan — no subscription required. <PaidOnly>x</PaidOnly>';
    assert.match(leaked.replace(/<PaidOnly\b[^>]*>[\s\S]*?<\/PaidOnly>/g, ''), /Pay per scan/i);
  });

  it('the quickstart sells nothing at all, so it needs no gate (onboarding PR 8)', () => {
    // PR 8 (#997) removed the quickstart's last paid prompts (the "See
    // pricing" CTA and the upgrade-tiers sentence), so it left the gated
    // list above. This control keeps it honest: if a paid prompt returns,
    // either gate it (move the file back up) or this fails.
    const src = read('quickstart/page.tsx');
    // \$\d (not bare \$) so the page's template literals stay legal while a
    // returning "$29"-style price is caught; \/pricing covers both the hash
    // anchor and a bare /pricing href.
    assert.doesNotMatch(src, /See pricing|Unlock|charged upfront|\/pricing|#pricing|Upgrade tiers|\$\d/i);
    assert.doesNotMatch(src, /<SalesGate\b|useSalesGate\(/, 'a gate with nothing to gate is dead code');
  });

  it('the playground prices render only through the gate, never while loading or unreadable (onboarding PR 3)', () => {
    // Review of #6505: the upgrade card read `salesPaused ? message : prices`,
    // so a loading or unreadable switch (state "loading" / "unknown") showed
    // $99 / $199 / $399. Every price on the page must sit inside <SalesGate>,
    // whose children render only for state "open".
    // The upgrade card moved to its own component (2026-11-22); the page and the card are one surface.
    const src = read('playground/page.tsx') + '\n' + read('playground/_components/UpgradeCard.tsx');
    // A price is a typed dollar figure or a catalog lookup (price("full"), GT-C.3).
    const prices = [...src.matchAll(/\$\d+|\bprice\("[a-z_]+"\)/g)].map((m) => m.index);
    assert.ok(prices.length >= 3, `control: the playground still names its three prices (found ${prices.length})`);
    for (const at of prices) {
      const open = src.lastIndexOf('<SalesGate', at);
      const close = src.lastIndexOf('</SalesGate>', at);
      assert.ok(open !== -1 && open > close, `the price at offset ${at} is outside <SalesGate>`);
    }
    assert.doesNotMatch(src, /salesPaused \? \(/, 'a paused-or-else branch sells while the switch is loading or unreadable');
  });

  it('the playground "Sign in to fix" prompt is at least a 24 px target (onboarding PR 3)', () => {
    const src = read('playground/page.tsx');
    const at = src.indexOf('href="/api/auth/github"');
    assert.ok(at !== -1, 'control: the playground still offers the sign-in prompt');
    const tag = src.slice(at, src.indexOf('>', at));
    assert.match(tag, /className="[^"]*\bmin-h-(?:6|11)\b/, 'the sign-in prompt must be at least 24 px tall');
  });

  it('the dashboard never links a CTA to the price table except through the gate', () => {
    for (const rel of ['dashboard/page.tsx', 'dashboard/intelligence/page.tsx', 'checkout/cancel/page.tsx']) {
      const src = read(rel);
      const hrefs = src.match(/href=["'{`][^"'}`]*#pricing/g) || [];
      assert.deepEqual(hrefs, [], `a literal /#pricing href in ${rel} bypasses the gate`);
      assert.match(src, /NewScanLink/, `${rel} goes through the gated link`);
    }
    const gated = read('components/NewScanLink.tsx');
    assert.match(gated, /gate\.state === "open" \? "\/#pricing" : "\/playground"/);
  });

  it('/checkout shows no price and makes no POST until the gate is open', () => {
    const src = read('checkout/page.tsx');
    assert.match(src, /<SalesGate loading=\{<CheckingSales \/>\} closed=\{<CheckoutClosed \/>\}>\s*<CheckoutOpen \/>/);
    const closed = src.slice(src.indexOf('function CheckoutClosed'), src.indexOf('function CheckoutOpen'));
    assert.ok(closed.length > 0);
    assert.doesNotMatch(closed, /formatPrice|fetch\(/, 'the closed view neither prices nor posts');
  });

  it('the retired /api/scan/preview names no price, tier or checkout', () => {
    const src = read('api/scan/preview/route.ts');
    const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    assert.doesNotMatch(code, /\$\d|upgradePath|checkoutHint|price:|Upgrade to/);
    assert.match(code, /nextStep: freeNextStep\(/);
  });

  it('the /api/scan/url answer carries no price either (control: it never did)', () => {
    const code = read('api/scan/url/route.ts');
    assert.doesNotMatch(code, /\$\d|price|checkout/i);
  });
});
