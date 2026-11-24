// =============================================================================
// THE PRODUCT PAGES (/product, /product/<tier>) SELL THE PRODUCT HONESTLY
// =============================================================================
// Craig 2026-11-24: one page per scan tier plus Continuous, in the approved
// design. These pages carry three standing rules, pinned here:
//   1. Every count is imported (lib/module-count.ts), never typed: a typed
//      "88 modules" is the drift module-count-sync exists to stop (Doctrine 4).
//   2. No price is typed. Paid plans are on sale (Craig 2026-11-24): each page
//      carries its price and a buy link, both behind PaidOnly (the one sales
//      switch) through components/BuyLink.tsx, with the free scan still the
//      primary action. A paused page shows neither.
//   3. Each page names what it does not do, including that mutation and chaos
//      run only through the GitHub Action (CLAUDE.md PRICING honesty note).
// Control pair: the checker below is run against a deliberately bad sample
// first, so a silent regex cannot pass the real files.
// =============================================================================
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const DIR = path.resolve(__dirname, '..', 'website', 'app', 'product');
const SLUGS = ['quick-scan', 'full-scan', 'scan-and-fix', 'forensic', 'continuous'];
const read = (f) => fs.readFileSync(path.join(DIR, f), 'utf8');

/** Problems in a copy source: typed counts, typed prices, ungated checkout links. */
function copyProblems(src) {
  const out = [];
  if (/\b\d{2,3}\s*(?:-|\s)?\s*modules?\b/i.test(src)) out.push('typed module count');
  if (/\$\s?\d/.test(src.replace(/\$\{/g, ''))) out.push('typed price');
  if (/\/checkout\?tier=|\b(buy now|add to cart|subscribe now)\b/i.test(src)) out.push('ungated checkout promise');
  return out;
}

describe('product pages: the checker itself (control pair)', () => {
  it('flags a typed count, a typed price and a checkout promise', () => {
    assert.deepStrictEqual(copyProblems('Runs 88 modules for $99. Buy now: /checkout?tier=full.'), [
      'typed module count', 'typed price', 'ungated checkout promise',
    ]);
  });
  it('stays quiet on imported counts and plain copy', () => {
    assert.deepStrictEqual(copyProblems('`${HOSTED_FULL_SCAN_MODULES} of the ${TOTAL_MODULES} modules`. Run the free scan.'), []);
  });
});

describe('product pages: routes and data', () => {
  const data = read('product-data.ts');

  it('every tier has a route that renders the shared template for its own slug', () => {
    for (const slug of SLUGS) {
      const page = read(path.join(slug, 'page.tsx'));
      assert.ok(page.includes(`productMetadata("${slug}")`), `${slug}: metadata`);
      assert.ok(page.includes(`<ProductPage slug="${slug}" />`), `${slug}: template`);
      assert.ok(data.includes(`slug: "${slug}"`), `${slug}: defined in product-data.ts`);
    }
  });

  it('the index lists every tier from the one definition', () => {
    const idx = read('page.tsx');
    assert.ok(idx.includes('PRODUCTS.map'));
    assert.ok(idx.includes('contentMetadata'));
    assert.ok(idx.includes('breadcrumbSchema'));
  });

  it('counts are imported from lib/module-count, with no typed counts or prices in any product file', () => {
    assert.ok(/from "@\/app\/lib\/module-count"/.test(data));
    for (const name of ['HOSTED_FULL_SCAN_MODULES', 'HOSTED_FORENSIC_SCAN_MODULES', 'HOSTED_QUICK_TIER_MODULES', 'TOTAL_MODULES']) {
      assert.ok(data.includes(name), `uses ${name}`);
    }
    const files = ['product-data.ts', 'ProductPage.tsx', 'ProductSamples.tsx', 'page.tsx', ...SLUGS.map((s) => path.join(s, 'page.tsx'))];
    for (const f of files) {
      const stripped = read(f).replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1');
      assert.deepStrictEqual(copyProblems(stripped), [], f);
    }
  });

  it('prices and buy links appear only behind PaidOnly (BuyLink), and the free scan stays the primary action', () => {
    const tpl = read('ProductPage.tsx');
    const idx = read('page.tsx');
    for (const src of [tpl, idx]) {
      assert.ok(src.includes('<PaidOnly'), 'price is gated');
      assert.ok(src.includes('FREE_SCAN_HREF') && src.includes('FREE_SCAN_LABEL'), 'free scan CTA');
      assert.ok(!src.includes('<ScanCta'), 'no price-bearing ScanCta');
    }
    assert.ok(tpl.includes('<BuyLink tier={p.tier}'), 'each tier page has its buy link');
    assert.ok(!/<Link[^>]*href=\{?[`"]\/checkout/.test(tpl), 'the buy link is never a bare Link');
    assert.ok(tpl.includes('offersWhenOpen'), 'Product JSON-LD carries offers only while sales are open');
  });

  it('every page states its limits, and the paid tiers say mutation and chaos run through the Action', () => {
    assert.ok(read('ProductPage.tsx').includes('pt-not-h'));
    const mutation = (data.match(/GitHub Action \(mutation: true, chaos: true\)/g) || []).length;
    assert.ok(mutation >= 1, 'mutation and chaos honesty note present');
    for (const slug of SLUGS) {
      const block = data.slice(data.indexOf(`slug: "${slug}"`), data.indexOf('next: {', data.indexOf(`slug: "${slug}"`)));
      assert.ok(block.includes('notIncluded'), `${slug}: notIncluded`);
      assert.ok(block.includes('faq:'), `${slug}: faq`);
      assert.ok(/MUTATION_CHAOS/.test(block), `${slug}: mutation and chaos named`);
    }
  });

  it('every page has breadcrumb, product and FAQ structured data', () => {
    const tpl = read('ProductPage.tsx');
    for (const s of ['breadcrumbSchema', 'faqSchema', '"@type": "Product"', 'canonicalUrl']) {
      assert.ok(tpl.includes(s), s);
    }
  });
});
