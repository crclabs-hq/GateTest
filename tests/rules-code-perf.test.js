'use strict';
// Item 2: moneyFloat must be linear on one adversarial line (1 MB under 1 s).
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const os = require('os');
const MoneyFloat = require('../src/modules/money-float');

async function timeScan(code) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-rcr-perf-'));
  try {
    fs.mkdirSync(path.join(root, 'src'));
    fs.writeFileSync(path.join(root, 'src/a.js'), `${code}\n`);
    const started = Date.now();
    await new MoneyFloat().run({ addCheck() {} }, { projectRoot: root });
    return Date.now() - started;
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const UNITS = [
  'let password:string',      // annotation-run scanners (assign-float, integer declarations)
  'const price: ',            // same, with a money name
  'total.total.total.',       // dotted chain with no operator (mul/div scanner)
  "password' = 'x'",          // repeated assignment-looking text
  'const total = (',          // conversion-helper opener, unclosed parenthesis
];

describe('moneyFloat is linear on an adversarial single line (item 2)', () => {
  for (const unit of UNITS) {
    it(`1 MB of ${JSON.stringify(unit)} scans in under 1 s`, async () => {
      const line = unit.repeat(Math.ceil((1024 * 1024) / unit.length));
      const ms = await timeScan(line);
      assert.ok(ms < 1000, `took ${ms} ms`);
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
