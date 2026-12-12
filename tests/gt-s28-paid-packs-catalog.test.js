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

describe('/packs links each pack to checkout', () => {
  it('page.tsx sets checkoutHref from the catalog sku and PackPlate renders it', () => {
    const page = fs.readFileSync(path.join(ROOT, 'website/app/packs/page.tsx'), 'utf8');
    const plate = fs.readFileSync(path.join(ROOT, 'website/app/packs/PackPlate.tsx'), 'utf8');
    assert.equal((page.match(/checkoutHref: checkoutHref\(/g) || []).length, 2);
    assert.match(page, /s\.sale === "checkout" \? `\/checkout\?sku=/, 'only a SKU the catalog sells at checkout gets a checkout link');
    assert.match(plate, /pack\.offer\?\.checkoutHref \?\? `mailto:/, 'a waitlist or contact SKU keeps the mail CTA (Boss Rule 1)');
  });
});
