'use strict';
/**
 * The pricing table's "Scope" column prints a plain label, never the internal
 * scope key ("all-applicable+forensic-stack", "web-suite"). Every tier's key in
 * checkout-tiers.ts must have a label in lib/tier-scope-label.ts, and the pricing
 * component must render the label, not the key.
 *
 * Control: a made-up key has no label, so the coverage check is not vacuous.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const APP = path.join(__dirname, '..', 'website', 'app');
const read = (rel) => fs.readFileSync(path.join(APP, rel), 'utf8');

const tiersSrc = read('lib/checkout-tiers.ts');
// The Quick tier's scope key is built from its one list (QUICK_TIER_MODULE_LIST.join(", ")).
const quickList = tiersSrc.match(/QUICK_TIER_MODULE_LIST = \[([^\]]+)\]/);
const quickKey = quickList ? quickList[1].split(',').map((x) => x.trim().replace(/"/g, '')).join(', ') : null;
const tierKeys = [...tiersSrc.matchAll(/^\s+modules:\s*"([^"]+)"/gm)].map((m) => m[1]);
if (quickKey) tierKeys.unshift(quickKey);
const labelSrc = read('lib/tier-scope-label.ts');
const labelBody = labelSrc.slice(labelSrc.indexOf('const LABELS'), labelSrc.indexOf('};', labelSrc.indexOf('const LABELS')));
const labels = new Map([...labelBody.matchAll(/^\s+"([^"]+)":\s*"([^"]+)"/gm)].map((m) => [m[1], m[2]]));

describe('tier scope labels', () => {
  it('control: the parser sees every tier key and the label table', () => {
    assert.ok(tierKeys.length >= 8, `found ${tierKeys.length} tier scope keys`);
    assert.ok(labels.size >= 8);
    assert.equal(labels.has('not-a-real-scope-key'), false);
  });

  it('every tier scope key has a plain label', () => {
    const missing = tierKeys.filter((k) => !labels.has(k));
    assert.deepEqual(missing, []);
  });

  it('no label is itself a raw key (lowercase words joined by - or +, or a CSV of identifiers)', () => {
    const raw = [...labels.values()].filter((v) => /^[a-z]+([-+][a-z]+)+$/.test(v) || /\b[a-z]+[A-Z][a-z]+\b/.test(v));
    assert.deepEqual(raw, []);
  });

  it('the pricing table renders the label, not the key', () => {
    const src = read('components/v2/Pricing.tsx');
    assert.match(src, /scopeLabel\(t\.modules\)/);
    assert.doesNotMatch(src, /\{r\.modules\}/);
  });
});
