'use strict';

/**
 * Load a website TypeScript module AND every relative TypeScript module it
 * imports, transpiled for real (nothing mocked unless `mocks` names it), in
 * plain `node --test`. `tests/helpers/load-ts-route.js` refuses a TypeScript
 * import on purpose; this is the helper for a test that must run the real
 * chain (scan-executor -> scan-engine-dispatch -> cli-engine-runner -> engine).
 *
 * `mocks` is keyed by the import id exactly as written in the source
 * (`./db`, `./gluecron-client`). Aliases `@/` resolve under website/ and
 * `@lib/` under the repo's lib/.
 */

const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const { WEB, ROOT } = require('./load-ts-route');

const ts = require(path.join(WEB, 'node_modules', 'typescript', 'lib', 'typescript.js'));
const EXTS = ['.ts', '.tsx', '.js', '.json', '/index.ts', '/index.js'];

function resolveFile(fromFile, id) {
  let base;
  if (id.startsWith('@/')) base = path.join(WEB, id.slice(2));
  else if (id.startsWith('@lib/')) base = path.join(ROOT, 'lib', id.slice(5));
  else if (id.startsWith('.')) base = path.resolve(path.dirname(fromFile), id);
  else return null;
  if (fs.existsSync(base) && fs.statSync(base).isFile()) return base;
  for (const e of EXTS) if (fs.existsSync(base + e)) return base + e;
  return null;
}

function loadTsTree(file, mocks = {}) {
  const cache = new Map();
  const load = (abs) => {
    if (cache.has(abs)) return cache.get(abs).exports;
    const m = new Module(abs, module);
    m.filename = abs;
    m.paths = Module._nodeModulePaths(path.dirname(abs));
    cache.set(abs, m);
    const realRequire = m.require.bind(m);
    m.require = (id) => {
      if (Object.prototype.hasOwnProperty.call(mocks, id)) return mocks[id];
      if (/\.css$/.test(id)) return {};
      const resolved = resolveFile(abs, id);
      if (!resolved) return realRequire(id);
      return /\.tsx?$/.test(resolved) ? load(resolved) : realRequire(resolved);
    };
    if (/\.tsx?$/.test(abs)) {
      const { outputText } = ts.transpileModule(fs.readFileSync(abs, 'utf8'), {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true, resolveJsonModule: true, jsx: ts.JsxEmit.ReactJSX },
        fileName: abs,
      });
      m._compile(outputText, abs);
    } else {
      m.load(abs);
    }
    return m.exports;
  };
  return load(path.isAbsolute(file) ? file : path.join(WEB, file));
}

module.exports = { loadTsTree };
