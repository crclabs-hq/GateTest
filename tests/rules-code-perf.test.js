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
// old wall-clock bound, but on CPU time and calibrated like tests/resource-leak-proxy-1mb.test.js: sixteen linear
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

// CPU milliseconds of one warm call (the helper's own cpuMs is not exported).
async function cpuMs(thunk) { await thunk(); const c0 = cpuClock(); await thunk(); return cpuClock() - c0; }

// Budget for the slow-stub control: twice the plain scan's own CPU, floored at the calibrated reference. On a coarse CPU
// clock (a tick of 10 ms or more) a fast scan reads 0 ms, and 2 x 0 is a budget no scan can meet and a stub that burns nothing.
const stubBudget = (realMs) => Math.max(2 * realMs, referenceMs());

const roots = [];
// Every project a case built is removed when the case ends (pass, fail or cancel), not at process exit.
const cleanRoots = () => { for (const r of roots.splice(0)) fs.rmSync(r, { recursive: true, force: true }); };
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
  after(cleanRoots);
  for (const unit of UNITS) {
    it(`${JSON.stringify(unit)} on one line: 64 KB -> 512 KB grows linearly`, async (t) => {
      t.after(cleanRoots);
      // maxEscalation 1: the module skips files over 1 MiB, so the window must stay at the sizes given.
      const m = await assertNotSuperlinear(assert, `moneyFloat ${JSON.stringify(unit)}`,
        (bytes) => makeScan(unit.repeat(Math.ceil(bytes / unit.length))),
        { sizes: [64 * 1024, 512 * 1024], maxEscalation: 1, maxRounds: 6 });
      assert.ok(m.ratio < m.limit, `x${m.ratio.toFixed(1)} time for x${m.k} input`);
      await assertCpuBudget(`moneyFloat ${JSON.stringify(unit)}`, makeScan(unit.repeat(Math.ceil((1024 * 1024) / unit.length))));
    });
  }

  it('control: a linear but slow stub passes the growth check and fails the absolute CPU budget', async (t) => {
    t.after(cleanRoots);
    const unit = UNITS[0];
    // The stub burns 1.5 x the budget per MB, so a budget calibrated to a loaded host (40 x its slow reference, tens of
    // seconds of burn x 3 runs) made this one case the whole file's cost. Here the budget is twice the real 1 MB scan's own
    // CPU (best of 2, one measurement for burn and judge): the plain scan fits it, the stub (scan + 1.5 x budget) cannot.
    const real = makeScan(unit.repeat(Math.ceil((1024 * 1024) / unit.length)));
    const budget = stubBudget(Math.min(await cpuMs(real), await cpuMs(real)));
    const mk = (bytes, scale) => slowLinear(bytes, makeScan(unit.repeat(Math.ceil(bytes / unit.length))), scale, budget);
    await assertNotSuperlinear(assert, 'slow linear stub', (b) => mk(b, 0.05), // small scale: growth is scale-free, keep it cheap
      { sizes: [64 * 1024, 512 * 1024], maxEscalation: 1, maxRounds: 6 });
    await assertCpuBudget('plain scan (control for the stub)', real, budget); // the budget is not simply unreachable
    await assert.rejects(assertCpuBudget('slow linear stub', mk(1024 * 1024), budget), /budget/);
  });

  it('control: a coarse CPU clock (the real scan reads 0 ms) still leaves a budget the stub exceeds', async () => {
    const budget = stubBudget(0);
    assert.ok(budget > 0, 'a zero budget is unreachable for the plain scan and burns nothing in the stub');
    assert.equal(budget, referenceMs(), 'the floor is the calibrated reference');
    const burn = slowLinear(1 << 20, async () => {}, 1.5, budget);
    await assert.rejects(assertCpuBudget('slow linear stub', burn, budget), /budget/);
    await assertCpuBudget('instant scan on a coarse clock', async () => {}, budget);
  });

  it('control: the rule still fires on a real money cast beside the long line', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-rcr-perf-ctl-'));
    fs.mkdirSync(path.join(root, 'src'));
    fs.writeFileSync(path.join(root, 'src/a.js'), 'const price: number = parseFloat(input);\nconst r = price * 1.15;\n');
    const names = [];
    try {
      await new MoneyFloat().run({ addCheck: (n, p) => { if (p === false) names.push(n.split(':')[1]); } }, { projectRoot: root });
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
    assert.ok(names.includes('js-parse-float'), names.join());
  });
});
