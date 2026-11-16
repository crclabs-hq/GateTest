'use strict';

// =============================================================================
// The No-Slop Gate pricing card and product page (ADR-011, PR B). The price is
// the one constant; the card, the page and the buy box import it, never type it.
// =============================================================================

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const product = require('../website/app/lib/no-slop-gate-product');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

describe('the price on the pricing surfaces', () => {
  it('the card imports the constant and builds its price from it', () => {
    const card = read('website/app/components/Pricing.tsx');
    assert.match(card, /import \{[^}]*NO_SLOP_GATE_USD_PER_MONTH[^}]*\} from "@\/app\/lib\/no-slop-gate-product"/);
    assert.match(card, /price: `\$\$\{NO_SLOP_GATE_USD_PER_MONTH\}`/);
    assert.equal(product.NO_SLOP_GATE_USD_PER_MONTH, 49);
  });

  it('the page and the buy box type no price; the buy box shows it only inside the sales gate', () => {
    for (const f of ['website/app/no-slop/NoSlopCheckout.tsx', 'website/app/no-slop/page.tsx']) {
      assert.doesNotMatch(read(f), /\$49|\b4900\b/, `${f} types the price`);
    }
    const box = read('website/app/no-slop/NoSlopCheckout.tsx');
    const price = box.indexOf('NO_SLOP_GATE_USD_PER_MONTH}');
    const open = box.lastIndexOf('<SalesGate');
    assert.ok(price > 0 && open > 0, 'control: the buy box names the price and the gate');
    assert.ok(box.indexOf('function BuyBox') < price);
    assert.match(box, /<SalesGate>\s*<BuyBox \/>\s*<\/SalesGate>/, 'the price lives in BuyBox, rendered only through the gate');
  });
});

describe('the pricing card', () => {
  it('names the product, what it checks, what includes it, and sells nothing else', () => {
    const card = read('website/app/components/Pricing.tsx');
    const plan = card.slice(card.indexOf('export const noSlopGatePlan'), card.indexOf('// Checkout: POST'));
    assert.match(plan, /NO_SLOP_GATE_NAME/);
    assert.match(plan, /per org/);
    assert.match(plan, /Included in Full, Scan \+ Fix, Forensic and Continuous/);
    assert.match(plan, /\.\.\.NO_SLOP_GATE_CHECKS/);
    assert.match(card, /<TierCard\s+\{\.\.\.noSlopGatePlan\}/);
    assert.match(card, /"\/api\/no-slop-gate\/checkout"/);
  });

  it('the shared checks list covers every check the brief names', () => {
    const all = product.NO_SLOP_GATE_CHECKS.join(' ').toLowerCase();
    for (const word of ['stubs', 'fake successes', 'dead wires', 'unfinished-work', 'css values', 'gradients', 'emoji', 'filler copy', 'missing states', 'dependencies', 'banned-line']) {
      assert.ok(all.includes(word), `the card lists "${word}"`);
    }
  });
});

