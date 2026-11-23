'use strict';

// The namespaces a customer-shown rule id may start with are generated from the engine (never typed): this fails when
// the committed list is stale, when a real rule id starts with a namespace outside it, and when the extractor stops
// finding a namespace that no registry module id spells (`taint`, `docs`).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { collectNamespaces, render, OUT } = require('../scripts/generate-rule-namespaces');
const NAMESPACES = require('../website/app/lib/rule-namespaces.json');

test('rule-namespaces.json is exactly what the generator writes', () => {
  assert.equal(fs.readFileSync(OUT, 'utf8'), render(collectNamespaces()), 'run: node scripts/generate-rule-namespaces.js');
});

test('control pair: a namespace the modules mint is listed, an invented one is not', () => {
  for (const ns of ['secrets', 'taint', 'docs', 'ci-security', 'cve-feed', 'forensicStub', 'cross-file-taint']) assert.ok(NAMESPACES.includes(ns), ns);
  for (const ns of ['x', 'TypeError', 'ECONNREFUSED', 'db.internal', 'gatetest-1', 'error', 'http', 'node']) assert.ok(!NAMESPACES.includes(ns), ns);
});

test('every distinct real rule id (six third-party repos plus the fixtures run) starts with a listed namespace', () => {
  const real = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures/real-rule-ids.json'), 'utf8'));
  const outside = [...new Set(real.map((r) => r.split(':')[0]))].filter((ns) => !NAMESPACES.includes(ns));
  assert.deepEqual(outside, []);
});
