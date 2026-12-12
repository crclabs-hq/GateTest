'use strict';

/**
 * ESTree parse for `src/core/env-exfil.js` without `vm` or code execution: acorn (+ `acorn-jsx`) with
 * `onToken` deadline, native TS stripper guarded by `withinShapeBudget(code, true)` + canary, and
 * TypeScript compiler guarded by `withinShapeBudget(code, false)`, syntactic `parseDiagnostics`,
 * iterative AST depth/node/decorator limits, and a `before` deadline transformer. Unparseable or
 * over-budget files always return `{ ok: false, reason }` (three-state honesty).
 */

const { loadAcorn, loadTypeScript } = require('./js-parser-loader');
const { stripTypeScriptWithSourceMap, remapAstLocations } = require('./ts-strip-sourcemap');

const MAX_COMPILER_CHARS = 512 * 1024;
const MAX_COMPILER_AST_DEPTH = 1000;
const MAX_COMPILER_AST_NODES = 120000;
const MAX_COMPILER_DECORATORS = 200;
const MAX_STRIP_CHARS = 128 * 1024;
/** Wall-clock for one text (one `newEnvSend` parses at most two: a few ms to tens of ms for real files). */
const PARSE_BUDGET_MS = 1200;
/** Reasons that mean "too costly to read", as opposed to "cannot be read". */
const BUDGET_REASONS = new Set(['compiler_budget', 'parse_timeout']);

