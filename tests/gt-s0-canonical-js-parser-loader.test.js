'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const Module = require('node:module');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const MIGRATED_FILES = Object.freeze([
  'src/core/ast-auth-exports.js', 'src/core/ast-cookie-security.js', 'src/core/ast-crypto-keys.js',
  'src/core/ast-prompt-parse.js', 'src/core/ast-secret-literals.js', 'src/core/ast-secrets.js',
  'src/core/ast-ssrf-parse.js', 'src/core/ast-tls-parse.js', 'src/core/cfg-taint-domain.js',
  'src/core/npm-import-extractor.js', 'src/core/parse-index.js', 'src/core/sca-reachability.js',
  'src/core/syntax-ts-parse.js', 'src/core/unbounded-request-body.js',
]);

describe('[GT-S.0] Canonical src/core/js-parser-loader.js (14 core modules)', () => {
  it('enforces anti-accretion: zero local loadAcorn/loadTypeScript/loadTs duplicates across all 14 files', () => {
    for (const rel of MIGRATED_FILES) {
      const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
      assert.doesNotMatch(src, /\bfunction\s+load(?:Acorn|TypeScript|Ts)\s*\(/, `${rel} must not declare local parser loader`);
      assert.doesNotMatch(src, /\brequire\(\s*['"](?:acorn|typescript)['"]\s*\)/, `${rel} must delegate parser requires`);
      assert.match(src, /require\(\s*['"]\.\/js-parser-loader['"]\s*\)/, `${rel} must import ./js-parser-loader`);
    }
    const loaderSrc = fs.readFileSync(path.join(ROOT, 'src/core/js-parser-loader.js'), 'utf8');
    assert.match(loaderSrc, /require\('acorn'\)/, 'loader must use static literal require(acorn)');
    assert.match(loaderSrc, /require\(\/\* webpackIgnore: true \*\/ 'typescript'\)/, 'loader must use static literal require(typescript) with webpackIgnore');
    assert.doesNotMatch(loaderSrc, /require(?:\.resolve)?\(\s*['"]typescript['"]\s*\)/, 'loader must not have bare un-ignored require(typescript)');
  });

  it('resolves loadAcorn() and exposes loadTs === loadTypeScript and resetParserLoaderCache()', () => {
    const loader = require('../src/core/js-parser-loader');
    assert.equal(loader.loadTs, loader.loadTypeScript);
    assert.equal(typeof loader.resetParserLoaderCache, 'function');
    loader.resetParserLoaderCache();
    const acorn = loader.loadAcorn();
    assert.ok(acorn && typeof acorn.parse === 'function', 'loadAcorn() must resolve acorn.parse');
    const ts = loader.loadTypeScript();
    assert.ok(ts === null || typeof ts.createSourceFile === 'function', 'loadTypeScript() returns ts compiler or null');
    assert.equal(require('../src/core/cfg-taint-domain').loadTypeScript, loader.loadTypeScript);
  });

  it('returns null and honest parser_unavailable (NOT CHECKED) when Module._load hides parsers', () => {
    const loader = require('../src/core/js-parser-loader');
    const { ParseIndex } = require('../src/core/parse-index');
    const { parseJsAst } = require('../src/core/cfg-taint-domain');
    const { analyzeUnboundedRequestBody } = require('../src/core/unbounded-request-body');
    const realLoad = Module._load;
    Module._load = function patchedLoad(request, ...rest) {
      if (request === 'acorn' || request === 'typescript') {
        const err = new Error(`Cannot find module '${request}'`);
        err.code = 'MODULE_NOT_FOUND';
        throw err;
      }
      return realLoad.call(this, request, ...rest);
    };
    try {
      assert.equal(loader.loadAcorn(), null);
      assert.equal(loader.loadTypeScript(), null);
      assert.equal(loader.loadTs(), null);
      assert.equal(new ParseIndex().parse('a.js', 'const x = 1;').reason, 'parser_unavailable');
      assert.equal(parseJsAst('const x = 1;', 'a.js').status, 'parser_unavailable');
      assert.equal(parseJsAst('const x: number = 1;', 'a.ts').status, 'parser_unavailable');
      assert.equal(analyzeUnboundedRequestBody('const x = 1;').unparsed, true);
    } finally {
      Module._load = realLoad;
    }
    assert.ok(loader.loadAcorn() && typeof loader.loadAcorn().parse === 'function', 'recovers cleanly after restore');
  });

  it('handles Module._load patched BEFORE first require, stateful toggle flips, and re-engages memoization after restore', () => {
    const loaderPath = require.resolve('../src/core/js-parser-loader');
    const acornPath = require.resolve('acorn');
    const origLoaderEntry = require.cache[loaderPath];
    const origAcornEntry = require.cache[acornPath];
    const realLoad = Module._load;
    let hide = true;
    const fakeTs = { createSourceFile: () => ({}) };
    const toggleHook = function toggleLoad(request, ...rest) {
      if (hide && request === 'acorn') {
        const err = new Error("Cannot find module 'acorn'");
        err.code = 'MODULE_NOT_FOUND';
        throw err;
      }
      if (request === 'typescript') return fakeTs;
      return realLoad.call(this, request, ...rest);
    };
    delete require.cache[loaderPath];
    Module._load = toggleHook;
    try {
      const fresh = require(loaderPath);
      assert.equal(fresh.loadAcorn(), null, 'step 1: hidden while pre-installed hook active');
      assert.equal(fresh.loadTypeScript(), fakeTs, 'Module._load mock for uninstalled peer works without _resolveFilename hook');
      hide = false;
      const r2 = fresh.loadAcorn();
      assert.ok(r2 && typeof r2.parse === 'function', 'step 2: same hook ref flipping hide=false must not return stale null');
      hide = true;
      assert.equal(fresh.loadAcorn(), null, 'step 3: same hook ref flipping hide=true again must not return stale acorn');
      Module._load = realLoad;
      const r4 = fresh.loadAcorn();
      assert.ok(r4 && typeof r4.parse === 'function', 'step 4: restored realLoad loads real acorn');
      delete require.cache[acornPath];
      assert.equal(fresh.loadAcorn(), r4, 'step 5: memoization re-engages cleanly after restoring original Module._load');
    } finally {
      Module._load = realLoad;
      if (origAcornEntry) require.cache[acornPath] = origAcornEntry;
      if (origLoaderEntry) require.cache[loaderPath] = origLoaderEntry;
      else delete require.cache[loaderPath];
    }
  });

  it('honors Module._resolveFilename patched AFTER parsers were loaded once (Node 22 relativeResolveCache bypass)', () => {
    const loader = require('../src/core/js-parser-loader');
    const { ParseIndex } = require('../src/core/parse-index');
    const { parseJsAst } = require('../src/core/cfg-taint-domain');
    // Warm both loader cache and Node 22 relativeResolveCache first.
    const warmAcorn = loader.loadAcorn();
    assert.ok(warmAcorn && typeof warmAcorn.parse === 'function');
    loader.loadTypeScript();
    const realResolve = Module._resolveFilename;
    Module._resolveFilename = function patchedResolve(request, ...rest) {
      if (request === 'acorn' || request === 'typescript') {
        const err = new Error(`Cannot find module '${request}'`);
        err.code = 'MODULE_NOT_FOUND';
        throw err;
      }
      return realResolve.call(this, request, ...rest);
    };
    try {
      assert.equal(loader.loadAcorn(), null, 'loadAcorn() must honor patched _resolveFilename after warm load');
      assert.equal(loader.loadTypeScript(), null, 'loadTypeScript() must honor patched _resolveFilename after warm load');
      assert.equal(new ParseIndex().parse('a.js', 'const x = 1;').reason, 'parser_unavailable');
      assert.equal(parseJsAst('const x = 1;', 'a.js').status, 'parser_unavailable');
      assert.equal(parseJsAst('const x: number = 1;', 'a.ts').status, 'parser_unavailable');
    } finally {
      Module._resolveFilename = realResolve;
    }
    assert.ok(loader.loadAcorn() && typeof loader.loadAcorn().parse === 'function', 'recovers cleanly after _resolveFilename restore');
  });
});
