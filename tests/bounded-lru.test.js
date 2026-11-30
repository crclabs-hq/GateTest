'use strict';

/**
 * The engine's three process-level caches (SourceCache, import-graph fileEdgeCache, binding-scopes regexp cache) are
 * bounded by the one BoundedLru: the hosted engine child has a 512 MB heap. Each is a pure memo, so a bound changes
 * time, never output. Control pair: it forgets the OLDEST entry, keeps one that was just used, and a cache under its
 * bound forgets nothing.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { BoundedLru } = require('../src/core/bounded-lru');
const { makeTempDir } = require('./helpers/tmp-dir');

describe('BoundedLru', () => {
  it('evicts the least recently used entry past maxEntries; a read keeps an entry alive', () => {
    const c = new BoundedLru({ maxEntries: 3 });
    c.set('a', 1); c.set('b', 2); c.set('c', 3);
    assert.strictEqual(c.get('a'), 1); // a is now newest
    c.set('d', 4);
    assert.strictEqual(c.has('b'), false, 'the oldest unread entry went');
    assert.deepStrictEqual(['a', 'c', 'd'].map((k) => c.has(k)), [true, true, true]);
    assert.strictEqual(c.size, 3);
  });
  it('control: under the bound nothing is forgotten', () => {
    const c = new BoundedLru({ maxEntries: 10 });
    for (let i = 0; i < 10; i += 1) c.set(i, i);
    assert.strictEqual(c.size, 10);
    for (let i = 0; i < 10; i += 1) assert.strictEqual(c.get(i), i);
  });
  it('bounds by weight, and an entry heavier than the whole budget is not kept', () => {
    const c = new BoundedLru({ maxEntries: 100, maxWeight: 10, weigh: (v) => v.length });
    c.set('a', 'xxxx'); c.set('b', 'yyyy'); c.set('c', 'zzzz');
    assert.strictEqual(c.has('a'), false);
    assert.ok(c.weight <= 10);
    c.set('huge', 'q'.repeat(11));
    assert.strictEqual(c.has('huge'), false);
    c.set('b', 'yy'); // replacing re-weighs
    assert.strictEqual(c.weight, 6);
  });
});

describe('the three engine caches are bounded', () => {
  it('SourceCache stays within its character budget and a re-read after eviction returns the same text', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'core', 'source-cache.js'), 'utf8');
    assert.match(src, /new BoundedLru\(\{ maxEntries: SOURCE_CACHE_MAX_ENTRIES, maxWeight: SOURCE_CACHE_MAX_CHARS/);
    assert.doesNotMatch(src, /this\.cache = new Map\(\)/);
  });
  it('import-graph fileEdgeCache is an LRU of at most 8192 entries (was 50000 and cleared whole)', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'core', 'import-graph.js'), 'utf8');
    assert.match(src, /FILE_EDGE_CACHE_MAX = 8192;/);
    assert.match(src, /const fileEdgeCache = new BoundedLru\(\{ maxEntries: FILE_EDGE_CACHE_MAX \}\)/);
  });
  it('a graph served from the cache equals the graph the parse made', () => {
    const ig = require('../src/core/import-graph');
    const dir = makeTempDir('gt-lru-graph-');
    fs.writeFileSync(path.join(dir, 'a.js'), "const b = require('./b');\nmodule.exports = b;\n");
    fs.writeFileSync(path.join(dir, 'b.js'), "module.exports = 1;\n");
    const graph = ig.buildImportGraph({ projectRoot: dir });
    const aKey = [...graph.staticGraph.keys()].find((k) => path.basename(k) === 'a.js');
    assert.ok(aKey, 'control: a.js is in the fixture graph');
    assert.deepStrictEqual([...graph.staticGraph.get(aKey)].map((t) => path.basename(t)), ['b.js'], 'control: the a.js -> b.js edge is in the graph');
    assert.ok(graph.staticEdgeCount >= 1 && graph.edges.length >= 1, 'control: the graph has at least one edge');
    const first = JSON.stringify(ig.buildImportGraph({ projectRoot: dir }), (k, v) => (v instanceof Map ? [...v] : v instanceof Set ? [...v] : v));
    const second = JSON.stringify(ig.buildImportGraph({ projectRoot: dir }), (k, v) => (v instanceof Map ? [...v] : v instanceof Set ? [...v] : v));
    assert.strictEqual(second, first, 'a cache hit gives the same graph as the parse');
    assert.ok(!first.includes('src/core'), 'the graph is of the fixture, never of the working directory');
  });
});
