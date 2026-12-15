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
  it('15 self-serve SKUs offer checkout (with lookup keys) while enterprise, appliance and M&A stay contact-only', () => {
    const checkoutSkus = cat.ALL_SKUS.filter((s) => s.sale === 'checkout');
    assert.equal(checkoutSkus.length, 15);
    for (const s of checkoutSkus) {
      assert.ok(s.stripeLookupKey, `${s.id} must carry a Stripe lookup key`);
    }
    for (const id of ['starter', 'growth', 'scale', 'agency-wp', 'appsec-cloud', 'sovereign-compliance']) {
      const s = cat.sku(id);
      assert.equal(s.sale, 'checkout', id);
      assert.ok(s.checkoutTier && TIERS[s.checkoutTier], `${id} must wire into TIERS`);
    }
    for (const s of [cat.sku('enterprise'), cat.APPLIANCE, ...cat.MA_PACKS]) {
      assert.equal(s.sale, 'contact', s.id);
      assert.equal(s.checkoutTier, undefined, s.id);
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
]);
// website/app/data/competitor-prices.json holds other vendors' list prices as dollar strings in
// incumbents[].note; those cannot live in our catalog. Exempt by exact path only: a GateTest price
// typed into any other file (a sibling in website/app/data/ included) is still flagged. The file's
// own `gatetest.tiers` block is numeric and is NOT exempt from drift: a test below pins it to the catalog.
const COMPETITOR_PRICE_FILES = new Set(['website/app/data/competitor-prices.json']);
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

function isExempt(rel) {
  return SKIP_FILES.has(rel) || COMPETITOR_PRICE_FILES.has(rel) || SKIP_PREFIXES.some((p) => rel.startsWith(p));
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
  it('control: competitor price data is exempt, a GateTest price in a sibling data file is not', () => {
    assert.equal(isExempt('website/app/data/competitor-prices.json'), true);
    assert.equal(isExempt('website/app/data/other-prices.json'), false);
    assert.equal(isExempt('website/app/data/competitor-prices.json.bak'), false);
    // The exempt file really carries third-party dollar strings the scan would flag...
    const real = fs.readFileSync(path.join(ROOT, 'website/app/data/competitor-prices.json'), 'utf8');
    assert.ok(strayPrices(real).length > 0, 'positive control: the file would be flagged if scanned');
    // ...and a stale GateTest price in a non-exempt data file is still reported.
    assert.deepEqual(strayPrices('{ "note": "GateTest Full Scan $119" }'), ['1: $119']);
  });
  it('competitor-prices.json gatetest.tiers equals the catalog ladder (no silent drift)', () => {
    const data = JSON.parse(fs.readFileSync(path.join(ROOT, 'website/app/data/competitor-prices.json'), 'utf8'));
    const want = ['starter', 'growth', 'scale'].map((id) => ({ id, monthlyUsd: cat.ALL_SKUS.find((x) => x.id === id).priceCents / 100 }));
    assert.deepEqual(data.gatetest.tiers.map((t) => ({ id: t.id, monthlyUsd: t.monthlyUsd })), want);
    assert.deepEqual(want.map((t) => t.monthlyUsd), [149, 399, 899]);
  });
  it('website/app and the Marketplace listing carry no price outside the catalog', () => {
    const files = [...walk(path.join(ROOT, 'website/app'), []), path.join(ROOT, 'integrations/marketplace/listing.md')];
    const bad = [];
    for (const f of files) {
      const rel = path.relative(ROOT, f).split(path.sep).join('/');
      if (isExempt(rel)) continue;
      const hits = strayPrices(fs.readFileSync(f, 'utf8'));
      if (hits.length) bad.push(`${rel} -> ${hits.slice(0, 3).join(', ')}`);
    }
    assert.deepEqual(bad, [], 'stale or typed prices; import them from lib/product-catalog.ts');
  });
});

// --- 4. names, tax code, Stripe price ids, support facts and Terms follow the catalog (GT-C.3) ---------
const termsDir = path.join(ROOT, 'website/app/legal/terms');
const termsSrc = (f) => fs.readFileSync(path.join(termsDir, f), 'utf8');
const facts = JSON.parse(fs.readFileSync(path.join(ROOT, 'website/app/data/support-facts.json'), 'utf8')).facts;

