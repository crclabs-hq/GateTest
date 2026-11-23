'use strict';
// The Forensic Scan tab never offers SSH heal: port 22 was closed on
// 2026-09-16 and SSH deploys are retired. Control pair: the tab still calls
// the config-snippet route, so the probe is not silent by accident.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const SRC = fs.readFileSync(path.join(__dirname, '..', 'website/app/admin/tabs/NuclearScanTab.tsx'), 'utf8');

describe('NuclearScanTab has no SSH heal path', () => {
  it('control: it still calls the scan and the config-snippet routes', () => {
    assert.match(SRC, /\/api\/scan\/nuclear/);
    assert.match(SRC, /\/api\/scan\/server-fix/);
  });
  it('never calls /api/heal/ssh', () => {
    assert.doesNotMatch(SRC, /api\/heal\/ssh/);
  });
  it('shows no SSH heal control or "could not check" line', () => {
    assert.doesNotMatch(SRC, /SSH heal|heal-gate|HealGate|checkHealGate/i);
  });
});
