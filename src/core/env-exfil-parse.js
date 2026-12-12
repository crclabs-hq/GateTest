'use strict';

/**
 * ESTree parse for the environment-send rule (`src/core/env-exfil.js`): acorn through the shared loader,
 * JSX through `acorn-jsx`, TypeScript types stripped by the shared helper, then the TypeScript compiler
 * for TSX and decorators. A text neither parser accepts is `{ ok: false }`, never an empty pass (the
 * callers say "not checked"). Reasons: `compiler_unavailable` (no typescript to load), `compiler_budget`
 * (too big for the compiler), `parse_timeout` (the time bound below), `parse_error`, `parser_unavailable`.
 *
 * Cost is bounded by the clock, not by counting source shapes (counting failed three audits): acorn and
 * the TypeScript compiler run inside `vm.Script#runInContext({ timeout })`, which terminates synchronous
 * JS, host calls included. The vm is a time limit only, not an isolation boundary: the function runs with full
 * host access, and the safety is that it is only our own function there, never the scanned source. Measured on Node 22
 * (2026-12-13): a terminated compile leaves no state behind (the next parse equals a fresh process's),
 * but the native type stripper is wasm that leaks about 9 MB of linear memory per terminated call and is
 * poisoned for good by repeated stack overflows. It is therefore never terminated: it only sees input up
 * to MAX_STRIP_CHARS (its worst measured shape, a long `else if` chain, is quadratic: 0.2 s at 128 KB), and
 * after any stripper failure a canary call proves it still works, else it is retired for the process.
 */

const vm = require('vm');
const { loadAcorn, loadTypeScript } = require('./js-parser-loader');
const { stripTypeScriptWithSourceMap, remapAstLocations } = require('./ts-strip-sourcemap');

const MAX_COMPILER_CHARS = 512 * 1024;
const MAX_STRIP_CHARS = 128 * 1024;
/** Wall-clock for one text (one `newEnvSend` parses at most two: about 3 s worst case, a few ms to tens of ms for real files). */
const PARSE_BUDGET_MS = 1200;
/** Reasons that mean "too costly to read", as opposed to "cannot be read". */
const BUDGET_REASONS = new Set(['compiler_budget', 'parse_timeout']);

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

const jobContext = vm.createContext({ job: null });
const jobScript = new vm.Script('job()');