/** Mismatches between what a surface states for a SKU and what the catalog holds. */
function skuDrift(s, stated) {
  const bad = [];
  if (stated.name !== undefined && stated.name !== s.name) bad.push(`name ${stated.name} != ${s.name}`);
  if (stated.priceCents !== undefined && stated.priceCents !== s.priceCents) bad.push(`price ${stated.priceCents} != ${s.priceCents}`);
  return bad;
}
describe('names, tax code, price ids and copy follow the catalog', () => {
  it('control: skuDrift flags a planted wrong name or price and passes the real one', () => {
    const s = cat.sku('quick');
    assert.deepEqual(skuDrift(s, { name: s.name, priceCents: s.priceCents }), []);
    assert.equal(skuDrift(s, { name: 'Quick Scan Pro' }).length, 1);
    assert.equal(skuDrift(s, { priceCents: s.priceCents + 100 }).length, 1);
  });
  it('checkout TIERS names equal the catalog names (strict: no allowed drift)', () => {
    for (const [key, t] of Object.entries(TIERS)) {
      const s = cat.ALL_SKUS.find((x) => x.checkoutTier === key);
      assert.deepEqual(skuDrift(s, { priceCents: t.priceInCents }), [], key);
      assert.deepEqual(skuDrift(s, { name: t.name }), [], key);
    }
  });
  it('the Terms price table reads only tier names and prices the catalog holds (read-only; legal copy is owner-only)', () => {
    // terms-content.ts renders `usd(T.<k>.priceInCents)`; terms-facts.ts maps T.<k> to TIERS.<tier>; TIERS reads the catalog.
    const map = Object.fromEntries([...termsSrc('terms-facts.ts').matchAll(/^\s+(\w+): TIERS\.(\w+),/gm)].map((m) => [m[1], m[2]]));
    const used = [...new Set([...termsSrc('terms-content.ts').matchAll(/T\.(\w+)\.priceInCents/g)].map((m) => m[1]))];
    assert.ok(used.length >= 6, 'positive control: the Terms table read as empty');
    for (const k of used) {
      assert.ok(map[k] && TIERS[map[k]], `Terms uses T.${k}, which is not a checkout tier`);
      const s = cat.ALL_SKUS.find((x) => x.checkoutTier === map[k]);
      assert.deepEqual(skuDrift(s, { name: TIERS[map[k]].name, priceCents: TIERS[map[k]].priceInCents }), [], k);
    }
    for (const f of fs.readdirSync(termsDir).filter((n) => n.endsWith('.ts'))) {
      assert.deepEqual(termsSrc(f).split('\n').filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n').match(/US\$[0-9]/g) || [], [], `${f} types a price; the table must read the catalog`);
    }
    assert.ok(/US\$[0-9]/.test('<td>US$119</td>'), 'control: the typed-price scan fires on a planted literal');
    assert.equal(skuDrift(cat.sku('quick'), { priceCents: 11900 }).length, 1, 'control: a stale Terms price is flagged');
  });
  it('support facts price.<tier> state the catalog price and carry the catalog name', () => {
    for (const [key] of Object.entries(TIERS)) {
      const f = facts.find((x) => x.id === `price.${key}`);
      const s = cat.ALL_SKUS.find((x) => x.checkoutTier === key);
      assert.ok(f, `no support fact price.${key}`);
      assert.ok(f.names.includes(s.name), `${key} fact lacks its checkout name (catalog: ${s.name})`);
      assert.ok(f.claims.includes(`money:${s.priceCents / 100}`), `${key} fact states another price`);
    }
    assert.ok(!facts.find((x) => x.id === 'price.quick').claims.includes('money:119'), 'control: a stale claim is absent');
  });
  it('the Stripe tax code has one home: the catalog; the sync script reads it', () => {
    assert.match(cat.STRIPE_TAX_CODE, /^txcd_[0-9]{8}$/);
    assert.equal(require('../scripts/stripe/sandbox-catalog-sync.js').TAX_CODE, cat.STRIPE_TAX_CODE);
    const typed = (t) => /txcd_[0-9]{8}/.test(t);
    assert.ok(typed("const X = 'txcd_10103001';"), 'control: the scan sees a typed tax code');
    const files = [...walk(path.join(ROOT, 'website/app'), []), ...walk(path.join(ROOT, 'scripts/stripe'), [])]
      .map((f) => path.relative(ROOT, f).split(path.sep).join('/'))
      .filter((r) => r !== 'website/app/lib/product-catalog.ts' && typed(fs.readFileSync(path.join(ROOT, r), 'utf8')));
    assert.deepEqual(files, [], 'tax code typed outside the catalog');
  });
  it('Stripe price ids: none invented, lookup key in test, live fails closed when unset, ids win when set', () => {
    for (const s of cat.ALL_SKUS) assert.equal(s.stripePriceIds, undefined, `${s.id}: an id was committed; owner supplies ids`);
    const s = cat.sku('quick');
    assert.deepEqual(cat.stripePriceRef(s, 'test'), { lookupKey: s.stripeLookupKey });
    assert.throws(() => cat.stripePriceRef(s, 'live'), /no live Stripe price id/);
    assert.throws(() => cat.stripePriceRef({ ...s, stripeLookupKey: undefined }, 'test'), /no test Stripe price id/);
    assert.deepEqual(cat.stripePriceRef({ ...s, stripePriceIds: { live: 'price_planted' } }, 'live'), { id: 'price_planted' });
  });
});
