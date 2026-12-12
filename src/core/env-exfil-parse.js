'use strict';

/**
 * ESTree parse for the environment-send rule (`src/core/env-exfil.js`): acorn
 * through the shared loader, JSX through `acorn-jsx`, TypeScript types stripped by the
 * shared helper, then the TypeScript compiler for TSX and decorators. A text neither parser accepts
 * is `{ ok: false }` (`compiler_unavailable`: no typescript to load; `compiler_budget`: too big or too many decorators to lower in time), never an empty pass (the callers say "not checked").
 */

const { loadAcorn, loadTypeScript } = require('./js-parser-loader');
const { stripTypeScriptWithSourceMap, remapAstLocations } = require('./ts-strip-sourcemap');
const { stripStringsAndComments } = require('./source-strip');

// `ts.transpileModule` lowers decorators in time quadratic in the decorators of one class (measured
// 2026-12-13: 3200 decorated members 1.7 s, 4300 about 3.3 s; a 1 MiB TSX without them 0.7 s) and runs
// synchronously in the web process, so the compiler path is bounded and refuses what it cannot bound.
const MAX_COMPILER_CHARS = 512 * 1024;
const MAX_DECORATORS = 400;

const OPTS = {
  ecmaVersion: 'latest', locations: true, allowHashBang: true, allowReturnOutsideFunction: true,
  allowAwaitOutsideFunction: true, allowImportExportEverywhere: true,
};

let jsxParser;
/** acorn extended with JSX (`acorn-jsx`, which the eslint dependency already installs); null when absent. */
function jsxParserOf(acorn) {
  if (jsxParser === undefined) {
    try { jsxParser = acorn.Parser.extend(require('acorn-jsx')()); } catch { jsxParser = null; }
  }
  return jsxParser;
}

function acornParse(acorn, code) {
  for (const parser of [acorn, jsxParserOf(acorn)]) {
    if (!parser) continue;
    for (const sourceType of ['module', 'script']) {
      try { return parser.parse(code, { ...OPTS, sourceType }); } catch (err) { if (!(err instanceof SyntaxError)) throw err; }
    }
  }
  return null;
}

/** TSX and decorators: the TypeScript compiler drops types and lowers decorators, keeping JSX; locations map back by source map. */
function compilerParse(acorn, code) {
  const ts = loadTypeScript();
  if (!ts) return null;
  let out;
  try {
    out = ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.Preserve, sourceMap: true, inlineSources: false }, fileName: 'x.tsx' });
  } catch { return null; }
  const program = acornParse(acorn, out.outputText.replace(/\/\/# sourceMappingURL=.*$/m, ''));
  if (!program) return null;
  try {
    const SourceMap = require('module').SourceMap;
    if (typeof SourceMap === 'function' && out.sourceMapText) remapAstLocations(program, new SourceMap(JSON.parse(out.sourceMapText)), code);
  } catch { /* error-ok: an unmappable location keeps the generated line; the parse itself succeeded */ }
  return program;
}

/** True when the compiler's cost is bounded for `code` (size and decorator count). */
function withinCompilerBudget(code) {
  if (code.length > MAX_COMPILER_CHARS) return false;
  if (!code.includes('@')) return true;
  return (stripStringsAndComments(code).match(/@[A-Za-z_$]/g) || []).length <= MAX_DECORATORS;
}

function parseEnvSource(code) {
  if (typeof code !== 'string') return { ok: false, reason: 'invalid_source' };
  const acorn = loadAcorn();
  if (!acorn) return { ok: false, reason: 'parser_unavailable' };
  const plain = acornParse(acorn, code);
  if (plain) return { ok: true, program: plain };
  const stripped = stripTypeScriptWithSourceMap(code);
  const viaStrip = stripped.ok ? acornParse(acorn, stripped.code) : null;
  if (viaStrip) return { ok: true, program: viaStrip };
  if (!loadTypeScript()) return { ok: false, reason: 'compiler_unavailable' };
  if (!withinCompilerBudget(code)) return { ok: false, reason: 'compiler_budget' };
  const viaCompiler = compilerParse(acorn, code);
  if (viaCompiler) return { ok: true, program: viaCompiler };
  return { ok: false, reason: stripped.ok ? 'parse_error' : stripped.reason };
}

module.exports = { parseEnvSource };
