'use strict';

/**
 * ESTree parse for the environment-send rule (`src/core/env-exfil.js`): acorn
 * through the shared loader, JSX through `acorn-jsx`, TypeScript types stripped by the
 * shared helper, then the TypeScript compiler for TSX and decorators. A text neither parser accepts
 * is `{ ok: false }`, never an empty pass (the callers say "not checked").
 */

const { loadAcorn, loadTypeScript } = require('./js-parser-loader');
const { stripTypeScriptWithSourceMap, remapAstLocations } = require('./ts-strip-sourcemap');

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

function parseEnvSource(code) {
  if (typeof code !== 'string') return { ok: false, reason: 'invalid_source' };
  const acorn = loadAcorn();
  if (!acorn) return { ok: false, reason: 'parser_unavailable' };
  const plain = acornParse(acorn, code);
  if (plain) return { ok: true, program: plain };
  const stripped = stripTypeScriptWithSourceMap(code);
  const viaStrip = stripped.ok ? acornParse(acorn, stripped.code) : null;
  if (viaStrip) return { ok: true, program: viaStrip };
  const viaCompiler = compilerParse(acorn, code);
  if (viaCompiler) return { ok: true, program: viaCompiler };
  return { ok: false, reason: stripped.ok ? 'parse_error' : stripped.reason };
}

module.exports = { parseEnvSource };
