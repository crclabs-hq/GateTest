'use strict';
// The redos analysis has a COUNTED work budget (steps, never a clock): a hostile pattern is reported NOT CHECKED,
// never silently quiet and never an error, and cannot pin the scanner.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { analyzeRegex, PATTERN_BUDGET } = require('../src/core/regex-ambiguity');
const Redos = require('../src/modules/redos');
const corpus = [...require('./helpers/redos-corpus-table'), ...require('./helpers/redos-corpus-review.json')];

const SHAPES = {
  'sequential (a|a)*': (n) => `${'(a|a)*'.repeat(n)}$`,
  'sequential (?:[a-z]+\\s*)*': (n) => `${'(?:[a-z]+\\s*)*'.repeat(n)}$`,
  'sequential (\\w+\\s?)*,': (n) => '(\\w+\\s?)*,'.repeat(n),
  'sequential (a+)+b': (n) => '(a+)+b'.repeat(n),
};

describe('redos analysis budget (counted steps)', () => {
  it('a real pattern needs far less than the budget: every corpus row keeps its verdict with >= 10x headroom', () => {
    let max = 0;
    for (const row of corpus) {
      const a = analyzeRegex(row.re, row.flags);
      assert.strictEqual(a.unknown, false, row.re);
      max = Math.max(max, a.steps);
    }
    assert.ok(max * 10 <= PATTERN_BUDGET, `max ${max} steps for a corpus row; budget ${PATTERN_BUDGET}`);
  });

  for (const [name, gen] of Object.entries(SHAPES)) {
    it(`${name}: cost is capped by the budget at x80, x160, x240 and at the 4000-character limit`, () => {
      for (const n of [80, 160, 240, Math.floor(3990 / gen(1).length)]) {
        const pattern = gen(n);
        if (pattern.length > 4000) continue;
        const a = analyzeRegex(pattern, '');
        assert.ok(a.steps <= PATTERN_BUDGET + 1, `${name} x${n}: ${a.steps} steps`);
        if (a.steps > PATTERN_BUDGET) {
          assert.strictEqual(a.unknown, true);
          assert.strictEqual(a.reason, 'budget');
          assert.strictEqual(a.kind, null); // not checked is neither a pass nor an error
        }
      }
    });
  }

  it('unknown flags share one meter of twice the budget', () => {
    const a = analyzeRegex('(a+)+b'.repeat(600), null);
    assert.ok(a.steps <= PATTERN_BUDGET * 2 + 1, `${a.steps} steps`);
    assert.strictEqual(a.unknown, true);
  });

  it('the same hostile pattern in a file is a NOT CHECKED, not an error or a pass', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-rcr-budget-'));
    try {
      fs.mkdirSync(path.join(root, 'src'));
      fs.writeFileSync(path.join(root, 'src/a.js'), `const r = /${SHAPES['sequential (a+)+b'](600)}/;\n`);
      const checks = [];
      await new Redos().run({ addCheck: (n, p, d = {}) => checks.push({ n, p, ...d }) }, { projectRoot: root });
      assert.ok(!checks.some((c) => c.p === false && c.n.startsWith('redos:nested-quantifier')));
      const nc = checks.find((c) => c.notChecked);
      assert.ok(nc, 'a not-checked result');
      assert.match(nc.message, /over the per-pattern analysis budget/);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  it('a per-file cap: 1,000 hostile lines in one 990 KB file analyse a bounded number, the rest are counted as not checked', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-rcr-budget-'));
    try {
      fs.mkdirSync(path.join(root, 'src'));
      const line = `const r = /${'(a+)+b'.repeat(160)}/;\n`;
      fs.writeFileSync(path.join(root, 'src/big.js'), line.repeat(1000));
      assert.ok(line.length * 1000 > 900 * 1024);
      const checks = [];
      await new Redos().run({ addCheck: (n, p, d = {}) => checks.push({ n, p, ...d }) }, { projectRoot: root });
      const nc = checks.find((c) => c.notChecked);
      assert.ok(nc);
      const skipped = Number((/(\d+) skipped by the per-file analysis budget/.exec(nc.message) || [])[1]);
      assert.ok(skipped >= 900, nc.message);
      // (the first lines are analysed and reported; only the remainder is skipped)
      assert.ok(checks.filter((c) => c.p === false && c.severity === 'error').length < 100);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
});
