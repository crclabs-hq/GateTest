// =============================================================================
// PRODUCT CATALOG SYNC (GT-C.3 / GT-C.9) - one catalog, every surface imports it.
// =============================================================================
// website/app/lib/product-catalog.ts is the ONE home of every price, committer
// cap and sale mode (D-C1 + D-C4, Craig 2026-12-09/10). This file:
//   1. holds the approved ladder as the expectation (a catalog edit is a
//      deliberate, reviewed change here too),
//   2. checks catalog integrity (unique ids and Stripe lookup keys, checkout
//      SKUs match TIERS, only fulfillable SKUs may sell, every pack classed),
//   3. fails when a shipped surface states a dollar figure the catalog does
//      not hold (a stale "$99" survives only by being a catalog price).
// Control pair: the scanner must catch a planted stale price and stay quiet on
// a catalog price (section 3 controls).
// =============================================================================

'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const cat = require('../website/app/lib/product-catalog.ts');
const { TIERS } = require('../website/app/lib/checkout-tiers.ts');

const APPROVED = {
  starter: [14900, 'month', 10], growth: [39900, 'month', 30], scale: [89900, 'month', 60], enterprise: [200000, 'month', 100],
  'sovereign-appliance': [10000000, 'year', undefined],
  web_scan: [3900, null], wp_health: [3900, null], quick: [4900, null], full: [14900, null], scan_fix: [29900, null], nuclear: [59900, null],
  'agency-wp': [9900, 'month'], 'appsec-cloud': [19900, 'month'], 'sovereign-compliance': [29900, 'month'],
  'tech-dd-license': [490000, null], 'mergers-dataroom': [490000, null], 'ma-bundle': [790000, null],
};

describe('catalog holds the approved ladder (D-C1 + D-C4)', () => {
  for (const [id, [cents, interval, cap]] of Object.entries(APPROVED)) {
    it(`${id} is ${cents} cents per ${interval || 'one-time'}`, () => {
      const s = cat.sku(id);
      assert.equal(s.priceCents, cents);
      assert.equal(s.interval, interval);
      if (cap !== undefined) assert.equal(s.committerCap, cap);
    });
  }
  it('Enterprise and the appliance are "from" prices, contact only', () => {
    for (const id of ['enterprise', 'sovereign-appliance']) {
      assert.equal(cat.sku(id).from, true);
      assert.equal(cat.sku(id).sale, 'contact');
    }
  });
});

describe('catalog integrity', () => {
  it('ids and Stripe lookup keys are unique; prices are whole positive cents', () => {
    const ids = cat.ALL_SKUS.map((s) => s.id);
    assert.equal(new Set(ids).size, ids.length);
    const keys = cat.ALL_SKUS.map((s) => s.stripeLookupKey).filter(Boolean);
    assert.equal(new Set(keys).size, keys.length);
    for (const k of keys) assert.match(k, /^gatetest_[a-z0-9_]+$/);
    for (const s of cat.ALL_SKUS) {
      assert.ok(Number.isInteger(s.priceCents) && s.priceCents > 0, s.id);
      assert.ok(['checkout', 'waitlist', 'contact'].includes(s.sale), s.id);
      assert.ok(s.includes.length > 0, s.id);
    }
  });
  it('only SKUs that checkout fulfils today may use sale "checkout"; they match TIERS', () => {
    for (const s of cat.ALL_SKUS) {
      if (s.sale === 'checkout' && s.checkoutTier) {
        assert.ok(TIERS[s.checkoutTier], `${s.id} names a missing tier`);
        assert.equal(TIERS[s.checkoutTier].priceInCents, s.priceCents, s.id);
      } else {
        assert.equal(s.checkoutTier, undefined, `${s.id} is not sold by checkout and must not name a tier`);
      }
    }
    for (const [key, t] of Object.entries(TIERS)) {
      const owner = cat.ALL_SKUS.find((s) => s.checkoutTier === key);
      assert.ok(owner, `TIERS.${key} has no catalog SKU`);
      assert.equal(t.priceInCents, owner.priceCents);
    }
  });
  it('org plans, packs, M&A and the appliance never offer checkout (waitlist or contact)', () => {
    for (const s of [...cat.ORG_PLANS, cat.APPLIANCE, ...cat.PACK_SUITES, ...cat.MA_PACKS]) {
      assert.notEqual(s.sale, 'checkout', s.id);
    }
  });
  it('every pack in the pack catalog is classed into a suite or M&A', () => {
    const packs = JSON.parse(fs.readFileSync(path.join(ROOT, 'website/app/data/pack-catalog.json'), 'utf8'));
    const list = Array.isArray(packs) ? packs : packs.packs || Object.values(packs);
    const ids = list.map((p) => p.id).filter(Boolean);
    assert.ok(ids.length >= 10, 'pack catalog read as empty');
    for (const id of ids) assert.ok(cat.PACK_SUITE_OF[id], `pack ${id} has no suite`);
  });
  it('usd/priceLine format by integer arithmetic', () => {
    assert.equal(cat.usd(14900), '$149');
    assert.equal(cat.usd(10000000), '$100,000');
    assert.equal(cat.usd(4950), '$49.50');
    assert.equal(cat.price('enterprise'), 'from $2,000/mo');
    assert.equal(cat.price('sovereign-appliance'), 'from $100,000/yr');
  });
});

