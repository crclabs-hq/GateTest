'use strict';

// The proxy-stream rules (src/modules/resource-leak-proxy-*.js) must cost at most the budget on any input
// and never come back checked after super-linear work. Reviews of 9391bebb, 1416a774 and c6daa6da each
// found a new uncharged scan, so the guarantee is held in three ways, one test file each (split 2026-11-19:
// as one file it took 62 s alone on a loaded host, over the 60 s file timeout):
//   1. tests/resource-leak-proxy-charged.test.js: a source rule. No proxy module calls a text method
//      (test, exec, slice, indexOf, ...) on non-constant text except through
//      resource-leak-proxy-budget.js, which charges what it reads;
//   2. tests/resource-leak-proxy-bounded.test.js: a growth test for every shape a review measured;
//   3. tests/resource-leak-proxy-1mb.test.js: a backstop. Every review shape at about 1 MB takes under
//      2 s of CPU, and when it comes back checked its time grows no faster than ~linearly from 1/8 of
//      that size; plus long names, the key watch and colliding names.
// This file: part 3, the 1 MB backstop, long names, the key watch and colliding names.

const { describe, it } = require('node:test');
const assert = require('node:assert');
const path = require('path');
const { assertNotSuperlinear, cpuClock } = require('./helpers/bounded-work');
const { scanProxyStream } = require('../src/modules/resource-leak-proxy-stream');
const { fn, REVIEW_C, REVIEW_AB, LONG_NAMES } = require('./helpers/resource-leak-proxy-shapes');

