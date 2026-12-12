'use strict';

/**
 * ESTree parse for the environment-send rule (`src/core/env-exfil.js`): acorn
 * through the shared loader, JSX through `acorn-jsx`, TypeScript types stripped by the
 * shared helper, then the TypeScript compiler for TSX and decorators. A text neither parser accepts
 * is `{ ok: false }` (`compiler_unavailable`: no typescript to load; `compiler_budget`: too big, too many decorators or too heavy an operator load to transform in time), never an empty pass (the callers say "not checked").
 */

const { loadAcorn, loadTypeScript } = require('./js-parser-loader');
const { stripTypeScriptWithSourceMap, remapAstLocations } = require('./ts-strip-sourcemap');
const { stripStringsAndComments } = require('./source-strip');

// `ts.transpileModule` lowers decorators in time quadratic in the decorators of one class (measured
// 2026-12-13: 3200 decorated members 1.7 s, 4300 about 3.3 s; a 1 MiB TSX without them 0.7 s) and runs
// synchronously in the web process, so the compiler path is bounded and refuses what it cannot bound.
const MAX_COMPILER_CHARS = 512 * 1024;
const MAX_DECORATORS = 400;
const MAX_OPERATOR_RUN = 1000; // measured 2026-12-13: real files peak at 358 in a run and 3199 in total (website/app, src)
const MAX_OPERATORS = 8000;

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

const isWordCode = (c) => (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 36;
const OPERATOR_CODES = new Set([43, 45, 42, 47, 37, 38, 124, 94, 44, 63]); // + - * / % & | ^ , ?
const BREAK_CODES = new Set([59, 123, 125]); // ; { }

/**
 * Operator load of masked source in ONE linear pass: `longest` is the most binary operators (`+ - * / % & | ^ , ?`, so
 * `&&` `||` `??` count two, and each `else`) between two `;` `{` `}`; `total` is all of them. The compiler lowers a
 * left-recursive chain in time that grows faster than its length and a long `else if` chain likewise.
 */
function operatorLoad(masked) {
  let longest = 0;
  let run = 0;
  let total = 0;
  for (let i = 0; i < masked.length; i += 1) {
    const c = masked.charCodeAt(i);
    let hit = OPERATOR_CODES.has(c);
    if (!hit && c === 101 && masked.startsWith('else', i) && !isWordCode(masked.charCodeAt(i + 4) || 32) && (i === 0 || !isWordCode(masked.charCodeAt(i - 1)))) hit = true;
    if (hit) { run += 1; total += 1; if (run > longest) longest = run; } else if (BREAK_CODES.has(c)) run = 0;
  }
  return { longest, total };
}

/** True when the operator load is bounded (checked before ANY transform: the type stripper is quadratic on a long `else if` chain too). */
function withinOperatorBudget(code) {
  const load = operatorLoad(stripStringsAndComments(code));
  return load.longest <= MAX_OPERATOR_RUN && load.total <= MAX_OPERATORS;
}

/**
 * True when the compiler's cost is bounded for `code`: size, decorator count and operator load. Needs no
 * TypeScript, so the decision is testable without it.
 */
function withinCompilerBudget(code) {
  if (code.length > MAX_COMPILER_CHARS) return false;
  if (code.includes('@') && (stripStringsAndComments(code).match(/@[A-Za-z_$]/g) || []).length > MAX_DECORATORS) return false;
  return withinOperatorBudget(code);
}

function parseEnvSource(code) {
  if (typeof code !== 'string') return { ok: false, reason: 'invalid_source' };
  const acorn = loadAcorn();
  if (!acorn) return { ok: false, reason: 'parser_unavailable' };
  const plain = acornParse(acorn, code);
  if (plain) return { ok: true, program: plain };
  if (!withinOperatorBudget(code)) return { ok: false, reason: 'compiler_budget' };
  const stripped = stripTypeScriptWithSourceMap(code);
  const viaStrip = stripped.ok ? acornParse(acorn, stripped.code) : null;
  if (viaStrip) return { ok: true, program: viaStrip };
  if (!loadTypeScript()) return { ok: false, reason: 'compiler_unavailable' };
  if (!withinCompilerBudget(code)) return { ok: false, reason: 'compiler_budget' };
  const viaCompiler = compilerParse(acorn, code);
  if (viaCompiler) return { ok: true, program: viaCompiler };
  return { ok: false, reason: stripped.ok ? 'parse_error' : stripped.reason };
}

module.exports = { parseEnvSource, withinCompilerBudget, withinOperatorBudget, operatorLoad };
