/**
 * GT-C.9: /pricing renders the D-C1 ladder from the canonical catalog only. No price literal may be typed in
 * the page or its pricing components; every figure comes from website/app/lib/product-catalog.ts.
 * Control pair: the scanner must fire on a literal (positive control) and stay quiet on catalog reads.
 */
'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const FILES = [
  'website/app/pricing/page.tsx',
  'website/app/components/Pricing.tsx',
  'website/app/components/v2/Pricing.tsx',
  'website/app/components/v2/CatalogPricing.tsx',
];
// "$149", "$1,299.00", "149 USD", "49/mo", "$ 5"
const PRICE_LITERAL = /\$\s?\d|\b\d[\d,]*(?:\.\d+)?\s?(?:USD|\/mo|\/yr)\b/;

function literalLines(src) {
  return src.split(/\r?\n/).map((l, i) => [i + 1, l]).filter(([, l]) => PRICE_LITERAL.test(l.replace(/^\s*(\/\/|\*|\/\*).*$/, '')));
}

test('control: scanner fires on a typed price and ignores catalog reads and comments', () => {
  assert.ok(literalLines('<p>Only $149/mo</p>').length === 1);
  assert.ok(literalLines('<p>{priceLine(p)}</p>').length === 0);
  assert.ok(literalLines(' * e.g. "$149/mo" in a comment').length === 0);
});

for (const f of FILES) {
  test(`${f} holds no price literal`, () => {
    const src = fs.readFileSync(path.join(ROOT, f), 'utf8');
    assert.deepStrictEqual(literalLines(src), []);
  });
}

test('page reads the catalog and sales state server-side', () => {
  const page = fs.readFileSync(path.join(ROOT, FILES[0]), 'utf8');
  assert.ok(!/^\s*["']use client["']/m.test(page), 'page must stay a server component');
  assert.match(page, /OrgLadder/);
  assert.match(page, /PackSuites/);
  assert.match(page, /readSalesState\(\)/);
  const cat = fs.readFileSync(path.join(ROOT, 'website/app/components/v2/CatalogPricing.tsx'), 'utf8');
  for (const sym of ['ORG_PLANS', 'APPLIANCE', 'PACK_SUITES', 'MA_PACKS']) assert.match(cat, new RegExp(sym));
  assert.match(cat, /product-catalog/);
});
