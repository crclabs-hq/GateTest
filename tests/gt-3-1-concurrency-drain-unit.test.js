'use strict';
// GT-3.1: the scan concurrency cap is catalogued for the admin panel,
// and the deploy drains before it restarts. Each guard has a control proving it can fail.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

describe('GT-3.1 cap and drain are catalogued and wired', () => {
  const cat = read('website/app/lib/env-catalogue.js');
  it('the concurrency cap and the drain file are in the env catalogue', () => {
    assert.match(cat, /name: "GATETEST_SCAN_CONCURRENCY"/);
    assert.match(cat, /GATETEST_DRAIN_FILE/);
  });
  it('the deploy waits for the drain before restarting, and clears the flag', () => {
    const d = read('scripts/deploy/deploy-on-box.sh');
    assert.ok(d.indexOf('step drain') > 0 && d.indexOf('step drain') < d.indexOf('systemctl restart'));
    assert.match(d, /trap drain_clear EXIT/);
  });
  it('CONTROL - the tick refuses to claim while draining', () => {
    assert.match(read('website/app/lib/scan-worker.js'), /isDraining\(\{ env \}\)\) return \{[^}]*claimed: false/);
  });
});
