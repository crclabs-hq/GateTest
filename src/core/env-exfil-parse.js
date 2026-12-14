'use strict';

/**
 * ESTree parse for `src/core/env-exfil.js`: acorn (+ `acorn-jsx`) and the TypeScript compiler run
 * inside V8's preemptive wall-clock timeout (`vm.Script('job()')` over a compile-time literal — never
 * scanned source; AST-enforced by `tests/privacy-no-code-execution.test.js`). When `typescript` is
 * available, Node's WASM TS stripper is never called; when `typescript` is absent, the stripper is
 * guarded by zero-mask total caps + canary. Unparseable or over-budget files always return
 * `{ ok: false, reason }` (three-state honesty).
 */

const vm = require('vm');
const { loadAcorn, loadTypeScript } = require('./js-parser-loader');
const { stripTypeScriptWithSourceMap, remapAstLocations } = require('./ts-strip-sourcemap');

let SourceMap;
try { ({ SourceMap } = require('module')); } catch { SourceMap = null; }

const MAX_COMPILER_CHARS = 512 * 1024;
const MAX_COMPILER_AST_DEPTH = 600;
const MAX_COMPILER_AST_NODES = 60000;
const MAX_COMPILER_DECORATORS = 200;
const MAX_COMPILER_DIAGNOSTICS = 200;
const MAX_STRIP_CHARS = 128 * 1024;
const MAX_STRIP_OPENS = 250;
const MAX_STRIP_OPS = 300;
const MAX_STRIP_WORDS = 400;
const MAX_STRIP_LT = 6;
/** Wall-clock for one text (one `newEnvSend` parses at most two: a few ms to tens of ms for real files). */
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

function acornParse(acorn, jsx, code) {
  for (const parser of [acorn, jsx]) {
    if (!parser) continue;
    for (const sourceType of ['module', 'script']) {
      try { return parser.parse(code, { ...OPTS, sourceType }); } catch (err) { if (!(err instanceof SyntaxError)) throw err; }
    }
  }
  return null;
}

const jobContext = vm.createContext({ job: null });
const jobScript = new vm.Script('job()'); // gluecron:allow-static-scan — V8 wall-clock timeout wrapper over compile-time literal 'job()' running only our own TS/Acorn parser, never scanned source; AST-enforced by tests/privacy-no-code-execution.test.js; retired-ok: the host pragma keeps its old namespace

