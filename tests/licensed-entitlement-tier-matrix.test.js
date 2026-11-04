'use strict';
// ADR-011 PR C: which tier carries which licensed-module entitlement, one
// table. Every row has its control: the entitled tiers AND the ones that must
// not be.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const ent = require(path.join(ROOT, 'website/app/lib/licensed-entitlement.js'));
const { NO_SLOP_GATE_USD_PER_MONTH } = require(path.join(ROOT, 'website/app/lib/no-slop-gate-product.js'));

describe('licensedModulesForTier: the tier matrix', () => {
  const MATRIX = {
    quick: [], deterministic: [], quick_shadow: [], web_scan: [], mcp: [], '': [], unknown: [],
    full: ['noSlop'], scan_fix: ['noSlop'], forensic: ['noSlop'], nuclear: ['noSlop'], continuous: ['noSlop'],
  };
  for (const [tier, expected] of Object.entries(MATRIX)) {
    it(`${tier || '(empty)'} -> [${expected.join(', ')}]`, () => {
      assert.deepStrictEqual(ent.licensedModulesForTier(tier), expected);
    });
  }

  it('an API key carrying the no-slop entitlement grants it on a tier that would not', () => {
    assert.deepStrictEqual(ent.licensedModulesForTier('deterministic', { entitlements: ['no-slop'] }), ['noSlop']);
  });
  it('control: a key without it, or an unrelated entitlement, grants nothing', () => {
    assert.deepStrictEqual(ent.licensedModulesForTier('quick', { entitlements: [] }), []);
    assert.deepStrictEqual(ent.licensedModulesForTier('quick', { entitlements: ['mcp'] }), []);
  });
  it('the returned list is a copy: mutating it never widens the next answer', () => {
    ent.licensedModulesForTier('full').push('x');
    assert.deepStrictEqual(ent.licensedModulesForTier('full'), ['noSlop']);
  });
});

describe('the job record says what a run was not entitled to', () => {
  it('a Quick run records noSlop as not checked (No-Slop Gate), with the price from the one constant', () => {
    const meta = ent.entitlementMeta('quick', ent.licensedModulesForTier('quick'));
    assert.deepStrictEqual(meta.licensedModules, []);
    assert.strictEqual(meta.licensedNotChecked.length, 1);
    assert.strictEqual(meta.licensedNotChecked[0].module, 'noSlop');
    assert.match(ent.licensedNotCheckedLines({ ...meta })[0], /^noSlop — not checked \(No-Slop Gate, \$49\/mo per org; included in Full and above\)$/);
    assert.ok(meta.licensedNotChecked[0].reason.includes(`${NO_SLOP_GATE_USD_PER_MONTH}/mo`));
  });
  it('control: a Full run records nothing as not checked', () => {
    const meta = ent.entitlementMeta('full', ent.licensedModulesForTier('full'));
    assert.deepStrictEqual(meta.licensedModules, ['noSlop']);
    assert.deepStrictEqual(meta.licensedNotChecked, []);
    assert.deepStrictEqual(ent.licensedNotCheckedLines(meta), []);
  });
});

describe('the dispatcher and the runner carry the one option name', () => {
  const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
  it('dispatch derives it from the tier unless the caller passes one, and hands it to runFullEngine', () => {
    const s = read('website/app/lib/scan-engine-dispatch.ts');
    assert.match(s, /licensedModulesForTier\(tier\)/);
    assert.match(s, /trust,\s*licensedModules,/);
  });
  it('runFullEngine forwards licensedModules into the engine options; absent forwards nothing', () => {
    const s = read('website/app/lib/cli-engine-runner.js');
    assert.match(s, /Array\.isArray\(licensedModules\) \? \{ licensedModules: \[\.\.\.licensedModules\] \} : \{\}/);
  });
  it('the executor passes opts.licensedModules to the dispatcher', () => {
    assert.match(read('website/app/lib/scan-executor.ts'), /opts\.licensedModules \? \{ licensedModules: opts\.licensedModules \}/);
  });
});
