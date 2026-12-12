'use strict';

/**
 * ESTree parse for `src/core/env-exfil.js` without `vm` or code execution: acorn (+ `acorn-jsx`) with
 * `onToken` deadline, TypeScript compiler guarded by a zero-mask size + raw-`<` cap, O(N) `ts.createScanner`
 * pre-screen (blocking exponential `async[`/`async(`/`a<{[` and quadratic `<`-speculation bombs), iterative
 * AST depth/node/decorator/diagnostic limits, and a `before` deadline transformer. Only when `typescript` is
 * unavailable does it fall back to Node's native TS stripper under strict zero-mask total caps + canary.
 */

const { loadAcorn, loadTypeScript } = require('./js-parser-loader');
const { stripTypeScriptWithSourceMap, remapAstLocations } = require('./ts-strip-sourcemap');

const MAX_COMPILER_CHARS = 512 * 1024;
const MAX_COMPILER_LT = 2500, MAX_TS_LT = 500, MAX_COMPILER_TOKENS = 40000, MAX_COMPILER_LT_PRODUCT = 8000000;
const MAX_COMPILER_ASYNC_SPEC = 10, MAX_COMPILER_OPEN_LT = 10, MAX_COMMENT_ASYNC = 6;
const MAX_COMPILER_AST_DEPTH = 600, MAX_COMPILER_AST_NODES = 60000, MAX_COMPILER_DECORATORS = 200, MAX_COMPILER_DIAGNOSTICS = 200;
const MAX_STRIP_CHARS = 128 * 1024, MAX_STRIP_OPENS = 250, MAX_STRIP_OPS = 300, MAX_STRIP_WORDS = 400, MAX_STRIP_LT = 6;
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

function countLt(code) {
  let lt = 0;
  for (let i = 0; i < code.length; i += 1) {
    if (code.charCodeAt(i) === 60 && ++lt > MAX_COMPILER_LT) return lt;
  }
  return lt;
}

/** Zero-mask, zero-reset size + raw-`<` bound for `ts.createSourceFile`. */
function withinCompilerBudget(code) {
  return code.length <= MAX_COMPILER_CHARS && countLt(code) <= MAX_COMPILER_LT;
}

/** O(N) non-recursive `ts.createScanner` pre-screen blocking exponential `async[`/`async(`/`a<{[` and quadratic `<` bombs. */
function scanTsTokenBudget(ts, code, isTsx, deadline, depth = 0, st = { tokens: 0, ltTokens: 0, openLt: 0, asyncSpec: 0 }) {
  const SK = ts.SyntaxKind;
  const sc = ts.createScanner(ts.ScriptTarget.Latest, false, isTsx ? ts.LanguageVariant.JSX : ts.LanguageVariant.Standard, code);
  let scanned = 0, prev = 0, k;
  while ((k = sc.scan()) !== SK.EndOfFileToken) {
    if ((++scanned & 255) === 0) checkDeadline(deadline);
    const unterminated = typeof sc.isUnterminated === 'function' && sc.isUnterminated();
    const isText = k === SK.SingleLineCommentTrivia || k === SK.MultiLineCommentTrivia || k === SK.StringLiteral
      || k === SK.NoSubstitutionTemplateLiteral || k === SK.TemplateHead || k === SK.TemplateMiddle || k === SK.TemplateTail;
    if (isText || unterminated) {
      const s = sc.getTokenPos();
      let e = sc.getTokenEnd();
      if (unterminated) { const nl = code.indexOf('\n', s); e = nl === -1 ? code.length : nl; }
      if (e - s > 10) {
        let rawLt = 0, rawOpen = 0, brace = -1, ac = 0, p = s;
        for (let i = s; i < e; i += 1) {
          const c = code.charCodeAt(i);
          if (c === 60) { rawLt += 1; if (++rawOpen > MAX_COMPILER_OPEN_LT) return false; }
          else if (c === 62 && rawOpen > 0) rawOpen -= 1;
          else if (c === 123 && brace === -1) brace = i;
        }
        while ((p = code.indexOf('async', p)) !== -1 && p < e) { if (++ac > MAX_COMMENT_ASYNC) return false; p += 5; }
        if (unterminated && rawLt > MAX_COMPILER_OPEN_LT) return false;
        if (isTsx && depth < 2 && brace !== -1 && (rawLt > 3 || ac > 3)) {
          if (!scanTsTokenBudget(ts, code.slice(brace + 1, e), true, deadline, depth + 1, st)) return false;
        }
      }
    }
    if (k === SK.WhitespaceTrivia || k === SK.NewLineTrivia || k === SK.SingleLineCommentTrivia
      || k === SK.MultiLineCommentTrivia || k === SK.ShebangTrivia) continue;
    if (++st.tokens > MAX_COMPILER_TOKENS) return false;
    if (k === SK.LessThanToken) { st.ltTokens += 1; if (++st.openLt > MAX_COMPILER_OPEN_LT) return false; }
    else if (k === SK.GreaterThanToken && st.openLt > 0) st.openLt -= 1;
    if (st.ltTokens > 0 && st.ltTokens * st.tokens > MAX_COMPILER_LT_PRODUCT) return false;
    if (prev === SK.AsyncKeyword && (k === SK.OpenBracketToken || k === SK.OpenParenToken)) {
      if (++st.asyncSpec > MAX_COMPILER_ASYNC_SPEC) return false;
    }
    prev = k;
  }
  return true;
}

