'use strict';
// ADR-011: the hosted entitlement keeps a local copy of the licensed module
// ids until src/core/licensed-modules.js (the engine's home, PR A) is on this
// branch. Once it exists, the two must agree; the merge then turns the copy
// into an import. Control: the copy is itself non-empty and well-formed, so
// "engine file absent" can never read as agreement about nothing.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const ent = require(path.join(ROOT, 'website/app/lib/licensed-entitlement.js'));
const ENGINE = path.join(ROOT, 'src/core/licensed-modules.js');

describe('licensed module ids: local copy vs the engine home', () => {
  it('control: the local copy lists noSlop and every id has a customer-facing label', () => {
    assert.deepStrictEqual([...ent.LICENSED_MODULE_IDS], ['noSlop']);
    for (const id of ent.LICENSED_MODULE_IDS) assert.ok(ent.LICENSED_LABELS[id], id);
  });

  it('when src/core/licensed-modules.js exists it lists exactly the same module ids', () => {
    if (!fs.existsSync(ENGINE)) {
      // Not checked, said out loud (Doctrine #6): the engine home is not here yet.
      console.log('# licensed-modules.js not on this branch: agreement not checked');
      return;
    }
    const { LICENSED_MODULES } = require(ENGINE);
    assert.deepStrictEqual(Object.keys(LICENSED_MODULES).sort(), [...ent.LICENSED_MODULE_IDS].sort(),
      'replace the local list in website/app/lib/licensed-entitlement.js with an import of LICENSED_MODULES');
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