// The shapes run in several suites: the runner's per-test timeout covers a whole suite, and 37 shapes in one took 10 s of CPU idle (cancelled
// at 60 s on a saturated CI runner, 6x). Each suite is a fifth of that. Same shapes, same assertions.
const SHAPE_SUITES = 5;
const SHAPE_ENTRIES = Object.entries({ ...REVIEW_AB, ...REVIEW_C });
for (let g = 0; g < SHAPE_SUITES; g += 1) describe(`proxy-stream rules: every review shape at 1 MB is bounded (${g + 1}/${SHAPE_SUITES})`, () => {
  // The one CPU clock (tests/helpers/bounded-work.js): the calling thread's CPU time, so V8's GC helper threads are not charged.
  const cpu = cpuClock;
  const timed = (src) => { const t = cpu(); const r = scanProxyStream(src, 'src/a.ts'); return { ms: cpu() - t, r }; };
  // A raw CPU budget on a contended host measures the host (SMT siblings, frequency scaling, cache contention
  // inflate CPU time 2-4x), so the 1 MB budget is calibrated: sixteen plain linear regex passes over 1 MB, timed in this
  // process just before the measurement (best of 3), says how fast this host is right now. The budget is
  // max(2000 ms, CALIBRATION_K x that). Idle, the slowest shape (ifElseChain) costs about 11x the reference (15 runs, max 11.4),
  // K = 40 leaves ~3.5x margin, and a shape that goes quadratic costs hundreds of times more, so it still fails.
  const CALIBRATION_K = 40;
  const refText = 'abc def(ghi) {jkl};\n'.repeat(Math.ceil((1 << 20) / 20));
  // One calibration serves every shape run within 2 s of CPU of it (37 shapes x 3 passes was ~5 s of the file's budget alone).
  let cached = null;
  const reference = () => {
    if (cached && cpu() - cached.at < 2000) return cached.ms;
    const once = () => { const t = cpu(); for (let k = 0; k < 16; k++) { const re = /[a-z]+\(/g; while (re.exec(refText)) { /* linear scan */ } } return cpu() - t; };
    const ms = Math.max(1, Math.min(once(), once(), once()));
    cached = { ms, at: cpu() };
    return ms;
  };
  for (const [shape, mk] of SHAPE_ENTRIES.filter((_, i) => i % SHAPE_SUITES === g)) {
    it(`${shape}: bounded CPU at 1 MB (calibrated), and linear when judged`, async () => {
      const unit = Math.max(1, mk(2).length - mk(1).length);
      const n = Math.max(8, Math.round((1 << 20) / unit));
      const src = mk(n);
      const ref = reference();
      const big = timed(src);
      const budget = Math.max(2000, CALIBRATION_K * ref);
      assert.ok(big.ms < budget, `${shape}: ${Math.round(big.ms)} ms of CPU at ${n} (${src.length} bytes), budget ${Math.round(budget)} ms (reference ${ref.toFixed(1)} ms)`);
      if (big.r.notChecked) return;
      // The backstop is the shared growth check: 8x the input may cost at most 8^1.5 (22.6x) the time, measured as the
      // minimum over adaptive samples of the main thread's CPU time, with a confirm-before-failing phase.
      const small = Math.max(1, Math.round(n / 16)); // 64 KB to 512 KB: the same x8 window, half the cost; the 1 MB budget above is still measured at 1 MB
      await assertNotSuperlinear(assert, `${shape}: judged at 1 MB`, (m) => {
        const text = mk(m);
        return () => scanProxyStream(text, 'src/a.ts');
      }, { sizes: [small, Math.max(small * 8, Math.round(n / 2))], maxEscalation: 1, runs: 3, minRounds: 1, maxRounds: 3, samplingBudgetMs: 50 });
    });
  }
});

describe('proxy-stream rules: a long name read under many blocks costs linear time and bounded heap', () => {
  // A response name over 4096 characters is not judged (its patterns are compiled from it), so longName
  // stays at the sizes given; the clone name is never compiled, and longClone may climb.
  // longClone climbs at most x4 and samples at most 6 rounds (the default climb to x64 cost 18 s of this file's 60 s on a loaded box).
  for (const [shape, sizes, maxEscalation] of [['longName', [500, 4000], 1], ['longClone', [1000, 8000], 4]]) {
    it(`${shape}: name length and block depth grow together, linearly`, async () => {
      await assertNotSuperlinear(assert, `proxy stream: ${shape}`, (n) => {
        const src = LONG_NAMES[shape](n);
        return () => scanProxyStream(src, 'src/a.ts');
      }, { sizes, maxEscalation, ...(shape === 'longClone' ? { maxRounds: 6 } : {}) });
    });
  }
  it('a 4000-character name (20000 for a clone) under 20000 blocks fits in a 64 MB heap and is judged', () => {
    const { spawnSync } = require('child_process');
    const mod = path.join(__dirname, '../src/modules/resource-leak-proxy-stream.js');
    for (const [shape, n] of [['longName', 4000], ['longClone', 20000]]) {
      const code = `const { scanProxyStream } = require(${JSON.stringify(mod)}); const mk = ${LONG_NAMES[shape].toString()};`
        + ` process.stdout.write(String(scanProxyStream(mk(${n}, 20000), 'src/a.ts').notChecked));`;
      const run = spawnSync(process.execPath, ['--max-old-space-size=64', '-e', code], { encoding: 'utf8', timeout: 60000 });
      assert.deepStrictEqual([shape, run.status, run.stdout], [shape, 0, 'false'], `${shape}: ${run.signal || ''} ${(run.stderr || '').slice(-400)}`);
    }
  });
  it('a response name too long to compile into a pattern comes back not checked, and does not throw', () => {
    const r = scanProxyStream(LONG_NAMES.longName(40000, 1), 'src/a.ts');
    assert.deepStrictEqual([r.notChecked, r.findings.length], [true, 0]);
  });
});

// B2, at run time: no Map or Set in a scan is keyed by text of the input. Every lookup made while the
// scanner runs is watched; a string key longer than the longest constant key (a rule name) means a key
// was built from the input, which is hashed per lookup outside the budget (review of 892b13f1).
describe('proxy-stream rules: no Map or Set key is built from the input', () => {
  const KEY_MAX = 32;
  const longest = (run) => {
    let max = 0;
    const saved = [];
    for (const C of [Map, Set]) {
      for (const k of ['get', 'has', 'set', 'add', 'delete']) {
        const orig = C.prototype[k];
        if (!orig) continue;
        saved.push([C, k, orig]);
        C.prototype[k] = function watched(key, ...rest) {
          if (typeof key === 'string' && key.length > max) max = key.length;
          return orig.call(this, key, ...rest);
        };
      }
    }
    try { run(); } finally { for (const [C, k, orig] of saved) C.prototype[k] = orig; }
    return max;
  };
  const W = 'w'.repeat(3000);
  const LONG_IDS = {
    ...LONG_NAMES,
    guardIdent: (n) => fn(`const ${W} = r.ok;\n${`if (${W} && ${W}) { await r.text(); }\n`.repeat(n)}`),
    builtinIdent: (n) => fn(`${`if (${W}(r.status)) { await r.text(); }\n`.repeat(n)}`),
    timerName: (n) => `async function h(u, out){ const ${W} = new AbortController(); const t${W} = setTimeout(() => ${W}.abort(), 9);\n const r = await fetch(u, { signal: ${W}.signal }); out.write(r.body);\n${`clearTimeout(t${W});\n`.repeat(n)}}\n`,
    bufName: (n) => fn(`${`{ const ${W} = await r.text(); res.status(r.status).send(${W}); }\n`.repeat(n)}`),
    headerArg: (n) => fn(`${`if (r.headers.get('${W}')) { await r.text(); }\n`.repeat(n)}`),
  };
  for (const [shape, mk] of Object.entries({ ...REVIEW_AB, ...REVIEW_C, ...LONG_IDS })) {
    it(`${shape}: every key is an id, an offset or a constant`, () => {
      const src = mk(LONG_IDS[shape] ? 40 : 200);
      assert.ok(longest(() => scanProxyStream(src, 'src/a.ts')) <= KEY_MAX, `${shape}: a string key over ${KEY_MAX} characters`);
    });
  }
});

// Review of b0e46feb (F1): B.id's hash (FNV-1a, 32 bits) has precomputable collisions. This table is a
// Joux multicollision (13 chained pairs of 7-letter blocks after 'z', generated once): the 8192 names
// that pick one block of each pair all share one hash, so they all land in one bucket of B.id.
const MULTI = ['nhknmkp rnbjwbb', 'umpwxln bqqcxkm', 'zubyolj tvfjslp', 'pyzhhhh xnwyofr', 'adrjnfm lmybuwl', 'oeoswqa uuneqgd',
  'uyvhzco fzyanga', 'lgcystt xunqlgi', 'sigskyd iprdzfa', 'trjzwin jwjpeci', 'pffdckh ahdtwoq', 'oyqyaak eaowdkf', 'cmyrsil leijiss']
  .map((p) => p.split(' '));
const colliding = (k) => Array.from({ length: k }, (_, m) => `z${MULTI.map((p, j) => p[(m >> j) & 1]).join('')}`);
const manyColliding = (k) => `async function h(u){ const r = await fetch(u); AbortSignal;\n${colliding(k).map((n) => `const ${n} = 1;`).join('\n')}\n}\n`;
describe('proxy-stream rules: names whose hashes collide', () => {
  it('the table is a multicollision: 8192 names, one FNV-1a hash', () => {
    const fnv = (s) => { let h = 2166136261; for (let i = 0; i < s.length; i += 1) h = Math.imul(h ^ s.charCodeAt(i), 16777619); return h >>> 0; };
    const names = colliding(8192);
    assert.deepStrictEqual([new Set(names).size, new Set(names.map(fnv)).size], [8192, 1]);
  });
  it('many colliding names cost linear time: each comparison in the bucket is charged', async () => {
    await assertNotSuperlinear(assert, 'proxy stream: colliding names', (k) => {
      const src = manyColliding(k);
      return () => scanProxyStream(src, 'src/a.ts');
    }, { sizes: [1024, 8192], maxEscalation: 1 });
  });
  it('8192 colliding names spend the budget and come back not checked', () => {
    assert.strictEqual(scanProxyStream(manyColliding(8192), 'src/a.ts').notChecked, true);
  });
  it('a name that collides with the response name is a different name: its reads are not the response\'s', () => {
    const [v, w] = colliding(2);
    const body = (reader) => `async function h(u){\n const ${v} = await fetch(u);\n const ${w} = other();\n const b = await ${reader}.text();\n return new Response(b, { status: ${v}.status });\n}\n`;
    assert.deepStrictEqual(scanProxyStream(body(w), 'src/a.ts'), { findings: [], notChecked: false });
    assert.strictEqual(scanProxyStream(body(v), 'src/a.ts').findings.length, 1); // CONTROL: the response's own read fires
  });
});
