'use strict';

/**
 * Run a REAL Next route handler (the /playground stream, the preview API)
 * under node:test.
 *
 * Routes and the libraries they import are TypeScript with `@/...` aliases,
 * which node cannot `require()` as they are. This installs, for the test
 * process only, a CommonJS loader for `website/**.ts(x)` that transpiles
 * each file with the website's own TypeScript compiler and resolves `@/`
 * and extensionless/directory specifiers the way the bundler does. Then:
 *   - each `require("@/...")` the ROUTE makes is replaced by a test double
 *     when the test supplies one (the network edge: git-host reads, the
 *     viewer's session);
 *   - everything else is the REAL shipped file, so the code under test is
 *     the code that runs, not a copy.
 *
 * Shared by tests/playground-scan-wallclock.test.js (#651) and
 * tests/one-severity-map.test.js (onboarding PR 12), so the two do not keep
 * two harnesses that drift.
 */

const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');

const ROOT = path.resolve(__dirname, '..', '..');
const WEBSITE = path.join(ROOT, 'website');
const STREAM_ROUTE = 'website/app/api/playground/scan/stream/route.ts';
const TS_COMPILER_PATH = path.join(WEBSITE, 'node_modules/typescript/lib/typescript.js');

function compiler() {
  if (!fs.existsSync(TS_COMPILER_PATH)) {
    throw new Error(`typescript compiler not found at ${TS_COMPILER_PATH} — recreate the website/node_modules junction first`);
  }
  // eslint-disable-next-line global-require
  return require(TS_COMPILER_PATH);
}

function transpile(source, fileName) {
  const ts = compiler();
  return ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
      esModuleInterop: true,
      jsx: ts.JsxEmit.ReactJSX,
    },
    fileName,
  }).outputText;
}

/** A file for `base` the way the bundler resolves it, or null. */
function bundlerResolve(base) {
  for (const suffix of ['', '.ts', '.tsx', '.js', '.cjs', '/index.ts', '/index.tsx', '/index.js']) {
    const candidate = base + suffix;
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
  }
  return null;
}

let installed = false;
function installTsRequire() {
  if (installed) return;
  installed = true;
  const originalResolve = Module._resolveFilename;
  Module._resolveFilename = function resolveLikeTheBundler(request, parent, ...rest) {
    if (request.startsWith('@/')) {
      const hit = bundlerResolve(path.join(WEBSITE, request.slice(2)));
      if (hit) return hit;
    }
    // `@lib/*` → `../lib/*` (website/tsconfig.json paths): the repo-root
    // shared libraries, e.g. the rate limiter the free-suite routes use.
    if (request.startsWith('@lib/')) {
      const hit = bundlerResolve(path.join(ROOT, 'lib', request.slice('@lib/'.length)));
      if (hit) return hit;
    }
    try {
      return originalResolve.call(this, request, parent, ...rest);
    } catch (err) {
      const from = parent && parent.filename;
      if (from && from.startsWith(WEBSITE) && (request.startsWith('.') || path.isAbsolute(request))) {
        const hit = bundlerResolve(path.resolve(path.dirname(from), request));
        if (hit) return hit;
      }
      throw err;
    }
  };
  const loadTs = (mod, filename) => {
    mod._compile(transpile(fs.readFileSync(filename, 'utf8'), filename), filename);
  };
  // eslint-disable-next-line node/no-deprecated-api
  Module._extensions['.ts'] = loadTs;
  // eslint-disable-next-line node/no-deprecated-api
  Module._extensions['.tsx'] = loadTs;
  // A stylesheet import is a side effect for the bundler (Next injects it) and
  // means nothing to a test that renders to a string: loading it is a no-op.
  // eslint-disable-next-line node/no-deprecated-api
  Module._extensions['.css'] = () => {};
}

/**
 * @param {string} routeRel  repo-relative route file
 * @param {Record<string, unknown>} mocks  alias (e.g. "@/app/lib/gluecron-client") → module double
 * @returns {Record<string, Function>} the route's exports (POST, GET, …)
 */
function loadRoute(routeRel, mocks) {
  installTsRequire();
  const modPath = path.join(ROOT, routeRel);
  let code = transpile(fs.readFileSync(modPath, 'utf8'), modPath);

  const aliases = new Set();
  code.replace(/require\("(@\/[^"]+)"\)/g, (m, a) => { aliases.add(a); return m; });
  let n = 0;
  for (const [alias, double] of Object.entries(mocks)) {
    assert.ok(aliases.has(alias), `${routeRel} no longer requires ${alias} — the harness's double would be unused`);
    const key = `__ROUTE_HARNESS_${routeRel.replace(/\W+/g, '_')}_${n++}__`;
    global[key] = double;
    code = code.split(`require("${alias}")`).join(`global.${key}`);
  }

  const mod = new Module(modPath, module);
  mod.filename = modPath;
  mod.paths = Module._nodeModulePaths(path.dirname(modPath));
  mod._compile(code, modPath);
  return mod.exports;
}

/** The /playground stream route's POST. */
function loadStreamPost(mocks) {
  return loadRoute(STREAM_ROUTE, mocks).POST;
}

/** Every SSE event of a finished response, as `{ event, data }`. */
async function readSse(response) {
  const text = await response.text();
  return text.split('\n\n').map((chunk) => chunk.trim()).filter((c) => c.startsWith('event: ')).map((chunk) => {
    const lines = chunk.split('\n');
    const dataLine = lines.find((l) => l.startsWith('data: '));
    return { event: lines[0].slice('event: '.length), data: dataLine ? JSON.parse(dataLine.slice('data: '.length)) : null };
  });
}

module.exports = { loadRoute, loadStreamPost, readSse, installTsRequire, STREAM_ROUTE, ROOT };
