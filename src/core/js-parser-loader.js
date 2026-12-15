'use strict';

/**
 * Canonical lazy loader for optional JS/TS AST parsers (`acorn` / `typescript`).
 * Static literal requires only; zero require-time side effects. Memoizes when
 * `Module._load`/`Module._resolveFilename` are unhooked; bypasses cache (using
 * `require.resolve` when `_resolveFilename` is hooked on Node 22+) otherwise.
 */

const Module = require('module');
const fnSrc = (fn) => (typeof fn === 'function' ? Function.prototype.toString.call(fn) : '');
const isBuiltinLoad = (fn) => { const s = fnSrc(fn); return s.includes('Module._cache') && s.includes('relativeResolveCache'); };
const isBuiltinResolve = (fn) => { const s = fnSrc(fn); return s.includes('Module._resolveLookupPaths') && s.includes('Module._findPath'); };

let _acorn;
let _ts;
let lastLoad;
let lastLoadBuiltin = false;
let lastResolve;
let lastResolveBuiltin = false;

function syncHookState() {
  if (Module._load !== lastLoad) {
    lastLoad = Module._load;
    lastLoadBuiltin = isBuiltinLoad(lastLoad);
    _acorn = undefined;
    _ts = undefined;
  }
  if (Module._resolveFilename !== lastResolve) {
    lastResolve = Module._resolveFilename;
    lastResolveBuiltin = isBuiltinResolve(lastResolve);
    _acorn = undefined;
    _ts = undefined;
  }
}

function loadAcorn() {
  syncHookState();
  if (!lastLoadBuiltin || !lastResolveBuiltin) {
    try { if (!lastResolveBuiltin) require.resolve('acorn'); return require('acorn'); } catch { return null; }
  }
  if (_acorn === undefined) { try { _acorn = require('acorn'); } catch { _acorn = null; } }
  return _acorn;
}

function loadTypeScript() {
  syncHookState();
  // webpackIgnore: true (honored by both Turbopack and Webpack in Next.js 16)
  // keeps optional peer `typescript` as a plain runtime Node require so route
  // compilations outside website/ never emit `Can't resolve 'typescript'` warnings.
  if (!lastLoadBuiltin || !lastResolveBuiltin) {
    try {
      if (!lastResolveBuiltin) require.resolve(/* webpackIgnore: true */ 'typescript');
      return require(/* webpackIgnore: true */ 'typescript');
    } catch { return null; }
  }
  if (_ts === undefined) { try { _ts = require(/* webpackIgnore: true */ 'typescript'); } catch { _ts = null; } }
  return _ts;
}

function resetParserLoaderCache() {
  _acorn = undefined;
  _ts = undefined;
}

module.exports = { loadAcorn, loadTypeScript, loadTs: loadTypeScript, resetParserLoaderCache };
