'use strict';

// =============================================================================
// Where customers actually meet the No-Slop Gate (ADR-011, PR B): the /pricing
// table, the Marketplace listing and the support fact sheet. The Sync Rule:
// the SKU is on every surface, and the price on each is the one constant.
// =============================================================================

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const product = require('../website/app/lib/no-slop-gate-product');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

describe('/pricing renders v2/Pricing, which carries a No-Slop Gate row', () => {
  const table = read('website/app/components/v2/Pricing.tsx');

  it('the page renders the v2 table (so a row there is on gatetest.io/pricing)', () => {
    assert.match(read('website/app/pricing/page.tsx'), /Pricing as V2Pricing/);
    assert.match(read('website/app/pricing/page.tsx'), /<V2Pricing(\s[^>]*)?\/>/);
  });

  it('the row is built from the constant and links to the product page', () => {
    assert.match(table, /NO_SLOP_GATE_USD_PER_MONTH[^\n]*from "\.\.\/\.\.\/lib\/no-slop-gate-product"/);
    const row = table.slice(table.indexOf('<tr data-no-slop-gate>'), table.indexOf('</tr>', table.indexOf('<tr data-no-slop-gate>')));
    assert.ok(row.length > 0, 'the row exists');
    assert.ok(row.includes('NO_SLOP_GATE_USD_PER_MONTH'));
    assert.ok(row.includes('href="/no-slop"'));
    assert.doesNotMatch(row, /\$49/);
  });

  it('control: the tier rows and Enterprise are still rendered beside it', () => {
    assert.match(table, /Object\.entries\(TIERS\)/);
    // Enterprise moved to the org-plan ladder above this table (GT-C.9), rendered from the product catalog.
    assert.match(read('website/app/components/v2/CatalogPricing.tsx'), /ORG_PLANS/);
    assert.doesNotMatch(table, /Enterprise<\/td>/);
  });
});

describe('the Marketplace listing', () => {
  it('states the SKU factually in the paid-tiers list, with no price (the listing carries none)', () => {
    const listing = read('integrations/marketplace/listing.md');
    const paid = listing.slice(listing.indexOf('What the paid tiers add'), listing.indexOf('### How it works'));
    assert.ok(paid.length > 0, 'control: the paid-tiers section was found');
    assert.match(paid, /No-Slop Gate/);
    assert.match(paid, /banned-line/);
    assert.doesNotMatch(paid, /\$\d/);
  });
});
