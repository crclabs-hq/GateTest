'use strict';

/**
 * In-process memoizer for TypeScript `ts.transpileModule` output strings.
 *
 * Caches ONLY the transpiled JavaScript source string, scoped per `ts` compiler
 * object (`WeakMap<object, Map<string, string>>`) and keyed by:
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

let compilerCaches = new WeakMap();
let hits = 0;
let misses = 0;
let bypasses = 0;
let totalSize = 0;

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

function cacheFor(ts) {
  let perCompiler = compilerCaches.get(ts);
  if (!perCompiler) {
    perCompiler = new Map();
    compilerCaches.set(ts, perCompiler);
  }
  return perCompiler;
}

function setBounded(perCompiler, key, value) {
  if (!perCompiler.has(key)) {
    if (perCompiler.size >= MAX_CACHE_ENTRIES) {
      const oldest = perCompiler.keys().next().value;
      if (oldest !== undefined) {
        perCompiler.delete(oldest);
        totalSize -= 1;
      }
    }
    totalSize += 1;
  }
  perCompiler.set(key, value);
}

/**
 * Transpile TypeScript `source` with `ts.transpileModule`, memoizing the
 * resulting CommonJS/ESM JavaScript string across identical calls for the same
 * `ts` compiler instance.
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
  const perCompiler = cacheFor(ts);
  const key = buildCacheKey(source, options);
  const cached = perCompiler.get(key);
  if (cached !== undefined) {
    hits += 1;
    return cached;
  }
  misses += 1;
  const { outputText } = ts.transpileModule(source, options);
  setBounded(perCompiler, key, outputText);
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

function getTranspileCacheStats(ts) {
  const size = ts ? ((compilerCaches.get(ts) && compilerCaches.get(ts).size) || 0) : totalSize;
  return { hits, misses, bypasses, size, maxEntries: MAX_CACHE_ENTRIES };
}

function clearTranspileCache() {
  compilerCaches = new WeakMap();
  hits = 0;
  misses = 0;
  bypasses = 0;
  totalSize = 0;
}

module.exports = {
  transpileCached,
  transpileFileCached,
  getTranspileCacheStats,
  clearTranspileCache,
  MAX_CACHE_ENTRIES,
};
