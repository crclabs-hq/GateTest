'use strict';

/**
 * GT-1.3 control-pair regression test for `tests/helpers/ts-transpile-cache.js`
 * and the shared TypeScript test loaders (`load-ts-route`, `load-ts-tree`,
 * `recording-host-client`).
 *
 * Verifies:
 *   1. Identical `(fileName, canonical compilerOptions, source)` hits the cache
 *      and matches raw `ts.transpileModule` byte-for-byte.
 *   2. Cached transpilation STILL compiles a fresh `new Module(...)` per load so
 *      mutable module state and injected mocks NEVER leak across test calls.
 *   3. Negative controls: changing `compilerOptions`, `source` text (inline or
 *      on disk at the same path), or `fileName` invalidates the cache; passing
 *      `transformers` bypasses the cache; cache size stays bounded.
 */

const { describe, it, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  transpileCached,
  transpileFileCached,
  getTranspileCacheStats,
  clearTranspileCache,
  MAX_CACHE_ENTRIES,
} = require('./helpers/ts-transpile-cache');
const { loadTsRoute, WEB } = require('./helpers/load-ts-route');
const { loadTsTree } = require('./helpers/load-ts-tree');
const { loadRecordingClient } = require('./helpers/recording-host-client');

const ts = require(path.join(WEB, 'node_modules', 'typescript', 'lib', 'typescript.js'));

function makeCountingTs() {
  let calls = 0;
  return {
    get calls() { return calls; },
    ModuleKind: ts.ModuleKind,
    ScriptTarget: ts.ScriptTarget,
    JsxEmit: ts.JsxEmit,
    transpileModule(source, opts) {
      calls += 1;
      return ts.transpileModule(source, opts);
    },
  };
}

