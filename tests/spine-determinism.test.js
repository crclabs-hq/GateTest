/**
 * Spine determinism — the layering report must not depend on readdir order.
 *
 * The import-graph walk used to take `fs.readdirSync` order, findLayerViolations
 * kept insertion order, and spine-health shows only the first
 * MAX_PER_CATEGORY (5) of them, so a filesystem with a different directory order
 * showed a different 5 (and a different report). Here the same tree is walked
 * under two opposite readdir orders and every output must be identical.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const { makeTempDir } = require('./helpers/tmp-dir');
const { TestResult } = require('../src/core/runner');
const { collectSourceFiles } = require('../src/core/import-graph');
const { findLayerViolations } = require('../src/core/spine-metrics');
const SpineHealthModule = require('../src/modules/spine-health');

const pad = (n) => String(n).padStart(2, '0');

/** 40 routes -> services (the grain) and 7 services -> routes (the violations). */
function buildFixture() {
  const root = makeTempDir('gt-spine-det-');
  fs.mkdirSync(path.join(root, 'routes'));
  fs.mkdirSync(path.join(root, 'services'));
  for (let i = 0; i < 40; i++) {
    fs.writeFileSync(path.join(root, 'routes', `r${pad(i)}.js`),
      `const s = require('../services/s${pad(i % 10)}');\nmodule.exports = s;\n`);
  }
  for (let i = 0; i < 10; i++) {
    const back = i < 7 ? `require('../routes/r${pad(30 + i)}');\n` : '';
    fs.writeFileSync(path.join(root, 'services', `s${pad(i)}.js`), `${back}module.exports = {};\n`);
  }
  return root;
}

/** Run `fn` with readdirSync entries kept in order or reversed. */
function withReaddirOrder(order, fn) {
  const real = fs.readdirSync;
  fs.readdirSync = function patched(...args) {
    const out = real.apply(this, args);
    return order === 'reverse' && Array.isArray(out) ? [...out].reverse() : out;
  };
  try { return fn(); } finally { fs.readdirSync = real; }
}

async function layeringChecks(root) {
  const result = new TestResult('spineHealth');
  await new SpineHealthModule().run(result, { projectRoot: root });
  return result.checks
    .filter((c) => /layer/.test(c.name))
    .map((c) => `${c.name}|${c.passed}|${c.message || (c.details && c.details.message) || ''}`);
}

describe('spine determinism', () => {
  const root = buildFixture();

  it('control: the stub really changes the order readdirSync returns', () => {
    const fwd = withReaddirOrder('forward', () => fs.readdirSync(path.join(root, 'routes')));
    const rev = withReaddirOrder('reverse', () => fs.readdirSync(path.join(root, 'routes')));
    assert.deepStrictEqual([...fwd].reverse(), rev);
    assert.notDeepStrictEqual(fwd, rev);
  });

  it('collectSourceFiles returns one sorted order under either readdir order', () => {
    const a = withReaddirOrder('forward', () => collectSourceFiles(root));
    const b = withReaddirOrder('reverse', () => collectSourceFiles(root));
    assert.deepStrictEqual(a, b);
    assert.ok(a.length >= 50);
  });

  it('findLayerViolations is independent of edge arrival order', () => {
    const rel = (p) => p.replace(/^\/p\//, '');
    const edges = [];
    for (let i = 0; i < 40; i++) edges.push({ from: `/p/routes/r${pad(i)}.js`, to: `/p/services/s${pad(i % 10)}.js`, kind: 'static', line: 1 });
    for (let i = 0; i < 7; i++) edges.push({ from: `/p/services/s${pad(i)}.js`, to: `/p/routes/r${pad(30 + i)}.js`, kind: 'static', line: 1 });
    const a = findLayerViolations(edges, rel);
    const b = findLayerViolations([...edges].reverse(), rel);
    assert.strictEqual(a.length, 7);
    assert.deepStrictEqual(a, b);
  });

  it('layering report (the 5 shown) is identical under both readdir orders', async () => {
    const a = await withReaddirOrder('forward', () => layeringChecks(root));
    const b = await withReaddirOrder('reverse', () => layeringChecks(root));
    assert.ok(a.some((l) => l.startsWith('spine-health:layering')), `no layering check in: ${a.join('\n')}`);
    assert.deepStrictEqual(a, b);
  });
});
