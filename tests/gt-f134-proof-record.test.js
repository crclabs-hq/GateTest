'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { SLOP_DESIGN_RULES } = require('../src/core/slop-design-signals');

const doc = fs.readFileSync(path.join(__dirname, '..', 'docs', 'proofs', 'gt-f134-noslop-site-scan.md'), 'utf8');

describe('GT-F.134 proof record', () => {
  it('names every measured signal in the before/after table (control: a made-up signal is absent)', () => {
    for (const rule of SLOP_DESIGN_RULES) assert.ok(doc.includes(rule), `record misses ${rule}`);
    assert.ok(!doc.includes('slop:not-a-signal'));
  });
  it('records SHAs, commands and the corpus verdict line', () => {
    assert.match(doc, /598449890/);
    assert.match(doc, /038be9075/);
    assert.match(doc, /node scripts\/real-world-precision\.js/);
    assert.match(doc, /REAL-WORLD PRECISION GATE: PASSED \(20 repo\(s\)\)/);
  });
});