/** Pre-parse token pre-screen + iterative AST depth/node/decorator/diagnostic check on `ts.createSourceFile`. */
function inspectTsAstBudget(ts, code, fileName, scriptKind, deadline) {
  checkDeadline(deadline);
  if (!scanTsTokenBudget(ts, code, scriptKind === ts.ScriptKind.TSX, deadline)) return { ok: false, reason: 'compiler_budget' };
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
  let nodes = 0, decorators = 0;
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
    const visit = (node) => { if ((++seen & 255) === 0) checkDeadline(deadline); return ts.visitEachChild(node, visit, context); };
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

/** TypeScript / TSX / decorators: tries TSX first, then TS (for `<T>(x) => ...` / `<T>x`) when raw `< <= MAX_TS_LT`. */
function compileAndParse(ts, acorn, code, deadline) {
  if (code.length > MAX_COMPILER_CHARS) return { program: null, reason: 'compiler_budget' };
  const lt = countLt(code);
  if (lt > MAX_COMPILER_LT) return { program: null, reason: 'compiler_budget' };
  const first = compileWithKind(ts, acorn, code, 'x.tsx', ts.ScriptKind.TSX, deadline);
  if (first.program || !first.retryTs || lt > MAX_TS_LT) return first;
  const second = compileWithKind(ts, acorn, code, 'x.ts', ts.ScriptKind.TS, deadline);
  return second.program || BUDGET_REASONS.has(second.reason) ? second : first;
}

let stripperRetired = false;
function stripperStillWorks() {
  const r = stripTypeScriptWithSourceMap('const a: number = 1;');
  return r.ok && /const a\s+= 1;/.test(r.code);
}

const STRIP_OPENS = new Set([40, 91, 123, 60, 96]); // ( [ { < `
const STRIP_OPS = new Set([43, 45, 42, 47, 37, 38, 124, 94, 33, 126, 63, 58, 61, 46, 44, 62]); // + - * / % & | ^ ! ~ ? : = . , >
const isAsciiWord = (c) => (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 36;

/**
 * Zero-mask, zero-reset single-pass classifier for the no-TypeScript WASM stripper fallback:
 * returns 'ok' only for small WASM-safe inputs, 'compiler_budget' for hostile shapes, and
 * 'compiler_unavailable' for ordinary medium TS files so compiler-less hosts record a gap honestly.
 */
function classifyStripperInput(code) {
  if (code.length > MAX_STRIP_CHARS) return 'compiler_budget';
  let opens = 0, ops = 0, words = 0, lt = 0, openLt = 0, maxOpenLt = 0, ltBrace = 0;
  let lineLen = 0, maxLineLen = 0, asyncSpec = 0, repeatRun = 0, maxRepeat = 0, prevWord = '';
  for (let i = 0; i < code.length; i += 1) {
    const c = code.charCodeAt(i);
    if (c === 10 || c === 13) { if (lineLen > maxLineLen) maxLineLen = lineLen; lineLen = 0; continue; }
    lineLen += 1;
    if (STRIP_OPENS.has(c)) {
      opens += 1;
      if (c === 60) {
        lt += 1;
        if (++openLt > maxOpenLt) maxOpenLt = openLt;
        let j = i + 1;
        while (j < code.length && code.charCodeAt(j) <= 32) j += 1;
        const nc = code.charCodeAt(j);
        if (nc === 123 || nc === 91 || nc === 40) ltBrace += 1;
      }
      prevWord = '';
    } else if (STRIP_OPS.has(c)) {
      ops += 1;
      if (c === 62 && openLt > 0) openLt -= 1;
      prevWord = '';
    } else if (isAsciiWord(c)) {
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
    || maxOpenLt > MAX_COMPILER_OPEN_LT || ltBrace > 8 || maxRepeat > 12 || asyncSpec > MAX_COMPILER_ASYNC_SPEC) {
    return 'compiler_budget';
  }
  if (opens <= MAX_STRIP_OPENS && ops <= MAX_STRIP_OPS && words <= MAX_STRIP_WORDS && lt <= MAX_STRIP_LT) return 'ok';
  return 'compiler_unavailable';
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
    const cls = classifyStripperInput(code);
    if (cls !== 'ok') return { ok: false, reason: cls };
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
