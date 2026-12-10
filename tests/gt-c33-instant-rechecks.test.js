'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vc = require('../src/core/verdict-cache');
const { makeTempDir } = require('./helpers/tmp-dir');

const LEDGER = path.join(__dirname, '..', 'website', 'app', 'data', 'rule-standing.json');
function project() {
  const root = makeTempDir('gt-c33-');
  fs.writeFileSync(path.join(root, 'a.js'), 'module.exports = 1;\n');
  return root;
}
const keyOf = (root, over = {}) => vc.buildKey({ projectRoot: root, engineVersion: '1.0.0', suite: 'quick', config: { a: 1 }, ledgerPath: LEDGER, ...over });
const summary = (gateStatus, extra = {}) => ({ gateStatus, modules: 3, ...extra });

test('hit on identical tree, labelled cached with original scan time', () => {
  const root = project();
  const key = keyOf(root);
  assert.ok(vc.store(root, key, '1.0.0', summary('PASSED'), 1000));
  const hit = vc.lookup(root, keyOf(root), '1.0.0', 2000);
  assert.strictEqual(hit.gateStatus, 'PASSED');
  assert.strictEqual(hit.cached.cached, true);
  assert.strictEqual(hit.cached.originalScanAt, new Date(1000).toISOString());
});

test('BLOCKED verdict is served as BLOCKED', () => {
  const root = project();
  vc.store(root, keyOf(root), '1.0.0', summary('BLOCKED'), 1000);
  assert.strictEqual(vc.lookup(root, keyOf(root), '1.0.0', 2000).gateStatus, 'BLOCKED');
});

test('miss on a one-byte change (control: unchanged still hits)', () => {
  const root = project();
  vc.store(root, keyOf(root), '1.0.0', summary('PASSED'), 1000);
  assert.ok(vc.lookup(root, keyOf(root), '1.0.0', 2000));
  fs.writeFileSync(path.join(root, 'a.js'), 'module.exports = 2;\n');
  assert.strictEqual(vc.lookup(root, keyOf(root), '1.0.0', 2000), null);
});

test('miss on engine version, suite and config change', () => {
  const root = project();
  vc.store(root, keyOf(root), '1.0.0', summary('PASSED'), 1000);
  assert.strictEqual(vc.lookup(root, keyOf(root, { engineVersion: '1.0.1' }), '1.0.1', 2000), null);
  assert.strictEqual(vc.lookup(root, keyOf(root, { suite: 'full' }), '1.0.0', 2000), null);
  assert.strictEqual(vc.lookup(root, keyOf(root, { config: { a: 2 } }), '1.0.0', 2000), null);
});

test('miss when the rule-standing ledger changes', () => {
  const root = project();
  const a = path.join(root, 'ledger-a.json');
  fs.writeFileSync(a, '{"v":1}');
  const k1 = keyOf(root, { ledgerPath: a });
  fs.writeFileSync(a, '{"v":2}');
  assert.notStrictEqual(k1, keyOf(root, { ledgerPath: a }));
});

test('NOT CHECKED and partial verdicts are never stored or served as a pass', () => {
  const root = project();
  const key = keyOf(root);
  assert.strictEqual(vc.store(root, key, '1.0.0', summary('NOT_CHECKED'), 1000), false);
  assert.strictEqual(vc.store(root, key, '1.0.0', summary('PARTIAL'), 1000), false);
  assert.strictEqual(vc.store(root, key, '1.0.0', summary('PASSED', { partial: true }), 1000), false);
  assert.strictEqual(vc.lookup(root, key, '1.0.0', 2000), null);
});

test('unreadable or corrupt cache is a miss, never an error', () => {
  const root = project();
  const key = keyOf(root);
  vc.store(root, key, '1.0.0', summary('PASSED'), 1000);
  const dir = path.join(root, '.gatetest', 'cache', 'verdicts');
  const file = path.join(dir, fs.readdirSync(dir)[0]);
  fs.writeFileSync(file, '{not json');
  assert.strictEqual(vc.lookup(root, key, '1.0.0', 2000), null);
  fs.writeFileSync(file, JSON.stringify({ key, payload: { gateStatus: 'PASSED' } }));
  assert.strictEqual(vc.lookup(root, key, '1.0.0', 2000), null, 'tampered entry rejected');
  assert.strictEqual(vc.lookup(path.join(root, 'nope'), key, '1.0.0', 2000), null);
  assert.strictEqual(vc.store(path.join(root, 'a.js', 'x'), key, '1.0.0', summary('PASSED')), false);
  assert.strictEqual(vc.buildKey({ projectRoot: path.join(root, 'missing'), engineVersion: '1', suite: 'quick', config: {}, ledgerPath: LEDGER }), null);
});

test('engine path: second identical run is served from cache, a change re-scans', async () => {
  const { GateTest } = require('../src/index');
  const root = project();
  fs.writeFileSync(path.join(root, 'package.json'), '{"name":"x","version":"1.0.0"}\n');
  const run = async () => new GateTest(root, { silent: true, verdictCache: true, noArtifacts: true }).init().runSuite('quick');
  const first = await run();
  assert.strictEqual(first.cached, undefined);
  process.exitCode = 0;
  const second = await run();
  process.exitCode = 0;
  if (['PASSED', 'BLOCKED'].includes(first.gateStatus)) {
    assert.strictEqual(second.cached && second.cached.cached, true);
    assert.strictEqual(second.gateStatus, first.gateStatus);
    fs.writeFileSync(path.join(root, 'a.js'), 'module.exports = 3;\n');
    const third = await run();
    process.exitCode = 0;
    assert.strictEqual(third.cached, undefined);
  } else {
    assert.strictEqual(second.cached, undefined, 'a non-complete verdict is never cached');
  }
});

test('a symlinked directory (node_modules link) is hashed by target, not followed or fatal', () => {
  const root = project();
  fs.symlinkSync(root, path.join(root, 'loop'));
  const h = vc.hashTree(root);
  assert.match(h, /^[0-9a-f]{64}$/);
  assert.strictEqual(vc.hashTree(root), h);
});

test('GateTest own output under .gatetest does not change the key; a custom module does (control)', () => {
  const root = project();
  const before = vc.hashTree(root);
  fs.mkdirSync(path.join(root, '.gatetest', 'reports'), { recursive: true });
  fs.writeFileSync(path.join(root, '.gatetest', 'reports', 'r.json'), '{}');
  fs.writeFileSync(path.join(root, '.gatetest', '.eslintcache'), 'x');
  assert.strictEqual(vc.hashTree(root), before);
  fs.mkdirSync(path.join(root, '.gatetest', 'modules'), { recursive: true });
  fs.writeFileSync(path.join(root, '.gatetest', 'modules', 'm.js'), 'x');
  assert.notStrictEqual(vc.hashTree(root), before);
});
