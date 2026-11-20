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
// This file: part 2, growth of the c6daa6da review shapes.

const { describe, it } = require('node:test');
const assert = require('node:assert');
const { assertNotSuperlinear } = require('./helpers/bounded-work');
const { scanProxyStream } = require('../src/modules/resource-leak-proxy-stream');
const { REVIEW_C } = require('./helpers/resource-leak-proxy-shapes');

describe('proxy-stream rules: the c6daa6da review shapes grow linearly and are judged', () => {
  const SIZES = { nestResp: [500, 4000], nestRespJson: [500, 4000], nestFetch: [500, 4000], readsThenVars: [500, 4000], bufBlocks: [500, 4000], spans: [25, 200] };
  for (const [shape, sizes] of Object.entries(SIZES)) {
    it(`${shape} grows linearly`, async () => {
      await assertNotSuperlinear(assert, `proxy stream: ${shape}`, (n) => {
        const src = REVIEW_C[shape](n);
        return () => scanProxyStream(src, 'src/a.ts');
      }, { sizes });
    });
  }
  it('CONTROL: at the sizes the review measured, each comes back judged, with no finding', () => {
    for (const [shape, n] of [['nestResp', 16000], ['nestRespJson', 16000], ['nestFetch', 16000], ['readsThenVars', 16000], ['bufBlocks', 16000], ['spans', 1600]]) {
      const r = scanProxyStream(REVIEW_C[shape](n), 'src/a.ts');
      assert.deepStrictEqual([shape, r.notChecked, r.findings.length], [shape, false, 0]);
    }
  });
});

// Review of b0e46feb (N3): a response name over NAME_CAP skips that response only; the rest of the file is judged.
describe('proxy-stream rules: a response name too long to judge', () => {
  it('the other functions of the file still report, and the file is marked not checked', () => {
    const L = 'a'.repeat(5000);
    const src = `async function f(u){ const ${L} = await fetch(u); return new Response(await ${L}.text(), { status: ${L}.status }); }\n`
      + 'async function g(u){ const r = await fetch(u); return new Response(await r.text(), { status: r.status }); }\n';
    const r = scanProxyStream(src, 'src/a.ts');
    assert.deepStrictEqual([r.notChecked, r.findings.map((x) => x.line)], [true, [2]]);
  });
});
