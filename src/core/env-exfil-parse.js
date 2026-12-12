'use strict';

/**
 * ESTree parse for `src/core/env-exfil.js` without `vm` or code execution: acorn (+ `acorn-jsx`) with
 * `onToken` deadline, TypeScript compiler guarded by a zero-mask raw-`<` + size budget, iterative AST
 * depth/node/decorator limits, syntactic `parseDiagnostics`, and a `before` deadline transformer. Only
 * when `typescript` is unavailable does it fall back to Node's native TS stripper, guarded by zero-mask,
 * zero-decrement total open/operator caps + canary. Unparseable or over-budget files always return
 * `{ ok: false, reason }` (three-state honesty).
 */

const { loadAcorn, loadTypeScript } = require('./js-parser-loader');
const { stripTypeScriptWithSourceMap, remapAstLocations } = require('./ts-strip-sourcemap');

const MAX_COMPILER_CHARS = 512 * 1024;
const MAX_COMPILER_LT = 2500;
const MAX_TS_LT = 500;
const MAX_COMPILER_AST_DEPTH = 600;
const MAX_COMPILER_AST_NODES = 60000;
const MAX_COMPILER_DECORATORS = 200;
const MAX_COMPILER_DIAGNOSTICS = 200;
const MAX_STRIP_CHARS = 128 * 1024;
const MAX_STRIP_OPENS = 250;
const MAX_STRIP_OPS = 300;
/** Wall-clock for one text (one `newEnvSend` parses at most two: a few ms to tens of ms for real files). */
const PARSE_BUDGET_MS = 1200;
/** Reasons that mean "too costly to read", as opposed to "cannot be read". */
const BUDGET_REASONS = new Set(['compiler_budget', 'parse_timeout']);

class ParseTimeoutError extends Error {
  constructor() { super('parse_timeout'); this.name = 'ParseTimeoutError'; }
}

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

function checkDeadline(deadline) { if (Date.now() >= deadline) throw new ParseTimeoutError(); }

function acornParse(acorn, code, deadline) {
  checkDeadline(deadline);
  let tokens = 0;
  const onToken = () => { if ((++tokens & 255) === 0 && Date.now() >= deadline) throw new ParseTimeoutError(); };
  for (const parser of [acorn, jsxParserOf(acorn)]) {
    if (!parser) continue;
    for (const sourceType of ['module', 'script']) {
      checkDeadline(deadline);
      try { return parser.parse(code, { ...OPTS, sourceType, onToken }); } catch (err) {
        if (err instanceof ParseTimeoutError) throw err;
        if (!(err instanceof SyntaxError)) throw err;
      }
    }
  }
  return null;
}

function countLt(code) {
  let lt = 0;
  for (let i = 0; i < code.length; i += 1) {
    if (code.charCodeAt(i) === 60 && ++lt > MAX_COMPILER_LT) return lt;
  }
  return lt;
}

/**
 * Zero-mask, zero-reset size + raw-`<` bound for `ts.createSourceFile`: blocks high-`<` quadratic
 * backtracking before parsing without any hand-rolled lexer state.
 */
function withinCompilerBudget(code) {
  return code.length <= MAX_COMPILER_CHARS && countLt(code) <= MAX_COMPILER_LT;
}

/**
 * Pre-parse budget + iterative AST depth/node/decorator check on `ts.createSourceFile` before
 * lowering/emitting: stops `<` backtracking, deep expression/type/paren trees, decorator bombs,
 * and syntactic error recovery in milliseconds without recursion or `vm`.
 */
function inspectTsAstBudget(ts, code, fileName, scriptKind, deadline) {
  checkDeadline(deadline);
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
    if ((nodes & 255) === 0) checkDeadline(deadline);
    if (depth > MAX_COMPILER_AST_DEPTH || nodes > MAX_COMPILER_AST_NODES) return { ok: false, reason: 'compiler_budget' };
    if (typeof ts.isDecorator === 'function' && ts.isDecorator(node) && ++decorators > MAX_COMPILER_DECORATORS) return { ok: false, reason: 'compiler_budget' };
    node.forEachChild((child) => { stack.push([child, depth + 1]); });
  }
  if (Array.isArray(sf.parseDiagnostics) && sf.parseDiagnostics.length > 0) return { ok: false, reason: 'parse_error', retryTs: true };
  return { ok: true };
}

function deadlineTransformer(ts, deadline) {
  return (context) => (root) => {
    let seen = 0;
    const visit = (node) => {
      if ((++seen & 255) === 0) checkDeadline(deadline);
      return ts.visitEachChild(node, visit, context);
    };
    return ts.visitNode(root, visit);
  };
}

