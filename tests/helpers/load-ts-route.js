'use strict';

/**
 * Load a website TypeScript module (a route handler or a lib file) in plain
 * `node --test`, with its imports either answered by a mock or resolved to
 * the real file.
 *
 * The same transpile-and-load technique tests/web-scan-budget.test.js and
 * tests/admin-overview-honest.test.js use inline, as one reusable helper:
 *   - `mocks[id]` answers an import id exactly as written in the source
 *     (`next/server`, `@/app/lib/db`, …);
 *   - any other `@/…` id resolves under website/, and `@lib/…` under the
 *     repo's lib/, through Node's own resolver (`.js` and `.json` load as
 *     themselves, so a real lib file runs for real);
 *   - an id that resolves to a `.ts` / `.tsx` file is refused with its name,
 *     so a new import fails loudly here instead of loading something else.
 *
 * The module is compiled fresh on every call: nothing a route reads at
 * module load survives from one call to the next.
 */

const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const { transpileFileCached } = require('./ts-transpile-cache');

const ROOT = path.join(__dirname, '..', '..');
const WEB = path.join(ROOT, 'website');
const TS_COMPILER_PATH = path.join(WEB, 'node_modules', 'typescript', 'lib', 'typescript.js');

function compiler() {
  if (!fs.existsSync(TS_COMPILER_PATH)) {
    throw new Error(`typescript compiler not found at ${TS_COMPILER_PATH}: recreate the website/node_modules junction first`);
  }
  return require(TS_COMPILER_PATH);
}

/** The absolute path an alias id names, or null for a bare/package id. */
function aliasPath(id) {
  if (id.startsWith('@/')) return path.join(WEB, id.slice(2));
  if (id.startsWith('@lib/')) return path.join(ROOT, 'lib', id.slice('@lib/'.length));
  return null;
}

/**
 * @param {string} rel   path under website/, e.g. 'app/api/platform-status/route.ts'
 * @param {Record<string, unknown>} [mocks]
 * @returns {Record<string, any>} the module's exports
 */
function loadTsRoute(rel, mocks = {}) {
  const file = path.join(WEB, rel);
  const ts = compiler();
  const outputText = transpileFileCached(ts, file, {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true, resolveJsonModule: true,
  });
  const m = new Module(file, module);
  m.filename = file;
  m.paths = Module._nodeModulePaths(path.dirname(file));
  const realRequire = m.require.bind(m);
  m.require = (id) => {
    if (Object.prototype.hasOwnProperty.call(mocks, id)) return mocks[id];
    const aliased = aliasPath(id);
    if (!aliased) return realRequire(id);
    if (['.ts', '.tsx'].some((ext) => fs.existsSync(aliased + ext)) || /\.tsx?$/.test(aliased)) {
      throw new Error(`${rel} imports ${id}, a TypeScript module: add it to the mocks`);
    }
    return realRequire(require.resolve(aliased));
  };
  m._compile(outputText, file);
  return m.exports;
}

module.exports = { loadTsRoute, WEB, ROOT };
