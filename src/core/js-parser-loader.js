'use strict';

/**
 * Canonical lazy loader for optional JS/TS AST parsers (`acorn` / `typescript`).
 * Static literal requires only; zero require-time side effects. Bypasses cache
 * when `Module._load` or `Module._resolveFilename` is hooked in tests.
 */

const Module = require('module');
const DEFAULT_LOAD = Module._load;
const DEFAULT_RESOLVE = Module._resolveFilename;

let _acorn;
let _ts;

function isModuleHooked() {
  return Module._load !== DEFAULT_LOAD || Module._resolveFilename !== DEFAULT_RESOLVE;
}

function loadAcorn() {
  if (isModuleHooked()) {
    try { return require('acorn'); } catch { return null; }
  }
  if (_acorn === undefined) {
    try { _acorn = require('acorn'); } catch { _acorn = null; }
  }
  return _acorn;
}

function loadTypeScript() {
  if (isModuleHooked()) {
    try { return require('typescript'); } catch { return null; }
  }
  if (_ts === undefined) {
    try { _ts = require('typescript'); } catch { _ts = null; }
  }
  return _ts;
}

function resetParserLoaderCache() {
  _acorn = undefined;
  _ts = undefined;
}

module.exports = { loadAcorn, loadTypeScript, loadTs: loadTypeScript, resetParserLoaderCache };
