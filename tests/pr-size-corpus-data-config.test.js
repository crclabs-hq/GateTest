'use strict';

// prSize — the repo's own .gatetest.json excludes dated, script-written or judge-written precision
// data (holdout verdicts and detail, answer-key results) from the line ceiling, by dated filename
// shape. Control pair: those names are exempt; code and the hand-written answer-key config beside
// them stay counted.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const cfg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '.gatetest.json'), 'utf8'));
const res = cfg.modules.prSize.excludePatterns.map((p) => new RegExp(p));
const excluded = (f) => res.some((r) => r.test(f));

describe('prSize corpus data excludes (.gatetest.json)', () => {
  it('exempts dated precision data', () => {
    for (const f of [
      'docs/precision/holdout-b-2026-11-25-detail.json',
      'reliability-corpus/verdicts/holdout-a-2026-11-25.json',
      'reliability-corpus/answer-keys/results-2026-11-25.json',
    ]) assert.ok(excluded(f), f);
  });
  it('still counts code, tests and hand-written answer-key config', () => {
    for (const f of [
      'scripts/answer-key-precision.js',
      'scripts/lib/answer-key-scoring.js',
      'reliability-corpus/answer-keys/map.json',
      'reliability-corpus/answer-keys/datasets.json',
      'reliability-corpus/answer-keys/results-latest.json',
      'docs/precision/holdout-notes.md',
      'src/modules/results-2026-11-25.json',
    ]) assert.ok(!excluded(f), f);
  });
});
