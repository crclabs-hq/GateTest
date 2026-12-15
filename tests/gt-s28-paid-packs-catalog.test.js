'use strict';
/**
 * GT-S.28: PAID_PACKS is derived from the canonical catalog's pack list and
 * the entitlement gate has a control pair: entitled runs, unentitled is NOT CHECKED.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { PACK_IDS, PAID_PACKS, packEntitlement } = require('../src/core/paid-packs');
const { checkPaidGate } = require('../src/core/audit-front-door');
const cat = require('../website/app/lib/product-catalog.ts');

const ROOT = path.join(__dirname, '..');
const sorted = (a) => [...a].sort();

describe('PAID_PACKS matches the catalog (one list, checked)', () => {
  it('has exactly the pack ids the catalog classes', () => {
    assert.deepEqual(sorted(Object.keys(PAID_PACKS)), sorted(Object.keys(cat.PACK_SUITE_OF)));
  });
  it('has exactly the packs shipped in website/app/data/pack-catalog.json', () => {
    const data = JSON.parse(fs.readFileSync(path.join(ROOT, 'website/app/data/pack-catalog.json'), 'utf8'));
    assert.deepEqual(sorted(PACK_IDS), sorted(data.packs.map((p) => p.id)));
  });
  it('every entry is pack:<id> and a real pack directory', () => {
    for (const [id, ent] of Object.entries(PAID_PACKS)) {
      assert.equal(ent, `pack:${id}`);
      assert.ok(fs.statSync(path.join(ROOT, 'packs', id)).isDirectory());
    }
  });
});

describe('entitlement gate on the shipped registry (control pair)', () => {
  const id = 'tech-dd-license';
  it('entitled: the account holding pack:<id> runs', async () => {
    assert.deepEqual(await checkPaidGate(id, { entitlements: new Set([packEntitlement(id)]) }), { ok: true });
  });
  it('unentitled: NOT CHECKED with a reason naming the entitlement', async () => {
    const g = await checkPaidGate(id, { entitlements: new Set() });
    assert.equal(g.ok, false);
    assert.match(g.message, /^NOT CHECKED: .*pack:tech-dd-license/);
  });
  it('a different pack entitlement does not unlock it', async () => {
    assert.equal((await checkPaidGate(id, { entitlements: new Set(['pack:polyglot-appsec']) })).ok, false);
  });
});

describe('/packs renders from the canonical catalog without dead-end checkout links', () => {
  it('page.tsx derives offers from product-catalog.ts and emits ?tier= for checkout suites, mailto for contact M&A, and zero /checkout?sku= links', () => {
    const page = fs.readFileSync(path.join(ROOT, 'website/app/packs/page.tsx'), 'utf8');
    const plate = fs.readFileSync(path.join(ROOT, 'website/app/packs/PackPlate.tsx'), 'utf8');
    assert.match(page, /from "@\/app\/lib\/product-catalog\.ts"/, 'reads pack pricing and sale mode from the canonical catalog');
    assert.match(page, /suiteOfPack\(/);
    assert.match(page, /maPack\(/);
    assert.doesNotMatch(page, /\/checkout\?sku=/, '/checkout reads ?tier=, not ?sku=');
    assert.doesNotMatch(plate, /\/checkout\?sku=/);
    for (const id of PACK_IDS) {
      const suite = cat.suiteOfPack(id);
      const ma = cat.maPack(id);
      const target = suite || ma;
      assert.ok(target, `${id} must resolve to a catalog suite or M&A SKU`);
      if (suite) {
        assert.equal(target.sale, 'checkout', `${id} suite is self-serve checkout`);
        assert.ok(target.checkoutTier, `${id} suite has a checkoutTier`);
      } else {
        assert.equal(target.sale, 'contact', `${id} M&A pack stays contact-only`);
      }
    }
    assert.match(plate, /mailto:\$\{contactEmail\}\?subject=/, 'contact SKUs keep honest mailto CTAs');
  });
});
