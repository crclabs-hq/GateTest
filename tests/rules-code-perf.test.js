'use strict';
// Item 2: moneyFloat must be linear on one adversarial line (128 KB -> 1 MB must not grow faster than linear).
// Measured as growth of CPU time between two sizes (tests/helpers/bounded-work.js), not wall clock, so CI load cannot fail it.
const { describe, it, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const os = require('os');
const MoneyFloat = require('../src/modules/money-float');
const { assertNotSuperlinear } = require('./helpers/bounded-work');

const roots = [];
// Builds the project OUTSIDE the clock; returns a thunk that does only the scan.
function makeScan(code) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-rcr-perf-'));
  roots.push(root);
  fs.mkdirSync(path.join(root, 'src'));
  fs.writeFileSync(path.join(root, 'src/a.js'), `${code}\n`);
  return () => new MoneyFloat().run({ addCheck() {} }, { projectRoot: root });
}

const UNITS = [
  'let password:string',      // annotation-run scanners (assign-float, integer declarations)
  'const price: ',            // same, with a money name
  'total.total.total.',       // dotted chain with no operator (mul/div scanner)
  "password' = 'x'",          // repeated assignment-looking text
  'const total = (',          // conversion-helper opener, unclosed parenthesis
];

describe('moneyFloat is linear on an adversarial single line (item 2)', () => {
  after(() => { for (const r of roots) fs.rmSync(r, { recursive: true, force: true }); });
  for (const unit of UNITS) {
    it(`${JSON.stringify(unit)} on one line: 128 KB -> 1 MB grows linearly`, async () => {
      // maxEscalation 1: the module skips files over 1 MiB, so the window must stay at the sizes given.
      const m = await assertNotSuperlinear(assert, `moneyFloat ${JSON.stringify(unit)}`,
        (bytes) => makeScan(unit.repeat(Math.ceil(bytes / unit.length))),
        { sizes: [128 * 1024, 1024 * 1024], maxEscalation: 1 });
      assert.ok(m.ratio < m.limit, `x${m.ratio.toFixed(1)} time for x${m.k} input`);
    });
  }

  it('control: the rule still fires on a real money cast beside the long line', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-rcr-perf-ctl-'));
    fs.mkdirSync(path.join(root, 'src'));
    fs.writeFileSync(path.join(root, 'src/a.js'), 'const price: number = parseFloat(input);\nconst r = price * 1.15;\n');
    const names = [];
    await new MoneyFloat().run({ addCheck: (n, p) => { if (p === false) names.push(n.split(':')[1]); } }, { projectRoot: root });
    fs.rmSync(root, { recursive: true, force: true });
    assert.ok(names.includes('js-parse-float'), names.join());
  });
});