describe('GT-1.3: ts-transpile-cache hit/miss and invalidation control pairs', () => {
  beforeEach(() => clearTranspileCache());
  after(() => clearTranspileCache());

  it('positive control: identical source, options (regardless of key order), and fileName hit cache and match raw output', () => {
    const wrappedTs = makeCountingTs();
    const src = 'export const add = (a: number, b: number): number => a + b;\n';
    const optsA = {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
      fileName: 'virtual/add.ts',
    };
    const optsB = {
      compilerOptions: { esModuleInterop: true, target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS },
      fileName: 'virtual/add.ts',
    };

    const first = transpileCached(wrappedTs, src, optsA);
    const second = transpileCached(wrappedTs, src, optsB);
    const raw = ts.transpileModule(src, optsA).outputText;

    assert.equal(first, raw);
    assert.equal(second, first);
    assert.equal(wrappedTs.calls, 1, 'underlying ts.transpileModule runs only once');
    assert.deepEqual(
      { hits: getTranspileCacheStats().hits, misses: getTranspileCacheStats().misses },
      { hits: 1, misses: 1 },
    );
  });

  it('negative controls: changing compilerOptions, source text, or fileName invalidates cache cleanly', () => {
    const wrappedTs = makeCountingTs();
    const srcA = 'export const greet = (name: string): string => `hi ${name}`;\n';
    const srcB = 'export const greet = (name: string): string => `bye ${name}`;\n';
    const es2020 = { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 };
    const es5 = { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES5 };

    const outEs2020 = transpileCached(wrappedTs, srcA, { compilerOptions: es2020, fileName: 'virtual/g.ts' });
    const outEs5 = transpileCached(wrappedTs, srcA, { compilerOptions: es5, fileName: 'virtual/g.ts' });
    const outSrcB = transpileCached(wrappedTs, srcB, { compilerOptions: es2020, fileName: 'virtual/g.ts' });
    const outOtherFile = transpileCached(wrappedTs, srcA, { compilerOptions: es2020, fileName: 'virtual/other.ts' });

    assert.notEqual(outEs2020, outEs5, 'different compilerOptions target produces different JS');
    assert.notEqual(outEs2020, outSrcB, 'different source produces different JS');
    assert.equal(outOtherFile, outEs2020, 'same source at another fileName produces equivalent JS but misses cache');
    assert.equal(wrappedTs.calls, 4);
    assert.equal(getTranspileCacheStats().hits, 0);
    assert.equal(getTranspileCacheStats().misses, 4);
  });

  it('negative control: on-disk edit at the same path invalidates transpileFileCached via content SHA-256', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-1-3-ts-cache-'));
    const file = path.join(dir, 'mutable.ts');
    const opts = { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 };
    try {
      fs.writeFileSync(file, 'export const VERSION: number = 1;\n');
      const v1a = transpileFileCached(ts, file, opts);
      const v1b = transpileFileCached(ts, file, opts);
      assert.equal(v1a, v1b);
      assert.equal(getTranspileCacheStats().hits, 1);

      fs.writeFileSync(file, 'export const VERSION: number = 2;\n');
      const v2 = transpileFileCached(ts, file, opts);
      assert.match(v1a, /VERSION = 1/);
      assert.match(v2, /VERSION = 2/);
      assert.equal(getTranspileCacheStats().misses, 2);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('negative control: custom transformers bypass the cache safely', () => {
    const wrappedTs = makeCountingTs();
    const src = 'export const n: number = 42;\n';
    const opts = { compilerOptions: { module: ts.ModuleKind.CommonJS }, fileName: 'virtual/t.ts', transformers: { before: [] } };
    transpileCached(wrappedTs, src, opts);
    transpileCached(wrappedTs, src, opts);
    assert.equal(wrappedTs.calls, 2);
    assert.equal(getTranspileCacheStats().bypasses, 2);
    assert.equal(getTranspileCacheStats().size, 0);
  });

  it('negative control: distinct ts compiler instances do not collide without clearing the cache', () => {
    const src = 'export const n: number = 1;\n';
    const opts = { compilerOptions: { module: ts.ModuleKind.CommonJS }, fileName: 'virtual/shared.ts' };
    const compilerA = { transpileModule: () => ({ outputText: '/* compiler-A */ exports.n = 1;\n' }) };
    const compilerB = { transpileModule: () => ({ outputText: '/* compiler-B */ exports.n = 1;\n' }) };

    const outA = transpileCached(compilerA, src, opts);
    const outB = transpileCached(compilerB, src, opts);
    assert.notEqual(outA, outB);
    assert.equal(transpileCached(compilerA, src, opts), outA);
    assert.equal(transpileCached(compilerB, src, opts), outB);
    assert.equal(getTranspileCacheStats(compilerA).size, 1);
    assert.equal(getTranspileCacheStats(compilerB).size, 1);
    assert.equal(getTranspileCacheStats().hits, 2);
    assert.equal(getTranspileCacheStats().misses, 2);
  });

  it('cache size stays bounded at MAX_CACHE_ENTRIES', () => {
    const fakeTs = { transpileModule: (source) => ({ outputText: source }) };
    for (let i = 0; i < MAX_CACHE_ENTRIES + 5; i += 1) {
      transpileCached(fakeTs, `export const v = ${i};`, { compilerOptions: {}, fileName: `f${i}.ts` });
    }
    assert.equal(getTranspileCacheStats(fakeTs).size, MAX_CACHE_ENTRIES);
    assert.equal(getTranspileCacheStats().size, MAX_CACHE_ENTRIES);
  });
});

describe('GT-1.3: cached transpilation preserves full per-call Module isolation', () => {
  beforeEach(() => clearTranspileCache());
  after(() => clearTranspileCache());

  it('loadTsTree hits cache while keeping mutable module-level state 100% isolated across loads', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-1-3-iso-'));
    const file = path.join(dir, 'counter.ts');
    try {
      fs.writeFileSync(
        file,
        'import { label } from "./dep";\nlet count = 0;\nexport function bump(): number { count += 1; return count; }\nexport function tag(): string { return label; }\n',
      );
      const modA = loadTsTree(file, { './dep': { label: 'alpha' } });
      const modB = loadTsTree(file, { './dep': { label: 'beta' } });

      assert.equal(getTranspileCacheStats().misses, 1);
      assert.equal(getTranspileCacheStats().hits, 1);

      assert.equal(modA.bump(), 1);
      assert.equal(modA.bump(), 2);
      assert.equal(modB.bump(), 1, 'second load starts with fresh module-level counter');
      assert.equal(modA.tag(), 'alpha');
      assert.equal(modB.tag(), 'beta', 'second load receives its own isolated mocks');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('loadTsRoute hits cache on a real website TS route while keeping injected mocks isolated', async () => {
    const rel = 'app/api/health/route.ts';
    const makeMocks = (label) => ({
      'next/server': { NextResponse: { json: (body, init) => ({ label, body, status: (init && init.status) || 200 }) } },
    });

    const routeA = loadTsRoute(rel, makeMocks('first'));
    const routeB = loadTsRoute(rel, makeMocks('second'));

    assert.equal(getTranspileCacheStats().misses, 1);
    assert.equal(getTranspileCacheStats().hits, 1);
    assert.notStrictEqual(routeA, routeB);
    assert.notStrictEqual(routeA.GET, routeB.GET);
    assert.equal((await routeA.GET()).label, 'first');
    assert.equal((await routeB.GET()).label, 'second');
  });

  it('loadRecordingClient hits cache on the hosted git client while isolating per-call logs and client exports', () => {
    const a = loadRecordingClient();
    const b = loadRecordingClient();
    assert.equal(getTranspileCacheStats().misses, 1);
    assert.equal(getTranspileCacheStats().hits, 1);
    assert.notStrictEqual(a.client, b.client);
    assert.notStrictEqual(a.log, b.log);
  });
});
