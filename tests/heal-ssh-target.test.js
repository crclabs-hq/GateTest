'use strict';
/**
 * SSH self-heal is removed (port 22 closed 2026-09-16; ssh-heal.js and
 * /api/heal/ssh deleted). What stays pinned: the Forensic Scan tab never asks
 * the route, never sends a scanned host as a target, and never claims "Server
 * Healed" (the original defect: "Fix Everything" on someone else's site ran
 * sudo playbooks on our production server).
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');

describe('wiring', () => {
  const tab = fs.readFileSync(path.join(ROOT, 'website', 'app', 'admin', 'tabs', 'NuclearScanTab.tsx'), 'utf8');

  it('the removed route and module stay removed', () => {
    assert.ok(!fs.existsSync(path.join(ROOT, 'website', 'app', 'lib', 'ssh-heal.js')));
    assert.ok(!fs.existsSync(path.join(ROOT, 'website', 'app', 'api', 'heal', 'ssh', 'route.ts')));
  });

  it('the tab no longer asks the route (SSH heal retired from the UI)', () => {
    assert.doesNotMatch(tab, /body: JSON\.stringify\(\{ hostname, dryRun: true \}\)/);
    assert.doesNotMatch(tab, /healGate\.kind === "available"/);
    assert.doesNotMatch(tab, /target_mismatch/);
    assert.doesNotMatch(tab, /target_not_configured/);
    assert.doesNotMatch(tab, /api\/heal\/ssh/);
    assert.doesNotMatch(tab, /Server Healed/);
    assert.doesNotMatch(tab, /host: ip\b/, 'the tab does not send the scanned IP as a target');
  });

  it('the tab uses no red / orange / amber / yellow hue classes (owner design rule)', () => {
    assert.match(tab, /className=/, 'positive control');
    assert.doesNotMatch(tab, /\b(?:text|bg|border|border-l|ring|from|to|via|fill|stroke|divide|outline|decoration|shadow|accent|caret|placeholder)-(?:red|orange|amber|yellow)-\d/);
  });
});
