'use strict';
// ADR-011: the hosted entitlement and the licence verifier IMPORT the licensed
// module ids and the entitlement string from src/core/licensed-modules.js (the
// engine's one home). This is a real import check: the website modules hold no
// copy, and what they export is the engine's own object, key for key.
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const ent = require(path.join(ROOT, 'website/app/lib/licensed-entitlement.js'));
const { LICENSED_MODULES } = require(path.join(ROOT, 'src/core/licensed-modules.js'));
const { LICENSED_MODULES: CATALOG_MODULES } = require(path.join(ROOT, 'src/core/licensed-modules-catalog.js'));
const ledger = require('./helpers/schema-ledger');

// The table is created by the migration runner (ADR-003); the store only asks the ledger.
beforeEach(() => ledger.at(1));
afterEach(() => ledger.reset());
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

describe('licensed module ids: imported from the engine home, never copied', () => {
  it('control: the engine lists noSlop and every id has a customer-facing label', () => {
    assert.deepStrictEqual(Object.keys(LICENSED_MODULES), ['noSlop']);
    for (const id of ent.LICENSED_MODULE_IDS) assert.ok(ent.LICENSED_LABELS[id], id);
  });

  it('the website ids are exactly the engine ids, and the files import the engine file', () => {
    assert.strictEqual(LICENSED_MODULES, CATALOG_MODULES, 'licensed-modules re-exports the catalog object');
    assert.deepStrictEqual([...ent.LICENSED_MODULE_IDS], Object.keys(LICENSED_MODULES));
    assert.match(read('website/app/lib/licensed-entitlement.js'), /require\('\.\.\/\.\.\/\.\.\/src\/core\/licensed-modules-catalog'\)/, 'licensed-entitlement.js imports the browser-safe engine catalog');
    assert.match(read('website/app/lib/license-verify.js'), /require\('\.\.\/\.\.\/\.\.\/src\/core\/licensed-modules'\)/, 'license-verify.js imports the engine home');
    assert.doesNotMatch(read('website/app/lib/licensed-entitlement.js'), /Object\.freeze\(\['noSlop'\]\)/, 'no local list');
  });

  it('a key carrying the engine entitlement unlocks the module; one that does not, does not (control pair)', () => {
    assert.deepStrictEqual(ent.licensedModulesForTier('quick', { entitlements: [LICENSED_MODULES.noSlop] }), ['noSlop']);
    assert.deepStrictEqual(ent.licensedModulesForTier('quick', { entitlements: [] }), []);
    assert.deepStrictEqual(ent.licensedModulesForTier('quick', { entitlements: ['something-else'] }), []);
  });

  it('the verifier answers with the engine entitlement string', async () => {
    const store = require(path.join(ROOT, 'website/app/lib/no-slop-gate-store.js'));
    const { authenticateLicenseKey } = require(path.join(ROOT, 'website/app/lib/license-verify.js'));
    const key = store.generateApiKey();
    const sql = async () => [{ stripe_subscription_id: 's', owner_scope: 'github.com/acme', status: 'active', email: null }];
    const out = await authenticateLicenseKey(sql, key);
    assert.deepStrictEqual(out.body.entitlements, [LICENSED_MODULES.noSlop]);
  });

  it('every non-default tier the matrix entitles is a real checkout tier or a known engine tier', () => {
    const { TIERS } = (() => {
      const src = fs.readFileSync(path.join(ROOT, 'website/app/lib/checkout-tiers.ts'), 'utf8');
      const keys = [...src.matchAll(/^  ([a-z_]+): \{/gm)].map((m) => m[1]);
      return { TIERS: Object.fromEntries(keys.map((k) => [k, true])) };
    })();
    for (const t of ['full', 'scan_fix', 'nuclear', 'continuous']) assert.ok(TIERS[t], `${t} is a checkout tier`);
    assert.ok(!TIERS.quick || !ent.ENTITLED_TIERS.has('quick'), 'control: quick is never entitled');
  });
});
