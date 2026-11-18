'use strict';

// The proxy-stream rules (src/modules/resource-leak-proxy-*.js): a growth test for every shape a review
// measured. The source rule and the run-time key checks are in tests/resource-leak-proxy-bounded.test.js; the
// 1 MB backstop is in tests/resource-leak-proxy-backstop.test.js. Each file has its own --test-timeout (run 2156,
// PR #8622: the three together passed 60 s under CI load).

const { describe, it } = require('node:test');
const assert = require('node:assert');
const { assertNotSuperlinear } = require('./helpers/bounded-work');
const { REVIEW_C, LONG_NAMES, manyColliding } = require('./helpers/resource-leak-proxy-shapes');
const { scanProxyStream } = require('../src/modules/resource-leak-proxy-stream');

describe('proxy-stream rules: the c6daa6da review shapes grow linearly', () => {
  const SIZES = { nestResp: [500, 4000], nestRespJson: [500, 4000], nestFetch: [500, 4000], readsThenVars: [500, 4000], bufBlocks: [500, 4000], spans: [25, 200] };
  for (const [shape, sizes] of Object.entries(SIZES)) {
    it(`${shape} grows linearly`, async () => {
      await assertNotSuperlinear(assert, `proxy stream: ${shape}`, (n) => {
        const src = REVIEW_C[shape](n);
        return () => scanProxyStream(src, 'src/a.ts');
      }, { sizes });
    });
  }
});

describe('proxy-stream rules: a long name read under many blocks costs linear time', () => {
  // A response name over 4096 characters is not judged (its patterns are compiled from it), so longName
  // stays at the sizes given; the clone name is never compiled, and longClone may climb.
  for (const [shape, sizes, maxEscalation] of [['longName', [500, 4000], 1], ['longClone', [1000, 8000], undefined]]) {
    it(`${shape}: name length and block depth grow together, linearly`, async () => {
      await assertNotSuperlinear(assert, `proxy stream: ${shape}`, (n) => {
        const src = LONG_NAMES[shape](n);
        return () => scanProxyStream(src, 'src/a.ts');
      }, { sizes, maxEscalation });
    });
  }
});

describe('proxy-stream rules: names whose hashes collide', () => {
  it('many colliding names cost linear time: each comparison in the bucket is charged', async () => {
    await assertNotSuperlinear(assert, 'proxy stream: colliding names', (k) => {
      const src = manyColliding(k);
      return () => scanProxyStream(src, 'src/a.ts');
    }, { sizes: [1024, 8192], maxEscalation: 1 });
  });
});
