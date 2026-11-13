'use strict';
/**
 * GT-F.27: no public flywheel / noise figure counts test or fixture data.
 *
 * The /noise page, /api/noise and /api/telemetry/noise all read through
 * readRuleNoiseRows. The ingest sanitizer keeps whatever `source` a client
 * sent, so a test or probe row is stored; the public read must not count it.
 * The pattern-miner's model-share figure (the PR 7018 defect) is internal and
 * already excludes fixture rule keys (tests/pattern-miner-fixture-keys.test.js).
 */
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { sanitizeRecord, PUBLIC_FIGURE_SOURCES, isPublicFigureSource } = require('../website/app/lib/scan-telemetry-sanitize.js');

const rec = (source) => ({ source, suite: 'quick', gateStatus: 'PASSED', modules: [], rules: [{ id: 'lint:x', fired: 3, silenced: 1 }] });

test('control: real surfaces and the hosted route are counted', () => {
  for (const s of ['cli', 'mcp', 'action', 'vscode', 'website']) {
    assert.ok(isPublicFigureSource(sanitizeRecord(rec(s)).record.source), s);
  }
});

test('a fixture, test or unnamed source is stored by the sanitizer but not countable', () => {
  for (const s of ['test', 'fixture', 'unit-test', 'probe', undefined, '']) {
    const r = sanitizeRecord(rec(s));
    assert.ok(r.ok, 'the sanitizer still accepts it (it is stored)');
    assert.strictEqual(isPublicFigureSource(r.record.source), false, String(s));
  }
});

test('the public noise read filters on the one imported source list', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'website/app/lib/scan-telemetry-store.ts'), 'utf8');
  const read = src.slice(src.indexOf('export async function readRuleNoiseRows'));
  assert.match(read, /source = ANY\(\$\{\[\.\.\.PUBLIC_FIGURE_SOURCES\]\}\)/);
  assert.match(src, /PUBLIC_FIGURE_SOURCES[^\n]*\} = require\("\.\/scan-telemetry-sanitize"\)/);
  assert.deepStrictEqual([...PUBLIC_FIGURE_SOURCES].sort(), ['action', 'cli', 'mcp', 'vscode', 'website']);
});