function compileWithKind(ts, acorn, code, fileName, scriptKind, deadline) {
  const budget = inspectTsAstBudget(ts, code, fileName, scriptKind, deadline);
  if (!budget.ok) return { program: null, reason: budget.reason, retryTs: Boolean(budget.retryTs) };
  let out;
  try {
    out = ts.transpileModule(code, {
      compilerOptions: { target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.Preserve, sourceMap: true, inlineSources: false },
      fileName,
      reportDiagnostics: true,
      transformers: { before: [deadlineTransformer(ts, deadline)] },
    });
  } catch (err) {
    if (err instanceof ParseTimeoutError) throw err;
    if (err instanceof RangeError) return { program: null, reason: 'compiler_budget' };
    return { program: null, reason: 'parse_error' };
  }
  if (Array.isArray(out.diagnostics) && out.diagnostics.some((d) => d && d.category === ts.DiagnosticCategory.Error)) return { program: null, reason: 'parse_error', retryTs: true };
  const program = acornParse(acorn, out.outputText.replace(/\/\/# sourceMappingURL=.*$/m, ''), deadline);
  if (!program) return { program: null, reason: 'parse_error', retryTs: true };
  try {
    const SourceMap = require('module').SourceMap;
    if (typeof SourceMap === 'function' && out.sourceMapText) remapAstLocations(program, new SourceMap(JSON.parse(out.sourceMapText)), code);
  } catch { /* error-ok: an unmappable location keeps the generated line; the parse itself succeeded */ }
  return { program };
}

/** TypeScript / TSX / decorators: tries TSX first, then TS (for `<T>(x) => ...` / `<T>x` syntax) when raw `< <= MAX_TS_LT`. */
function compileAndParse(ts, acorn, code, deadline) {
  if (code.length > MAX_COMPILER_CHARS) return { program: null, reason: 'compiler_budget' };
  const lt = countLt(code);
  if (lt > MAX_COMPILER_LT) return { program: null, reason: 'compiler_budget' };
  const first = compileWithKind(ts, acorn, code, 'x.tsx', ts.ScriptKind.TSX, deadline);
  if (first.program || !first.retryTs || lt > MAX_TS_LT) return first;
  const second = compileWithKind(ts, acorn, code, 'x.ts', ts.ScriptKind.TS, deadline);
  return second.program ? second : first;
}

let stripperRetired = false;
/** After a stripper failure: does a trivial strip still work? When not, the wasm instance is damaged for the whole process. */
function stripperStillWorks() {
  const r = stripTypeScriptWithSourceMap('const a: number = 1;');
  return r.ok && /const a\s+= 1;/.test(r.code);
}

const STRIP_OPENS = new Set([40, 91, 123, 60, 96]); // ( [ { < `
const STRIP_OPS = new Set([43, 45, 42, 47, 37, 38, 124, 94, 33, 126, 63, 58, 61, 46, 44, 62]); // + - * / % & | ^ ! ~ ? : = . , >
const STRIP_WORDS = new Set(['else', 'in', 'instanceof', 'as', 'satisfies', 'typeof', 'void', 'delete', 'await', 'yield', 'new', 'keyof', 'readonly', 'infer', 'unique']);
const isAsciiWord = (c) => (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 36;

/**
 * Zero-mask, zero-decrement, zero-reset total-count bound for Node's native WASM TS stripper
 * (used only when `typescript` is unavailable). Caps raw opens (<= 250) and raw operators/keywords
 * (<= 300) across the entire buffer so WASM stack overflow is unreachable regardless of syntax tricks.
 */
function withinStripperTotalBudget(code) {
  if (code.length > MAX_STRIP_CHARS) return false;
  let opens = 0;
  let ops = 0;
  for (let i = 0; i < code.length; i += 1) {
    const c = code.charCodeAt(i);
    if (STRIP_OPENS.has(c)) { if (++opens > MAX_STRIP_OPENS) return false; }
    else if (STRIP_OPS.has(c)) { if (++ops > MAX_STRIP_OPS) return false; }
    else if (c >= 97 && c <= 122 && (i === 0 || !isAsciiWord(code.charCodeAt(i - 1)))) {
      let end = i + 1;
      while (end < code.length && isAsciiWord(code.charCodeAt(end))) end += 1;
      if (STRIP_WORDS.has(code.slice(i, end)) && ++ops > MAX_STRIP_OPS) return false;
      i = end - 1;
    }
  }
  return true;
}

function stripAndParse(acorn, code, deadline) {
  checkDeadline(deadline);
  const stripped = stripTypeScriptWithSourceMap(code);
  if (!stripped.ok && stripped.reason !== 'parser_unavailable' && !stripperStillWorks()) stripperRetired = true;
  if (!stripped.ok) return { stripped, program: null };
  const program = acornParse(acorn, stripped.code, deadline);
  if (program && stripped.sourceMap) {
    try { remapAstLocations(program, stripped.sourceMap, code); } catch { /* error-ok: unmappable location keeps generated line */ }
  }
  return { stripped, program };
}

function parseEnvSource(code, opts = {}) {
  if (typeof code !== 'string') return { ok: false, reason: 'invalid_source' };
  const acorn = loadAcorn();
  if (!acorn) return { ok: false, reason: 'parser_unavailable' };
  const budgetMs = opts.budgetMs !== undefined ? opts.budgetMs : PARSE_BUDGET_MS;
  if (!Number.isFinite(budgetMs) || budgetMs <= 0) return { ok: false, reason: 'parse_timeout' };
  const deadline = Date.now() + budgetMs;
  try {
    const plain = acornParse(acorn, code, deadline);
    if (plain) return { ok: true, program: plain };
    const ts = loadTypeScript();
    if (ts) {
      const compiled = compileAndParse(ts, acorn, code, deadline);
      if (compiled.program) return { ok: true, program: compiled.program };
      return { ok: false, reason: compiled.reason || 'parse_error' };
    }
    if (!withinStripperTotalBudget(code)) return { ok: false, reason: 'compiler_budget' };
    if (stripperRetired) return { ok: false, reason: 'compiler_unavailable' };
    const via = stripAndParse(acorn, code, deadline);
    if (via.program) return { ok: true, program: via.program };
    return { ok: false, reason: 'compiler_unavailable' };
  } catch (err) {
    if (err instanceof ParseTimeoutError) return { ok: false, reason: 'parse_timeout' };
    if (err instanceof RangeError) return { ok: false, reason: 'compiler_budget' };
    throw err;
  }
}

module.exports = { parseEnvSource, withinCompilerBudget, BUDGET_REASONS, PARSE_BUDGET_MS };