/** Run `fn` for at most `ms` of wall-clock: `{ value }`, or `{ timedOut: true }`. Errors `fn` throws pass through. */
function bounded(fn, ms) {
  if (!Number.isFinite(ms) || ms <= 0) return { timedOut: true };
  jobContext.job = fn;
  try {
    return { value: jobScript.runInContext(jobContext, { timeout: Math.max(1, Math.floor(ms)) }) }; // gluecron:allow-static-scan — V8 wall-clock timeout wrapper over compile-time literal 'job()' running only our own TS/Acorn parser, never scanned source; AST-enforced by tests/privacy-no-code-execution.test.js; retired-ok: the host pragma keeps its old namespace
  } catch (err) {
    if (err && err.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT') return { timedOut: true };
    throw err;
  } finally { jobContext.job = null; }
}

/** True when the compiler's size bound holds for `code` (the wall-clock bounds the rest). Needs no TypeScript. */
function withinCompilerBudget(code) { return code.length <= MAX_COMPILER_CHARS; }

function inspectTsAstBudget(ts, code, fileName, scriptKind) {
  let sf;
  try {
    sf = ts.createSourceFile(fileName, code, ts.ScriptTarget.ES2022, false, scriptKind);
  } catch (err) {
    if (err instanceof RangeError) return { ok: false, reason: 'compiler_budget' };
    return { ok: false, reason: 'parse_error' };
  }
  if (Array.isArray(sf.parseDiagnostics) && sf.parseDiagnostics.length > MAX_COMPILER_DIAGNOSTICS) {
    return { ok: false, reason: 'compiler_budget', retryTs: true };
  }
  const stack = [[sf, 0]];
  let nodes = 0;
  let decorators = 0;
  while (stack.length > 0) {
    const [node, depth] = stack.pop();
    nodes += 1;
    if (depth > MAX_COMPILER_AST_DEPTH || nodes > MAX_COMPILER_AST_NODES) return { ok: false, reason: 'compiler_budget' };
    if (typeof ts.isDecorator === 'function' && ts.isDecorator(node) && ++decorators > MAX_COMPILER_DECORATORS) return { ok: false, reason: 'compiler_budget' };
    node.forEachChild((child) => { stack.push([child, depth + 1]); });
  }
  if (Array.isArray(sf.parseDiagnostics) && sf.parseDiagnostics.length > 0) return { ok: false, reason: 'parse_error', retryTs: true };
  return { ok: true };
}

function compileWithKind(ts, acorn, jsx, code, fileName, scriptKind) {
  const budget = inspectTsAstBudget(ts, code, fileName, scriptKind);
  if (!budget.ok) return { program: null, reason: budget.reason, retryTs: Boolean(budget.retryTs) };
  let out;
  try {
    out = ts.transpileModule(code, {
      compilerOptions: { target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.Preserve, sourceMap: true, inlineSources: false },
      fileName,
      reportDiagnostics: true,
    });
  } catch (err) {
    if (err instanceof RangeError) return { program: null, reason: 'compiler_budget' };
    return { program: null, reason: 'parse_error' };
  }
  if (Array.isArray(out.diagnostics) && out.diagnostics.some((d) => d && d.category === ts.DiagnosticCategory.Error)) return { program: null, reason: 'parse_error', retryTs: true };
  const program = acornParse(acorn, jsx, out.outputText.replace(/\/\/# sourceMappingURL=.*$/m, ''));
  if (!program) return { program: null, reason: 'parse_error', retryTs: true };
  try {
    if (typeof SourceMap === 'function' && out.sourceMapText) remapAstLocations(program, new SourceMap(JSON.parse(out.sourceMapText)), code);
  } catch { /* error-ok: an unmappable location keeps the generated line; the parse itself succeeded */ }
  return { program };
}

/** TypeScript / TSX / decorators: tries TSX first, then TS (for `<T>(x) => ...` / `<T>x`), preserving budget reasons. */
function compileAndParse(ts, acorn, jsx, code) {
  const first = compileWithKind(ts, acorn, jsx, code, 'x.tsx', ts.ScriptKind.TSX);
  if (first.program || !first.retryTs) return first;
  const second = compileWithKind(ts, acorn, jsx, code, 'x.ts', ts.ScriptKind.TS);
  return second.program || BUDGET_REASONS.has(second.reason) ? second : first;
}

let stripperRetired = false;
/** After a stripper failure: does a trivial strip still work? When not, the wasm instance is damaged for the whole process. */
function stripperStillWorks() {
  const r = stripTypeScriptWithSourceMap('const a: number = 1;');
  return r.ok && /const a\s+= 1;/.test(r.code);
}

const STRIP_OPENS = new Set([40, 91, 123, 60, 96]); // ( [ { < `
const STRIP_OPS = new Set([43, 45, 42, 47, 37, 38, 124, 94, 33, 126, 63, 58, 61, 46, 44, 62]); // + - * / % & | ^ ! ~ ? : = . , >
const isAsciiWord = (c) => (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 36;

/**
 * Zero-mask, zero-reset single-pass classifier for the no-TypeScript WASM stripper fallback:
 * returns 'ok' for small WASM-safe inputs, 'compiler_budget' for hostile spikes, and
 * 'compiler_unavailable' for ordinary medium TS files so compiler-less hosts record a gap honestly.
 */
function classifyStripperInput(code) {
  if (code.length > MAX_STRIP_CHARS) return 'compiler_budget';
  let opens = 0, ops = 0, words = 0, lt = 0, ltBrace = 0;
  let lineLen = 0, maxLineLen = 0, asyncSpec = 0, repeatRun = 0, maxRepeat = 0, prevWord = '';
  for (let i = 0; i < code.length; i += 1) {
    const c = code.charCodeAt(i);
    if (c === 10 || c === 13) { if (lineLen > maxLineLen) maxLineLen = lineLen; lineLen = 0; continue; }
    lineLen += 1;
    if (STRIP_OPENS.has(c)) {
      opens += 1;
      if (c === 60) {
        lt += 1;
        let j = i + 1;
        while (j < code.length && code.charCodeAt(j) <= 32) j += 1;
        const nc = code.charCodeAt(j);
        if (nc === 123 || nc === 91 || nc === 40) ltBrace += 1;
      }
      prevWord = '';
    } else if (STRIP_OPS.has(c)) { ops += 1; prevWord = ''; }
    else if (isAsciiWord(c)) {
      let end = i + 1;
      while (end < code.length && isAsciiWord(code.charCodeAt(end))) end += 1;
      const w = code.slice(i, end);
      words += 1;
      if (w === prevWord) { if (++repeatRun > maxRepeat) maxRepeat = repeatRun; } else { prevWord = w; repeatRun = 1; }
      if (w === 'async') {
        let j = end;
        while (j < code.length && code.charCodeAt(j) <= 32) j += 1;
        if (code.charCodeAt(j) === 91 || code.charCodeAt(j) === 40) asyncSpec += 1;
      }
      i = end - 1;
    } else if (c > 32) prevWord = '';
  }
  if (lineLen > maxLineLen) maxLineLen = lineLen;
  if (maxLineLen > 8000 || opens > 1200 || ops > 4000 || words > 8000 || lt > 600
    || ltBrace > 8 || maxRepeat > 12 || asyncSpec > 10) return 'compiler_budget';
  if (opens <= MAX_STRIP_OPENS && ops <= MAX_STRIP_OPS && words <= MAX_STRIP_WORDS && lt <= MAX_STRIP_LT) return 'ok';
  return 'compiler_unavailable';
}

function stripAndParse(acorn, jsx, code, deadline) {
  const stripped = stripTypeScriptWithSourceMap(code);
  if (!stripped.ok && stripped.reason !== 'parser_unavailable' && !stripperStillWorks()) stripperRetired = true;
  if (!stripped.ok) return { stripped, program: null, timedOut: false };
  const r = bounded(() => acornParse(acorn, jsx, stripped.code), deadline - Date.now());
  if (r.timedOut) return { stripped, program: null, timedOut: true };
  if (r.value && stripped.sourceMap) {
    try { remapAstLocations(r.value, stripped.sourceMap, code); } catch { /* error-ok: unmappable location keeps generated line */ }
  }
  return { stripped, program: r.value || null, timedOut: false };
}

function parseEnvSource(code, opts = {}) {
  if (typeof code !== 'string') return { ok: false, reason: 'invalid_source' };
  const acorn = loadAcorn();
  if (!acorn) return { ok: false, reason: 'parser_unavailable' };
  const budgetMs = opts.budgetMs !== undefined ? opts.budgetMs : PARSE_BUDGET_MS;
  if (!Number.isFinite(budgetMs) || budgetMs <= 0) return { ok: false, reason: 'parse_timeout' };
  const jsx = jsxParserOf(acorn);
  const deadline = Date.now() + budgetMs;
  const timeout = { ok: false, reason: 'parse_timeout' };
  try {
    const plain = bounded(() => acornParse(acorn, jsx, code), deadline - Date.now());
    if (plain.timedOut) return timeout;
    if (plain.value) return { ok: true, program: plain.value };
    const ts = loadTypeScript();
    if (ts) {
      if (!withinCompilerBudget(code)) return { ok: false, reason: 'compiler_budget' };
      const compiled = bounded(() => compileAndParse(ts, acorn, jsx, code), deadline - Date.now());
      if (compiled.timedOut) return timeout;
      if (compiled.value && compiled.value.program) return { ok: true, program: compiled.value.program };
      return { ok: false, reason: (compiled.value && compiled.value.reason) || 'parse_error' };
    }
    const cls = classifyStripperInput(code);
    if (cls !== 'ok') return { ok: false, reason: cls };
    if (stripperRetired) return { ok: false, reason: 'compiler_unavailable' };
    const via = stripAndParse(acorn, jsx, code, deadline);
    if (via.timedOut) return timeout;
    if (via.program) return { ok: true, program: via.program };
    return { ok: false, reason: 'compiler_unavailable' };
  } catch (err) {
    if (err instanceof RangeError) return { ok: false, reason: 'compiler_budget' };
    throw err;
  }
}

module.exports = { parseEnvSource, withinCompilerBudget, runBounded: bounded, BUDGET_REASONS, PARSE_BUDGET_MS };
