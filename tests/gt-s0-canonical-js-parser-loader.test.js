'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const Module = require('node:module');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const MIGRATED_FILES = Object.freeze([
  'src/core/ast-auth-exports.js', 'src/core/ast-cookie-security.js', 'src/core/ast-crypto-keys.js',
  'src/core/ast-prompt-parse.js', 'src/core/ast-secret-literals.js', 'src/core/ast-ssrf-parse.js',
  'src/core/ast-tls-parse.js', 'src/core/cfg-taint-domain.js', 'src/core/npm-import-extractor.js',
  'src/core/parse-index.js', 'src/core/sca-reachability.js', 'src/core/syntax-ts-parse.js',
  'src/core/unbounded-request-body.js',
]);

describe('[GT-S.0] Canonical src/core/js-parser-loader.js (13 core modules)', () => {
  it('enforces anti-accretion: zero local loadAcorn/loadTypeScript/loadTs duplicates across all 13 files', () => {
    for (const rel of MIGRATED_FILES) {
      const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
      assert.doesNotMatch(src, /\bfunction\s+load(?:Acorn|TypeScript|Ts)\s*\(/, `${rel} must not declare local parser loader`);
      assert.doesNotMatch(src, /\brequire\(\s*['"](?:acorn|typescript)['"]\s*\)/, `${rel} must delegate parser requires`);
      assert.match(src, /require\(\s*['"]\.\/js-parser-loader['"]\s*\)/, `${rel} must import ./js-parser-loader`);
    }
    const loaderSrc = fs.readFileSync(path.join(ROOT, 'src/core/js-parser-loader.js'), 'utf8');
    assert.match(loaderSrc, /require\('acorn'\)/, 'loader must use static literal require(acorn)');
    assert.match(loaderSrc, /require\('typescript'\)/, 'loader must use static literal require(typescript)');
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
});