/** Run `fn` for at most `ms` of wall-clock: `{ value }`, or `{ timedOut: true }`. Errors `fn` throws pass through. */
function bounded(fn, ms) {
  if (ms <= 0) return { timedOut: true };
  jobContext.job = fn;
  try { return { value: jobScript.runInContext(jobContext, { timeout: Math.max(1, Math.floor(ms)) }) }; } catch (err) {
    if (err && err.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT') return { timedOut: true };
    throw err;
  } finally { jobContext.job = null; }
}

/** TSX and decorators: the TypeScript compiler drops types and lowers decorators, keeping JSX; locations map back by source map. */
function compileAndParse(ts, acorn, code) {
  let out;
  try {
    out = ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.Preserve, sourceMap: true, inlineSources: false }, fileName: 'x.tsx' });
  } catch (err) { if (err instanceof RangeError) throw err; return null; }
  const program = acornParse(acorn, out.outputText.replace(/\/\/# sourceMappingURL=.*$/m, ''));
  if (!program) return null;
  try {
    const SourceMap = require('module').SourceMap;
    if (typeof SourceMap === 'function' && out.sourceMapText) remapAstLocations(program, new SourceMap(JSON.parse(out.sourceMapText)), code);
  } catch { /* error-ok: an unmappable location keeps the generated line; the parse itself succeeded */ }
  return program;
}

let stripperRetired = false;
/** After a stripper failure: does a trivial strip still work? When not, the wasm instance is damaged for the whole process. */
function stripperStillWorks() {
  const r = stripTypeScriptWithSourceMap('const a: number = 1;');
  return r.ok && /const a\s+= 1;/.test(r.code);
}

const MAX_NEST = 300;
const MAX_RUN = 3000; // measured 2026-12-13: the stripper overflows at about 5000 `==`/`+`/`in`/`&&` terms (10000 characters)
const MAX_ANGLE_RUN = 300; // ... but at about 1000 `<` (generic-argument backtracking), and real runs reach 1600 characters
const WORD_OPERATORS = new Set(['else', 'in', 'instanceof', 'as', 'satisfies']);
const isWord = (c) => (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 36;
const OPEN = new Set([40, 91, 123]); // ( [ {
const CLOSE = new Set([41, 93, 125]); // ) ] }
const OPERATOR_CHARS = new Set([43, 45, 42, 47, 37, 38, 124, 94, 60, 62, 61, 33, 63]); // + - * / % & | ^ < > = ! ?

/**
 * Is `code` shallow enough for the native stripper? A left-recursive chain (`a == b == ...`), an `else if` chain or
 * deep nesting overflows the stripper's wasm stack, and a couple of overflows damage it for the whole process. This
 * walks the raw text once: nesting depth, and the operator characters and operator words (`else`, `in`, `instanceof`, `as`) at one bracket level between
 * `;` (an array or call separator `,` also starts a new run). It only guards an accelerator: it is deliberately
 * not what makes parsing safe (the clock and `stripperStillWorks` do), so a miss costs a retired stripper, not a pass.
 */
function shallowEnoughToStrip(code) {
  const run = new Int32Array(MAX_NEST + 2);
  const angle = new Int32Array(MAX_NEST + 2);
  let depth = 0;
  for (let i = 0; i < code.length; i += 1) {
    const c = code.charCodeAt(i);
    if (OPERATOR_CHARS.has(c)) {
      run[depth] += 1;
      if (c === 60) angle[depth] += 1;
      if (run[depth] > MAX_RUN || angle[depth] > MAX_ANGLE_RUN) return false;
    } else if (OPEN.has(c)) {
      depth += 1;
      if (depth > MAX_NEST) return false;
      run[depth] = 0;
      angle[depth] = 0;
    } else if (CLOSE.has(c)) depth = Math.max(0, depth - 1);
    else if (c === 59 || (c === 44 && depth > 0)) { run[depth] = 0; angle[depth] = 0; }
    else if (c >= 97 && c <= 122 && !isWord(code.charCodeAt(i - 1))) {
      let end = i + 1;
      while (end < code.length && isWord(code.charCodeAt(end))) end += 1;
      if (WORD_OPERATORS.has(code.slice(i, end))) { run[depth] += 1; if (run[depth] > MAX_RUN) return false; }
      i = end - 1;
    }
  }
  return true;
}

/** True when the compiler's size bound holds for `code` (the clock bounds the rest). Needs no TypeScript. */
function withinCompilerBudget(code) {
  return code.length <= MAX_COMPILER_CHARS;
}

function stripAndParse(acorn, code, deadline) {
  const stripped = stripTypeScriptWithSourceMap(code);
  if (!stripped.ok && stripped.reason !== 'parser_unavailable' && !stripperStillWorks()) stripperRetired = true;
  if (!stripped.ok) return { stripped, program: null };
  const r = bounded(() => acornParse(acorn, stripped.code), deadline - Date.now());
  return { stripped, program: r.value || null, timedOut: Boolean(r.timedOut) };
}

function parseEnvSource(code, opts = {}) {
  if (typeof code !== 'string') return { ok: false, reason: 'invalid_source' };
  const acorn = loadAcorn();
  if (!acorn) return { ok: false, reason: 'parser_unavailable' };
  const deadline = Date.now() + (opts.budgetMs || PARSE_BUDGET_MS);
  const timeout = { ok: false, reason: 'parse_timeout' };
  const plain = bounded(() => acornParse(acorn, code), deadline - Date.now());
  if (plain.timedOut) return timeout;
  if (plain.value) return { ok: true, program: plain.value };
  let stripped = { ok: false, reason: 'parse_error' };
  if (code.length <= MAX_STRIP_CHARS && !stripperRetired && shallowEnoughToStrip(code)) {
    const via = stripAndParse(acorn, code, deadline);
    if (via.timedOut) return timeout;
    if (via.program) return { ok: true, program: via.program };
    stripped = via.stripped;
  }
  const ts = loadTypeScript();
  if (!ts) return { ok: false, reason: 'compiler_unavailable' };
  if (!withinCompilerBudget(code)) return { ok: false, reason: 'compiler_budget' };
  const compiled = bounded(() => compileAndParse(ts, acorn, code), deadline - Date.now());
  if (compiled.timedOut) return timeout;
  if (compiled.value) return { ok: true, program: compiled.value };
  return { ok: false, reason: stripped.ok ? 'parse_error' : (stripped.reason || 'parse_error') };
}

module.exports = { parseEnvSource, withinCompilerBudget, runBounded: bounded, BUDGET_REASONS, PARSE_BUDGET_MS };
