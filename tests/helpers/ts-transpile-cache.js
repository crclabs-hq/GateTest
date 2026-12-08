'use strict';

/**
 * In-process memoizer for TypeScript `ts.transpileModule` output strings.
 *
 * Caches ONLY the transpiled JavaScript source string, keyed by:
 *   (fileName, canonical compilerOptions/options, source length + SHA-256).
 *
 * Callers STILL instantiate a fresh `new Module(file, module)` and invoke
 * `mod._compile(code, file)` on every load so every test receives 100%
 * isolated module state, fresh closures, and fresh `require`/`Module._load`
 * doubles.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');

const MAX_CACHE_ENTRIES = 512;

const cache = new Map();
let hits = 0;
let misses = 0;
let bypasses = 0;

function canonicalize(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(canonicalize);
  const out = {};
  for (const key of Object.keys(value).sort()) {
    if (value[key] !== undefined) out[key] = canonicalize(value[key]);
  }
  return out;
}

function buildCacheKey(source, options) {
  const opts = options || {};
  const fileName = typeof opts.fileName === 'string' ? opts.fileName : '';
  const keyOpts = canonicalize({
    compilerOptions: opts.compilerOptions || {},
    moduleName: opts.moduleName,
    renamedDependencies: opts.renamedDependencies,
    reportDiagnostics: opts.reportDiagnostics,
    jsDocParsingMode: opts.jsDocParsingMode,
  });
  const sha = crypto.createHash('sha256').update(source).digest('hex');
  return `${fileName}\0${JSON.stringify(keyOpts)}\0${source.length}:${sha}`;
}

function setBounded(key, value) {
  if (cache.size >= MAX_CACHE_ENTRIES && !cache.has(key)) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, value);
}

/**
 * Transpile TypeScript `source` with `ts.transpileModule`, memoizing the
 * resulting CommonJS/ESM JavaScript string across identical calls.
 *
 * @param {object} ts  loaded TypeScript compiler module
 * @param {string} source  TypeScript source text
 * @param {object} [options]  options forwarded to `ts.transpileModule`
 * @returns {string} transpiled JavaScript `outputText`
 */
function transpileCached(ts, source, options = {}) {
  if (options && options.transformers) {
    bypasses += 1;
    return ts.transpileModule(source, options).outputText;
  }
  const key = buildCacheKey(source, options);
  const cached = cache.get(key);
  if (cached !== undefined) {
    hits += 1;
    return cached;
  }
  misses += 1;
  const { outputText } = ts.transpileModule(source, options);
  setBounded(key, outputText);
  return outputText;
}

/**
 * Read `filePath` and return its memoized transpiled JavaScript text.
 * Content hashing ensures any on-disk edit invalidates the cache immediately.
 *
 * @param {object} ts
 * @param {string} filePath
 * @param {object} compilerOptions
 * @returns {string}
 */
function transpileFileCached(ts, filePath, compilerOptions) {
  const source = fs.readFileSync(filePath, 'utf8');
  return transpileCached(ts, source, { compilerOptions, fileName: filePath });
}

function getTranspileCacheStats() {
  return { hits, misses, bypasses, size: cache.size, maxEntries: MAX_CACHE_ENTRIES };
}

function clearTranspileCache() {
  cache.clear();
  hits = 0;
  misses = 0;
  bypasses = 0;
}

module.exports = {
  transpileCached,
  transpileFileCached,
  getTranspileCacheStats,
  clearTranspileCache,
  MAX_CACHE_ENTRIES,
};