// --- 3. no shipped surface states a price the catalog does not hold ---------
const SKIP_DIRS = new Set(['node_modules', '.next', 'legal', 'admin']);
const EXT = new Set(['.ts', '.tsx', '.js', '.mjs', '.json', '.md', '.mdx', '.txt']);
const SKIP_FILES = new Set([
  'website/app/data/support-facts.json', // generated from the catalog; tests/support-facts.test.js keeps it fresh
  'website/app/lib/product-catalog.ts',
  'website/app/data/competitor-prices.json', // third-party vendor list prices for /compare, not GateTest prices
]);
const SKIP_PREFIXES = ['website/app/lib/pentest/']; // dormant probe code; no route or tier calls it
// Dollar figures that are not product prices, each with its reason.
const NOT_A_PRICE = [
  { re: /AI Review Allowance \(\$10\/mo/, why: 'the monthly AI allowance, not a price' },
  { re: /\$5,000 to \$100,000 per month/, why: 'card-network fine range quoted in the PCI regulation page' },
  { re: /(?:Civil penalties|fineRange)/, why: 'statutory penalty amounts on the regulation pages' },
];
const CATALOG_DOLLARS = new Set(cat.ALL_SKUS.map((s) => cat.usd(s.priceCents)));
const MONEY = /\$[0-9](?:[0-9]|,[0-9]{3})*(?:\.[0-9]{2})?/g;

function strayPrices(text) {
  const out = [];
  text.split('\n').forEach((line, i) => {
    if (/^\s*(\/\/|\*|\/\*)/.test(line)) return; // comments are not rendered
    if (NOT_A_PRICE.some((n) => n.re.test(line))) return;
    for (const m of line.match(MONEY) || []) {
      if (/^\$0(\.00)?$/.test(m)) continue; // zero is "free", not a price
      if (/^\$[0-9]$/.test(m)) continue; // $1 / $2: regex back-references and SQL placeholders
      if (!CATALOG_DOLLARS.has(m.replace(/[.,]$/, ''))) out.push(`${i + 1}: ${m}`);
    }
  });
  return out;
}

function walk(dir, acc) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(e.name)) continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) walk(full, acc);
    else if (EXT.has(path.extname(e.name))) acc.push(full);
  }
  return acc;
}

describe('shipped surfaces state only catalog prices', () => {
  it('control: the scanner flags a stale price and passes a catalog price', () => {
    assert.deepEqual(strayPrices('<p>Full Scan $119</p>'), ['1: $119']);
    assert.deepEqual(strayPrices('<p>Full Scan $149</p>'), []);
    assert.deepEqual(strayPrices('// legacy $119 note'), []);
  });
  it('website/app and the Marketplace listing carry no price outside the catalog', () => {
    const files = [...walk(path.join(ROOT, 'website/app'), []), path.join(ROOT, 'integrations/marketplace/listing.md')];
    const bad = [];
    for (const f of files) {
      const rel = path.relative(ROOT, f).split(path.sep).join('/');
      if (SKIP_FILES.has(rel) || SKIP_PREFIXES.some((p) => rel.startsWith(p))) continue;
      const hits = strayPrices(fs.readFileSync(f, 'utf8'));
      if (hits.length) bad.push(`${rel} -> ${hits.slice(0, 3).join(', ')}`);
    }
    assert.deepEqual(bad, [], 'stale or typed prices; import them from lib/product-catalog.ts');
  });
});
