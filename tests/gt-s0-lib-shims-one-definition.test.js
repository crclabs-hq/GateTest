'use strict';

// GT-S.0 / Doctrine 4: nuclear-diagnoser and scan-memory-budget each have ONE
// definition in src/core/; website/app/lib and lib/ re-export the same object.

const { test } = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const fs = require('node:fs');

const ROOT = path.join(__dirname, '..');

for (const name of ['nuclear-diagnoser', 'scan-memory-budget']) {
  const canonical = require(path.join(ROOT, 'src', 'core', `${name}.js`));

  for (const dir of [['website', 'app', 'lib'], ['lib']]) {
    const rel = path.join(...dir, `${name}.js`);
    test(`${rel} re-exports the canonical src/core/${name}.js object`, () => {
      assert.strictEqual(require(path.join(ROOT, rel)), canonical);
      assert.ok(Object.keys(canonical).length > 0, 'canonical exports must be non-empty');
    });
    test(`${rel} is a thin shim, not a second copy`, () => {
      const lines = fs.readFileSync(path.join(ROOT, rel), 'utf8').split('\n').length;
      assert.ok(lines <= 8, `${rel} has ${lines} lines`);
    });
  }
}
