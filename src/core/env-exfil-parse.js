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

class ParseTimeoutError extends Error { constructor() { super('parse_timeout'); this.name = 'ParseTimeoutError'; } }

const OPTS = {
  ecmaVersion: 'latest', locations: true, allowHashBang: true, allowReturnOutsideFunction: true,
  allowAwaitOutsideFunction: true, allowImportExportEverywhere: true,
};

let jsxParser;
function jsxParserOf(acorn) {
  if (jsxParser === undefined) { try { jsxParser = acorn.Parser.extend(require('acorn-jsx')()); } catch { jsxParser = null; } }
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
  if (Array.isArray(sf.parseDiagnostics) && sf.parseDiagnostics.length > 0) return { ok: false, reason: 'parse_error' };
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
  return { ok: true };
}

function deadlineTransformer(ts, deadline) {
  return (context) => (root) => {
    let seen = 0;
    const visit = (node) => { if ((++seen & 255) === 0) checkDeadline(deadline); return ts.visitEachChild(node, visit, context); };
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
  if (Array.isArray(out.diagnostics) && out.diagnostics.some((d) => d && d.category === ts.DiagnosticCategory.Error)) return { program: null, reason: 'parse_error' };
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
const MAX_MASKED_NEST = 500;
const MAX_RUN = 3000; // measured 2026-12-13: the stripper overflows at about 5000 `==`/`+`/`in`/`&&` terms (10000 characters)
const MAX_ANGLE_RUN = 300; // ... and TS/stripper backtrack quadratically on long `<` runs per statement
const WORD_OPERATORS = new Set(['else', 'in', 'instanceof', 'as', 'satisfies', 'typeof', 'void', 'delete', 'await', 'yield', 'new']);
const REGEX_KW = new Set(['return', 'throw', 'case', 'in', 'instanceof', 'typeof', 'void', 'delete', 'new', 'else', 'do', 'default', 'break', 'continue', 'debugger']);
const AMBIG_KW = new Set(['of', 'await', 'yield']);
const isWord = (c) => (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 36;
const isEol = (c) => c === 10 || c === 13 || c === 0x2028 || c === 0x2029;
const OPEN_CLOSE = { 40: 41, 91: 93, 123: 125 }; // ( -> ), [ -> ], { -> }
const CLOSE = new Set([41, 93, 125]); // ) ] }
const OPERATOR_CHARS = new Set([43, 45, 42, 47, 37, 38, 124, 94, 60, 62, 61, 33, 63, 126, 46]); // + - * / % & | ^ < > = ! ? ~ .
const isEscaped = (code, i) => { let bs = 0; while (i > 0 && code.charCodeAt(--i) === 92) bs += 1; return (bs & 1) === 1; };

/**
 * Short single-line JSX attribute literal (`="x < 5"` / `='x < 5'`) containing at most one `<`,
 * at most 2 operator chars, and zero `/ > ; , ( ) [ ] { } \ \n \r` within 64 chars.
 */
function shortSafeAttrEnd(code, quotePos) {
  if (quotePos <= 0 || code.charCodeAt(quotePos - 1) !== 61) return -1;
  const q = code.charCodeAt(quotePos);
  const limit = Math.min(code.length, quotePos + 66);
  let angles = 0, ops = 0;
  for (let j = quotePos + 1; j < limit; j += 1) {
    const sc = code.charCodeAt(j);
    if (sc === q) return j;
    if (isEol(sc) || sc === 92 || sc === 47 || sc === 62 || sc === 59 || sc === 44 || OPEN_CLOSE[sc] || CLOSE.has(sc)) return -1;
    if (sc === 60 && ++angles > 1) return -1;
    if (OPERATOR_CHARS.has(sc) && ++ops > 2) return -1;
  }
  return -1;
}

/**
 * Single-pass O(N) fail-closed shape guard (`checkOperators`: true=stripper, false=TS compiler).
 * No mask suppresses increment counting; decrements/resets run only in `mask === 0` on matched unescaped
 * brackets; `maskedDepth` is strictly monotonic; ambiguous `/` enters `mask = 7` until `\r`/`\n`.
 */
function withinShapeBudget(code, checkOperators) {
  const run = checkOperators ? new Int32Array(MAX_NEST + 2) : null;
  const angle = new Int32Array(MAX_NEST + 2);
  const opens = []; // expected closing charCode (41/93/125), or 1 for template '${'
  let maskedDepth = 0, mask = 0, reClass = false, regexOk = 1, afterDot = false; // mask: 0=code,1=//,2=/*,3=',4=",5=`,6=/re/,7=ambig/
  const pushOpen = (expect, countPostfix) => {
    if (countPostfix && run && ++run[opens.length] > MAX_RUN) return false;
    opens.push(expect);
    const d = opens.length;
    if (d > MAX_NEST || d + maskedDepth > MAX_MASKED_NEST) return false;
    angle[d] = 0; if (run) run[d] = 0; regexOk = 1; afterDot = false;
    return true;
  };
  for (let i = 0; i < code.length; i += 1) {
    const c = code.charCodeAt(i);
    if (!checkOperators && mask === 0 && (c === 39 || c === 34)) {
      const attrEnd = shortSafeAttrEnd(code, i);
      if (attrEnd > 0) { i = attrEnd; regexOk = 0; afterDot = false; continue; }
    }
    if (mask === 1) { if (isEol(c)) mask = 0; }
    else if (mask === 2) { if (c === 42 && code.charCodeAt(i + 1) === 47) { mask = 0; i += 1; continue; } }
    else if (mask === 3 || mask === 4) {
      if (c === 92) { i += (code.charCodeAt(i + 1) === 13 && code.charCodeAt(i + 2) === 10) ? 2 : 1; continue; }
      if (c === (mask === 3 ? 39 : 34) || c === 10 || c === 13) { mask = 0; if (c === 10 || c === 13) regexOk = 2; continue; }
    } else if (mask === 5) {
      if (c === 92) { i += 1; continue; }
      if (c === 96) { mask = 0; continue; }
      if (c === 36 && code.charCodeAt(i + 1) === 123) { if (!pushOpen(1, false)) return false; mask = 0; i += 1; continue; }
    } else if (mask === 6) {
      if (c === 10 || c === 13) { mask = 0; reClass = false; regexOk = 2; continue; }
      if (c === 92) { const n = code.charCodeAt(i + 1); if (n !== 10 && n !== 13) i += 1; continue; }
      if (c === 91) reClass = true;
      else if (c === 93) reClass = false;
      else if (c === 47 && !reClass) { mask = 0; regexOk = 0; if (run && ++run[opens.length] > MAX_RUN) return false; continue; }
    } else if (mask === 7) { if (c === 10 || c === 13) { mask = 0; regexOk = 2; continue; } }
    else if (c === 47 && !isEscaped(code, i)) {
      const next = code.charCodeAt(i + 1);
      if (next === 47) { mask = 1; i += 1; continue; }
      if (next === 42) { mask = 2; i += 1; continue; }
      if (regexOk > 0 && (checkOperators || i === 0 || code.charCodeAt(i - 1) !== 60)) {
        mask = regexOk === 1 ? 6 : 7; reClass = false; afterDot = false;
        if (run && ++run[opens.length] > MAX_RUN) return false; else continue;
      }
    } else if (c === 39 || c === 34 || c === 96) {
      if (c === 96 && run && ++run[opens.length] > MAX_RUN) return false;
      mask = c === 39 ? 3 : (c === 34 ? 4 : 5); regexOk = 0; afterDot = false; continue;
    }
    const depth = opens.length;
    if (c === 60) {
      if (++angle[depth] > MAX_ANGLE_RUN || (run && ++run[depth] > MAX_RUN)) return false;
      if (mask === 0) { regexOk = 1; afterDot = false; }
    } else if (c === 62) {
      if (mask === 0 && angle[depth] > 0 && (i === 0 || code.charCodeAt(i - 1) !== 61) && !isEscaped(code, i)) angle[depth] -= 1;
      if (run && ++run[depth] > MAX_RUN) return false;
      if (mask === 0) { regexOk = 2; afterDot = false; }
    } else if (OPEN_CLOSE[c]) {
      if (mask === 0) { if (!pushOpen(OPEN_CLOSE[c], c !== 123)) return false; }
      else if (depth + ++maskedDepth > MAX_MASKED_NEST) return false;
    } else if (OPERATOR_CHARS.has(c)) {
      if (mask === 0 && (c === 43 || c === 45) && code.charCodeAt(i + 1) === c) {
        if (run && (run[depth] += 2) > MAX_RUN) return false;
        regexOk = 2; afterDot = false; i += 1; continue;
      }
      if (run && ++run[depth] > MAX_RUN) return false;
      if (mask === 0) { afterDot = c === 46; regexOk = c === 46 ? 0 : (c === 33 ? (regexOk === 1 ? 1 : 2) : 1); }
    } else if (isWord(c) && (mask === 0 || (run && c >= 97 && c <= 122 && !isWord(code.charCodeAt(i - 1))))) {
      let end = i + 1;
      while (end < code.length && isWord(code.charCodeAt(end)) && !(code.charCodeAt(end) === 36 && code.charCodeAt(end + 1) === 123)) end += 1;
      const w = code.slice(i, end);
      if (run && WORD_OPERATORS.has(w) && ++run[depth] > MAX_RUN) return false;
      if (mask === 0) { regexOk = afterDot ? 0 : (REGEX_KW.has(w) ? 1 : (AMBIG_KW.has(w) ? 2 : 0)); afterDot = false; }
      i = end - 1;
    } else if (mask === 0) {
      if (CLOSE.has(c)) {
        if (!isEscaped(code, i)) { const top = opens[depth - 1]; if (top === c) opens.pop(); else if (c === 125 && top === 1) { opens.pop(); mask = 5; } }
        regexOk = mask === 0 ? (c === 93 ? 0 : 2) : 0; afterDot = false;
      } else if (c === 59) { if (!isEscaped(code, i)) { angle[depth] = 0; if (run) run[depth] = 0; } regexOk = 1; afterDot = false; }
      else if (c === 44) { if (depth > 0 && !isEscaped(code, i) && run) run[depth] = 0; regexOk = 1; afterDot = false; }
      else if (c === 58) { regexOk = 1; afterDot = false; }
      else if (c === 35) { regexOk = 0; afterDot = true; }
      else if (isEol(c)) { if (regexOk === 0) regexOk = 2; }
      else if (c > 32) { regexOk = 0; afterDot = false; }
    } else if (c === 96 && run && ++run[depth] > MAX_RUN) return false;
  }
  return true;
}

/** True when the compiler's size bound holds for `code`. Needs no TypeScript. */
function withinCompilerBudget(code) { return code.length <= MAX_COMPILER_CHARS; }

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
