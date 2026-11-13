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

// Patterns the analysis DECIDES, however many repeats they chain (the proven finding is kept, the rest is not walked).
const DECIDED = {
  'sequential (a|a)*': (n) => `${'(a|a)*'.repeat(n)}$`,
  'sequential (?:[a-z]+\\s*)*': (n) => `${'(?:[a-z]+\\s*)*'.repeat(n)}$`,
  'sequential (\\w+\\s?)*,': (n) => '(\\w+\\s?)*,'.repeat(n),
  'sequential (a+)+b': (n) => '(a+)+b'.repeat(n),
};
// An ambiguous repeat followed by a run of items that always match, in a form the analysis cannot see through: too much to settle within
// the budget, so it is NOT CHECKED (the one honest answer when the analysis is undecided).
const UNDECIDED = (n) => `(a+)+${'(?:\\b(?:[a-z]*\\d*)*|\\B(?:[a-z]*\\d*)*)'.repeat(n)}`;

// Every hostile test starts here: with a meter that never charges, a hostile pattern would run unbounded, so the guard
// fails the test at once instead (the whole file then fails in well under a second).
function assertMeterLive() {
  const steps = analyzeRegex('(a+)+$', '').steps;
  assert.ok(steps >= 10 && steps <= 80, `the analysis meter is not live: ${steps} steps for (a+)+$`);
}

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

  it('the meter is live: a known pattern costs a counted number of steps, in a band (a meter that never charges fails here first)', () => {
    for (const [re, lo, hi] of [['(a+)+$', 10, 80], ['(a|a)*$', 10, 80], ['(a+)+b', 8, 60], ['a+b', 1, 12], ['(\\w+\\s?)*$', 20, 200]]) {
      const a = analyzeRegex(re, '');
      assert.ok(a.steps >= lo && a.steps <= hi, `${re}: ${a.steps} steps, expected ${lo}-${hi}`);
    }
    const hostile = analyzeRegex(UNDECIDED(60), '');
    assert.ok(hostile.steps > 50000, `a 60-repeat tail charged only ${hostile.steps} steps`);
  });

  for (const [name, gen] of Object.entries(DECIDED)) {
    it(`${name}: every length up to the 4000-character limit is decided (an error), in a bounded number of steps, with known and unknown flags`, () => {
      for (const n of [15, 20, 80, 160, 240, Math.floor(3990 / gen(1).length)]) {
        const pattern = gen(n);
        const a = analyzeRegex(pattern, '');
        assert.strictEqual(a.kind, 'exponential', `${name} x${n}: ${JSON.stringify(a)}`);
        assert.strictEqual(a.unknown, false, `${name} x${n}`);
        assert.ok(a.steps > 0 && a.steps <= PATTERN_BUDGET / 2, `${name} x${n}: ${a.steps} steps`);
      }
    });
  }

  it('literal text is linear: harmless runs are quiet at 1,000 / 2,000 / 3,990 characters, and a finding beside 3,000 of them is an error in a few thousand steps', () => {
    assertMeterLive();
    const lit = (n) => 'abcdefghij'.repeat(n / 10);
    for (const n of [1000, 2000, 3990]) {
      const a = analyzeRegex(lit(n), '');
      assert.strictEqual(a.kind, null);
      assert.strictEqual(a.unknown, false, `${n} characters`);
      assert.ok(a.steps >= n && a.steps <= n * 2, `${n} characters cost ${a.steps} steps`);
    }
    for (const re of [`(a+)+$${lit(3000)}`, `(a+)+$|${lit(3000)}`, `${lit(3000)}(a+)+$`]) {
      const a = analyzeRegex(re, '');
      assert.strictEqual(a.kind, 'exponential');
      assert.strictEqual(a.unknown, false);
      assert.ok(a.steps < 6000, `${a.steps} steps`);
    }
    // measured (corpus rows): an anchor then text that cannot match still backtracks exponentially, with or without `m`
    for (const [re, flags] of [['(a+)+$x', ''], ['(a+)+$|x', ''], ['(a+)+$\\nfoo', ''], ['(a+)+$\\nfoo', 'm']]) {
      assert.strictEqual(analyzeRegex(re, flags).kind, 'exponential', `${re} /${flags}`);
    }
  });

  it('a definite finding survives the budget running out elsewhere: it is reported, with what was not examined', () => {
    assertMeterLive();
    // exponential, however much hostile text sits before or after it
    for (const re of ['(a+)+$' + UNDECIDED(60), UNDECIDED(60) + '(a+)+$', UNDECIDED(60) + '|(a+)+$', '(a+)+$|' + UNDECIDED(60)]) {
      const a = analyzeRegex(re, '');
      assert.strictEqual(a.kind, 'exponential', `${re.slice(0, 30)}: ${JSON.stringify(a)}`);
      assert.strictEqual(a.unknown, false);
      assert.ok(a.steps < PATTERN_BUDGET / 2, `${a.steps} steps`);
    }
    // a quadratic finding made before the budget ran out is kept, and the part that was not examined is named
    const poly = analyzeRegex(`(?:(a+){2,4}b)|${UNDECIDED(60)}`, '');
    assert.strictEqual(poly.kind, 'polynomial', JSON.stringify(poly));
    assert.strictEqual(poly.incomplete, true, 'the part that ran out of budget is named');
    assert.ok(poly.steps > 50000);
  });

  it('hostile patterns are NOT CHECKED when nothing was proven before the budget ran out', () => {
    assertMeterLive();
    for (const n of [10, 30, 60]) {
      const a = analyzeRegex(UNDECIDED(n), '');
      assert.ok(a.steps > PATTERN_BUDGET && a.steps <= PATTERN_BUDGET + 64, `x${n}: ${a.steps} steps`);
      assert.strictEqual(a.unknown, true);
      assert.strictEqual(a.reason, 'budget');
      assert.strictEqual(a.kind, null); // not checked is neither a pass nor an error
    }
  });

  it('unknown flags share one meter of twice the budget: eight flag sets do not get eight budgets', () => {
    assertMeterLive();
    const p = UNDECIDED(60);
    const one = analyzeRegex(p, '');
    assert.ok(one.steps > PATTERN_BUDGET, `one flag set uses a whole budget: ${one.steps} steps`);
    const a = analyzeRegex(p, null);
    // eight sets that each got their own budget would be ~800,000 steps
    assert.ok(a.steps <= PATTERN_BUDGET * 2 + 64, `${a.steps} steps for eight flag sets`);
    assert.ok(a.steps > PATTERN_BUDGET * 1.5, 'the meter ran across more than one set');
    assert.strictEqual(a.unknown, true);
    assert.strictEqual(a.reason, 'budget');
  });

  it('unknown flags: what the evaluated flag sets established is reported, and the sets not evaluated are named', () => {
    assertMeterLive();
    const pattern = `(?:(a+){2,4}b)|${UNDECIDED(60)}`;
    const a = analyzeRegex(pattern, null);
    assert.strictEqual(a.kind, 'polynomial');
    assert.strictEqual(a.uncertain, true);
    assert.ok(a.flagSets && a.flagSets.found.includes('') && a.flagSets.notEvaluated.length > 0, JSON.stringify(a.flagSets));
    assert.ok(a.steps <= PATTERN_BUDGET * 2 + 64);
    // 12 chained repeats are decided under every set
    const small = analyzeRegex(`${'(a|a)*'.repeat(12)}$`, null);
    assert.strictEqual(small.kind, 'exponential');
    assert.strictEqual(small.uncertain, false);
    assert.strictEqual(small.flagSets, undefined);
  });

  it('the same hostile pattern in a file is a NOT CHECKED, not an error or a pass', async () => {
    assertMeterLive();
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-rcr-budget-'));
    try {
      fs.mkdirSync(path.join(root, 'src'));
      fs.writeFileSync(path.join(root, 'src/a.js'), `const r = /${UNDECIDED(60)}/;\n`);
      const checks = [];
      await new Redos().run({ addCheck: (n, p, d = {}) => checks.push({ n, p, ...d }) }, { projectRoot: root });
      assert.ok(!checks.some((c) => c.p === false && c.n.startsWith('redos:nested-quantifier')));
      const nc = checks.find((c) => c.notChecked);
      assert.ok(nc, 'a not-checked result');
      assert.match(nc.message, /over the per-pattern analysis budget/);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  it('a per-file cap: 850 hostile lines in one 950 KB file analyse a bounded number, the rest are counted as not checked', async () => {
    assertMeterLive();
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-rcr-budget-'));
    try {
      fs.mkdirSync(path.join(root, 'src'));
      const line = `const r = /${UNDECIDED(30)}/;\n`;
      fs.writeFileSync(path.join(root, 'src/big.js'), line.repeat(850));
      assert.ok(line.length * 850 > 900 * 1024);
      const checks = [];
      await new Redos().run({ addCheck: (n, p, d = {}) => checks.push({ n, p, ...d }) }, { projectRoot: root });
      const nc = checks.find((c) => c.notChecked);
      assert.ok(nc);
      const skipped = Number((/(\d+) skipped by the per-file analysis budget/.exec(nc.message) || [])[1]);
      assert.ok(skipped >= 300, nc.message);
      // (the first lines are analysed and reported; only the remainder is skipped)
      assert.ok(checks.filter((c) => c.p === false && c.severity === 'error').length < 100);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
});
