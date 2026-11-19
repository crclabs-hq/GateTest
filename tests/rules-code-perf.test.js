'use strict';
// Item 2: moneyFloat must be linear on one adversarial line (64 KB -> 512 KB must not grow faster than linear).
// Measured as growth of CPU time between two sizes (tests/helpers/bounded-work.js), not wall clock, so CI load cannot fail it.
const { describe, it, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const os = require('os');
const MoneyFloat = require('../src/modules/money-float');
const { assertNotSuperlinear, cpuClock } = require('./helpers/bounded-work');

// Absolute CPU budget beside the growth check (growth cannot see a constant-factor slowdown). Same 1000 ms limit as the
// old wall-clock bound, but on CPU time and calibrated like tests/resource-leak-proxy-bounded.test.js: sixteen linear
// regex passes over 1 MB, timed just before (best of 3), say how fast this host is right now; budget = max(1000, 40 x that).
const CPU_BUDGET_FLOOR_MS = 1000;
const CALIBRATION_K = 40;
const REF_TEXT = 'abc def(ghi) {jkl};\n'.repeat(Math.ceil((1 << 20) / 20));
let refCache = null; // one calibration per 2 s of CPU, not one per shape
function referenceMs() {
  if (refCache && cpuClock() - refCache.at < 2000) return refCache.ms;
  const once = () => { const t = cpuClock(); for (let k = 0; k < 16; k += 1) { const re = /[a-z]+\(/g; while (re.exec(REF_TEXT)) { /* linear scan */ } } return cpuClock() - t; };
  const ms = Math.max(1, Math.min(once(), once(), once()));
  refCache = { ms, at: cpuClock() };
  return ms;
}
// Best of 3 CPU runs of the 1 MB work against the calibrated budget; returns { ms, budget }.
async function assertCpuBudget(label, thunk, fixedBudget) {
  const ref = referenceMs();
  let ms = Infinity;
  for (let i = 0; i < 3; i += 1) { const t = cpuClock(); await thunk(); ms = Math.min(ms, cpuClock() - t); }
  const budget = fixedBudget === undefined ? Math.max(CPU_BUDGET_FLOOR_MS, CALIBRATION_K * ref) : fixedBudget;
  assert.ok(ms < budget, `${label}: ${Math.round(ms)} ms of CPU at 1 MB, budget ${Math.round(budget)} ms (reference ${ref.toFixed(1)} ms)`);
  return { ms, budget };
}
// Control stub: linear, but 1.5 x the 1 MB budget of extra CPU per MB, so it is over budget at 1 MB and in proportion below.
// `budget` is passed in, so the burn and the judge share one number (a re-calibration between them under load made the stub fit).
const slowLinear = (bytes, thunk, scale = 1.5, budget = Math.max(CPU_BUDGET_FLOOR_MS, CALIBRATION_K * referenceMs())) => async () => { await thunk(); const end = cpuClock() + scale * budget * (bytes / (1 << 20)); while (cpuClock() < end); };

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
    it(`${JSON.stringify(unit)} on one line: 64 KB -> 512 KB grows linearly`, async () => {
      // maxEscalation 1: the module skips files over 1 MiB, so the window must stay at the sizes given.
      const m = await assertNotSuperlinear(assert, `moneyFloat ${JSON.stringify(unit)}`,
        (bytes) => makeScan(unit.repeat(Math.ceil(bytes / unit.length))),
        { sizes: [64 * 1024, 512 * 1024], maxEscalation: 1, maxRounds: 6 });
      assert.ok(m.ratio < m.limit, `x${m.ratio.toFixed(1)} time for x${m.k} input`);
      await assertCpuBudget(`moneyFloat ${JSON.stringify(unit)}`, makeScan(unit.repeat(Math.ceil((1024 * 1024) / unit.length))));
    });
  }

  it('control: a linear but slow stub passes the growth check and fails the absolute CPU budget', async () => {
    const unit = UNITS[0];
    const budget = Math.max(CPU_BUDGET_FLOOR_MS, CALIBRATION_K * referenceMs()); // one calibration for burn and judge
    const mk = (bytes, scale) => slowLinear(bytes, makeScan(unit.repeat(Math.ceil(bytes / unit.length))), scale, budget);
    await assertNotSuperlinear(assert, 'slow linear stub', (b) => mk(b, 0.05), // small scale: growth is scale-free, keep it cheap
      { sizes: [64 * 1024, 512 * 1024], maxEscalation: 1, maxRounds: 6 });
    await assert.rejects(assertCpuBudget('slow linear stub', mk(1024 * 1024), budget), /budget/);
  });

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