class ParseTimeoutError extends Error {
  constructor() {
    super('parse_timeout');
    this.name = 'ParseTimeoutError';
  }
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

function checkDeadline(deadline) {
  if (Date.now() >= deadline) throw new ParseTimeoutError();
}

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

/**
 * Pre-parse shape guard + iterative AST budget check on `ts.createSourceFile` before lowering/emitting:
 * stops quadratic `<`/paren backtracking, syntactic error recovery, deep binary/comma/else-if trees,
 * and decorator-amplification bombs in milliseconds without recursion or `vm`.
 */
function inspectTsAstBudget(ts, code, deadline) {
  checkDeadline(deadline);
  if (!withinShapeBudget(code, false)) return { ok: false, reason: 'compiler_budget' };
  let sf;
  try {
    sf = ts.createSourceFile('x.tsx', code, ts.ScriptTarget.ES2022, false, ts.ScriptKind.TSX);
  } catch (err) {
    if (err instanceof RangeError) return { ok: false, reason: 'compiler_budget' };
    return { ok: false, reason: 'parse_error' };
  }
  if (Array.isArray(sf.parseDiagnostics) && sf.parseDiagnostics.length > 0) {
    return { ok: false, reason: 'parse_error' };
  }
  const stack = [[sf, 0]];
  let nodes = 0;
  let decorators = 0;
  while (stack.length > 0) {
    const [node, depth] = stack.pop();
    nodes += 1;
    if ((nodes & 255) === 0) checkDeadline(deadline);
    if (depth > MAX_COMPILER_AST_DEPTH || nodes > MAX_COMPILER_AST_NODES) {
      return { ok: false, reason: 'compiler_budget' };
    }
    if (typeof ts.isDecorator === 'function' && ts.isDecorator(node)) {
      decorators += 1;
      if (decorators > MAX_COMPILER_DECORATORS) return { ok: false, reason: 'compiler_budget' };
    }
    node.forEachChild((child) => { stack.push([child, depth + 1]); });
  }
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

/** TSX and decorators: the TypeScript compiler drops types and lowers decorators, keeping JSX; locations map back by source map. */
function compileAndParse(ts, acorn, code, deadline) {
  const budget = inspectTsAstBudget(ts, code, deadline);
  if (!budget.ok) return { program: null, reason: budget.reason };
  let out;
  try {
    out = ts.transpileModule(code, {
      compilerOptions: { target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.Preserve, sourceMap: true, inlineSources: false },
      fileName: 'x.tsx',
      reportDiagnostics: true,
      transformers: { before: [deadlineTransformer(ts, deadline)] },
    });
  } catch (err) {
    if (err instanceof ParseTimeoutError) throw err;
    if (err instanceof RangeError) return { program: null, reason: 'compiler_budget' };
    return { program: null, reason: 'parse_error' };
  }
  if (Array.isArray(out.diagnostics) && out.diagnostics.some((d) => d && d.category === ts.DiagnosticCategory.Error)) {
    return { program: null, reason: 'parse_error' };
  }
  const program = acornParse(acorn, out.outputText.replace(/\/\/# sourceMappingURL=.*$/m, ''), deadline);
  if (!program) return { program: null, reason: 'parse_error' };
  try {
    const SourceMap = require('module').SourceMap;
    if (typeof SourceMap === 'function' && out.sourceMapText) remapAstLocations(program, new SourceMap(JSON.parse(out.sourceMapText)), code);
  } catch { /* error-ok: an unmappable location keeps the generated line; the parse itself succeeded */ }
  return { program };
}

let stripperRetired = false;
/** After a stripper failure: does a trivial strip still work? When not, the wasm instance is damaged for the whole process. */
function stripperStillWorks() {
  const r = stripTypeScriptWithSourceMap('const a: number = 1;');
  return r.ok && /const a\s+= 1;/.test(r.code);
}

const MAX_NEST = 300;
const MAX_RUN = 3000; // measured 2026-12-13: the stripper overflows at about 5000 `==`/`+`/`in`/`&&` terms (10000 characters)
const MAX_ANGLE_RUN = 300; // ... and TS/stripper backtrack quadratically on long `<` runs per statement
const WORD_OPERATORS = new Set(['else', 'in', 'instanceof', 'as', 'satisfies']);
const isWord = (c) => (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 36;
const OPEN = new Set([40, 91, 123]); // ( [ {
const CLOSE = new Set([41, 93, 125]); // ) ] }
const OPERATOR_CHARS = new Set([43, 45, 42, 47, 37, 38, 124, 94, 60, 62, 61, 33, 63]); // + - * / % & | ^ < > = ! ?

/**
 * Single-pass O(N) linear pre-parse shape guard shared by the native stripper (`checkOperators: true`)
 * and `ts.createSourceFile` (`checkOperators: false`). Skips comments (`//`, `/*`), single-line quoted
 * strings (`'...'`, `"..."`), and template-literal text segments (outside `${...}`) so comments/strings
 * can neither bypass the guard nor trigger false refusals on JSX attribute strings containing `<`.
 * Rejects bracket nesting above `MAX_NEST`, unbalanced `<` depth above `MAX_ANGLE_RUN` (`;` resets `angle`,
 * non-arrow `>` decrements it, `,` resets only `run`), and (for the stripper) operator runs above `MAX_RUN`.
 */
function withinShapeBudget(code, checkOperators) {
  const run = checkOperators ? new Int32Array(MAX_NEST + 2) : null;
  const angle = new Int32Array(MAX_NEST + 2);
  const tplBraceDepths = [];
  let depth = 0;
  let inTemplateText = false;
  for (let i = 0; i < code.length; i += 1) {
    const c = code.charCodeAt(i);
    if (inTemplateText) {
      if (c === 92) { i += 1; continue; } // backslash escape
      if (c === 96) { inTemplateText = false; continue; } // closing `
      if (c === 36 && code.charCodeAt(i + 1) === 123) { // ${ enters expression
        depth += 1;
        if (depth > MAX_NEST) return false;
        angle[depth] = 0;
        if (run) run[depth] = 0;
        tplBraceDepths.push(depth);
        inTemplateText = false;
        i += 1;
      }
      continue;
    }
    if (c === 47) { // '/' — skip // and /* */ comments
      const next = code.charCodeAt(i + 1);
      if (next === 47) { const nl = code.indexOf('\n', i + 2); if (nl < 0) break; i = nl; continue; }
      if (next === 42) { const end = code.indexOf('*/', i + 2); if (end < 0) break; i = end + 1; continue; }
    }
    if (c === 39 || c === 34) { // '...' or "..." (ends at quote or newline so JSX apostrophes stay bounded)
      for (i += 1; i < code.length; i += 1) {
        const sc = code.charCodeAt(i);
        if (sc === 92) { i += 1; continue; }
        if (sc === c || sc === 10 || sc === 13) break;
      }
      continue;
    }
    if (c === 96) { inTemplateText = true; continue; } // opening `
    if (c === 60) {
      angle[depth] += 1;
      if (angle[depth] > MAX_ANGLE_RUN) return false;
      if (run) { run[depth] += 1; if (run[depth] > MAX_RUN) return false; }
    } else if (c === 62) {
      if (angle[depth] > 0 && (i === 0 || code.charCodeAt(i - 1) !== 61)) angle[depth] -= 1;
      if (run) { run[depth] += 1; if (run[depth] > MAX_RUN) return false; }
    } else if (run && OPERATOR_CHARS.has(c)) {
      run[depth] += 1;
      if (run[depth] > MAX_RUN) return false;
    } else if (OPEN.has(c)) {
      depth += 1;
      if (depth > MAX_NEST) return false;
      angle[depth] = 0;
      if (run) run[depth] = 0;
    } else if (CLOSE.has(c)) {
      if (c === 125 && tplBraceDepths.length > 0 && tplBraceDepths[tplBraceDepths.length - 1] === depth) {
        tplBraceDepths.pop();
        depth = Math.max(0, depth - 1);
        inTemplateText = true;
      } else {
        depth = Math.max(0, depth - 1);
      }
    } else if (c === 59) { angle[depth] = 0; if (run) run[depth] = 0; }
    else if (c === 44 && depth > 0) { if (run) run[depth] = 0; }
    else if (run && c >= 97 && c <= 122 && !isWord(code.charCodeAt(i - 1))) {
      let end = i + 1;
      while (end < code.length && isWord(code.charCodeAt(end))) end += 1;
      if (WORD_OPERATORS.has(code.slice(i, end))) { run[depth] += 1; if (run[depth] > MAX_RUN) return false; }
      i = end - 1;
    }
  }
  return true;
}

/** True when the compiler's size bound holds for `code` (shape/AST/decorator + clock bound the rest). Needs no TypeScript. */
function withinCompilerBudget(code) {
  return code.length <= MAX_COMPILER_CHARS;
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
    let stripped = { ok: false, reason: 'parse_error' };
    if (code.length <= MAX_STRIP_CHARS && !stripperRetired && withinShapeBudget(code, true)) {
      const via = stripAndParse(acorn, code, deadline);
      if (via.program) return { ok: true, program: via.program };
      stripped = via.stripped;
    }
    const ts = loadTypeScript();
    if (!ts) return { ok: false, reason: 'compiler_unavailable' };
    if (!withinCompilerBudget(code)) return { ok: false, reason: 'compiler_budget' };
    const compiled = compileAndParse(ts, acorn, code, deadline);
    if (compiled.program) return { ok: true, program: compiled.program };
    if (compiled.reason && BUDGET_REASONS.has(compiled.reason)) return { ok: false, reason: compiled.reason };
    return { ok: false, reason: stripped.ok ? 'parse_error' : (stripped.reason || 'parse_error') };
  } catch (err) {
    if (err instanceof ParseTimeoutError) return { ok: false, reason: 'parse_timeout' };
    if (err instanceof RangeError) return { ok: false, reason: 'compiler_budget' };
    throw err;
  }
}

module.exports = { parseEnvSource, withinCompilerBudget, BUDGET_REASONS, PARSE_BUDGET_MS };
