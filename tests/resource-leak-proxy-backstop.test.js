'use strict';

// The proxy-stream rules' backstop: every review shape at about 1 MB takes under 2 s of CPU, and when it
// comes back checked its time grows no faster than ~linearly from 1/8 of that size (minimum against minimum).
// The source rule is in tests/resource-leak-proxy-bounded.test.js and the growth tests in
// tests/resource-leak-proxy-growth.test.js. Each file has its own --test-timeout (run 2156, PR #8622: the three
// together passed 60 s under CI load).

const { describe, it } = require('node:test');
const assert = require('node:assert');
const { REVIEW_AB, REVIEW_C } = require('./helpers/resource-leak-proxy-shapes');
const { scanProxyStream } = require('../src/modules/resource-leak-proxy-stream');

/**
 * The backstop's growth verdict: 8x the input may cost at most 8^1.5 (22.6x) the time, with 5 ms of clock grain.
 * `firstBigMs` is the 1 MB run already timed for the 2 s ceiling; `timeBig` and `timeSmall` time one more run.
 * Both sides are minima. The 1/8 size is the best of three warm runs; the 1 MB size was one cold run, which
 * carries the JIT warm-up and the first GC (run 2107, PR #8622: manyFetches 458 ms vs 18.4 ms, x25, where
 * both sizes grow x6-x8 per 8x when warm). So a miss is confirmed before failing, the rule of
 * tests/helpers/bounded-work.js: the 1 MB size is re-timed up to three times and its minimum judged.
 * A real super-linear term shows at every sample; the limit and the 2 s ceiling are unchanged.
 */
function linearWhenJudged(firstBigMs, timeBig, timeSmall) {
  const small = Math.min(timeSmall(), timeSmall(), timeSmall());
  const within = (ms) => ms < 22.6 * small + 5;
  let big = firstBigMs;
  for (let i = 0; i < 3 && !within(big); i += 1) big = Math.min(big, timeBig());
  return { ok: within(big), big, small };
}

/**
 * The backstop's 2 s ceiling, under the same confirm-before-failing rule. A 1 MB input that the budget cuts
 * off (200 units per character) costs the time to spend that budget, about 0.65 s here. Run 2141 on PR #8622
 * timed it once, cold, beside three other test files and nine other lanes, and read 2022 ms for ifElseChain.
 * process.cpuUsage also counts V8's parallel GC threads. So a miss re-times the same input up to three
 * times and judges the minimum. Work that really overruns the ceiling misses at every sample. The 2 s limit
 * is unchanged.
 */
function underCeilingWhenJudged(firstMs, timeAgain) {
  let ms = firstMs;
  for (let i = 0; i < 3 && ms >= 2000; i += 1) ms = Math.min(ms, timeAgain());
  return { ok: ms < 2000, ms };
}

describe('proxy-stream rules: the 1 MB backstop compares like with like', () => {
  const seq = (ms) => { let i = 0; return () => ms[Math.min(i++, ms.length - 1)]; };
  it('a cold first 1 MB run (JIT warm-up, first GC) is not read as growth (run 2107: 458 ms vs 18.4 ms)', () => {
    const v = linearWhenJudged(458, seq([150, 148, 149]), seq([18.4, 19, 18.6]));
    assert.deepStrictEqual([v.ok, v.big, v.small], [true, 150, 18.4]);
  });
  it('CONTROL: work that is super-linear at every sample still fails', () => {
    const v = linearWhenJudged(458, seq([455, 460, 457]), seq([18.4, 19, 18.6]));
    assert.deepStrictEqual([v.ok, v.big], [false, 455]);
  });
  it('CONTROL: a clean first run is judged on that run alone', () => {
    let extra = 0;
    const v = linearWhenJudged(150, () => { extra += 1; return 1; }, seq([18.4]));
    assert.deepStrictEqual([v.ok, extra], [true, 0]);
  });
  it('a cold 1 MB run over the 2 s ceiling is re-timed, not failed (run 2141: ifElseChain 2022 ms)', () => {
    const v = underCeilingWhenJudged(2022, seq([1210, 1190, 1205]));
    assert.deepStrictEqual([v.ok, v.ms], [true, 1210]);
  });
  it('CONTROL: work over the 2 s ceiling at every sample still fails', () => {
    const v = underCeilingWhenJudged(2400, seq([2350, 2390, 2310]));
    assert.deepStrictEqual([v.ok, v.ms], [false, 2310]);
  });
  it('CONTROL: a first run under the ceiling is judged on that run alone', () => {
    let extra = 0;
    const v = underCeilingWhenJudged(640, () => { extra += 1; return 1; });
    assert.deepStrictEqual([v.ok, v.ms, extra], [true, 640, 0]);
  });
});

describe('proxy-stream rules: every review shape at 1 MB is bounded', () => {
  const cpu = () => { const u = process.cpuUsage(); return (u.user + u.system) / 1000; };
  const timed = (src) => { const t = cpu(); const r = scanProxyStream(src, 'src/a.ts'); return { ms: cpu() - t, r }; };
  const all = { ...REVIEW_AB, ...REVIEW_C };
  it('every review shape is here (30 from 9391bebb and 1416a774, 7 from c6daa6da)', () => {
    assert.deepStrictEqual([Object.keys(REVIEW_AB).length, Object.keys(REVIEW_C).length], [30, 7]);
  });
  for (const [shape, mk] of Object.entries(all)) {
    it(`${shape}: under 2 s of CPU at 1 MB, and linear when judged`, () => {
      const unit = Math.max(1, mk(2).length - mk(1).length);
      const n = Math.max(8, Math.round((1 << 20) / unit));
      const bigSrc = mk(n);
      const big = timed(bigSrc);
      const ceil = underCeilingWhenJudged(big.ms, () => timed(bigSrc).ms);
      assert.ok(ceil.ok, `${shape}: ${Math.round(ceil.ms)} ms of CPU at ${n} (${bigSrc.length} bytes), the least of up to four runs`);
      if (big.r.notChecked) return;
      const small = mk(Math.max(1, Math.round(n / 8)));
      const v = linearWhenJudged(ceil.ms, () => timed(bigSrc).ms, () => timed(small).ms);
      assert.ok(v.ok, `${shape}: judged at 1 MB but ${Math.round(v.big)} ms vs ${v.small.toFixed(1)} ms at 1/8`);
    });
  }
});
