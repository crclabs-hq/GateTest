/**
 * KI #61 regression, rewritten 2026-11-21 (D04): a scan that is not finished never shows a made-up module list
 * or made-up progress. The old test pinned a hand-kept animation list (scan-animation-modules.js) against the
 * engine's suite; that list is gone, because the status API no longer serves a module list before the engine has
 * reported one. This test asserts no fabricated module list exists anywhere a customer can see one.
 */

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

test('the hand-kept animation module list is gone, and nothing imports it', () => {
  assert.equal(fs.existsSync(path.join(ROOT, 'website/app/lib/scan-animation-modules.js')), false);
  for (const rel of ['website/app/api/scan/status/route.ts', 'website/app/scan/status/page.tsx', 'website/app/components/LiveScanTerminal.tsx', 'website/app/scan/preview/page.tsx']) {
    assert.doesNotMatch(read(rel), /scan-animation-modules|ANIMATION_MODULES|buildModuleAnimation/, rel);
  }
});

test('scan/status invents no progress: no animation, no estimate, no fabricated module rows', () => {
  const src = read('website/app/api/scan/status/route.ts');
  assert.doesNotMatch(src, /5 \+ \(i \* 3\)/, 'invented check counts must not return');
  assert.doesNotMatch(src, /100 \+ \(i \* 50\)/, 'invented durations must not return');
  // 2026-11-21 (D04): the old payload listed the suite's modules as "passed" on a wall-clock timer
  // (`estimated: true`, a 95%-capped progress). A scan that is not finished is queued or running, with its age.
  assert.doesNotMatch(src, /estimated: true/, 'a wall-clock estimate must not be served as progress');
  assert.match(src, /status: dbStatus === "pending" \? "queued" : "running"/, 'an unfinished scan is queued or running');
  assert.match(src, /ageSeconds: ageSecondsSince\(scan\.created_at\)/, 'and says how long it has waited');
});

test('CONTROL: the shapes the old payload had are what the detector looks for', () => {
  const old = 'modules: moduleNames.map((name, i) => ({ name, status: i < completed ? "passed" : "running", checks: 5 + (i * 3) }))';
  assert.match(old, /5 \+ \(i \* 3\)/);
  assert.match(old, /moduleNames\.map/);
});
