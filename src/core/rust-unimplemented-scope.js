'use strict';

/**
 * Deterministic O(N) Rust brace-depth scope analyzer for `rust:unimplemented`
 * and Rust test-scope tracking.
 *
 * Uses `tokenizeRust` (src/core/rust-ast-lexer.js) so strings, raw strings
 * `r#"..."#`, multi-line strings, line/doc comments (`///`, `//!`), and nested
 * block comments are lexed with Rust grammar rules instead of fragile
 * single-line regexes.
 *
 * Scopes tracked strictly via brace-depth frames (no EOF leaks):
 *   1. Test scopes (`#[cfg(test)]`, `#[cfg(all(test, ...))]`, `#![cfg(test)]`,
 *      standalone `#[test]`, `#[tokio::test]`, `#[async_std::test]`, `#[bench]`,
 *      `#[rstest]`, `#[wasm_bindgen_test]`, `#[test_case]`, `#[<path>::test]`).
 *      Explicitly NEVER matches `#[cfg(not(test))]` (which is production code).
 *   2. Feature/platform fallback stubs (`#[cfg(not(feature = "..."))]`,
 *      `#[cfg(not(unix))]`, `#[cfg(not(windows))]`, `#[cfg(not(target_os = "..."))]`,
 *      `#[cfg(not(any(target_os = "...", ...)))]`, `#[cfg(all(..., not(feature = "...")))]`,
 *      and `#![cfg(not(...))]`). Explicitly excludes `not(test)`, `not(debug_assertions)`,
 *      `not(doc)`, `not(doctest)`, `not(miri)`, `not(fuzzing)`, `not(loom)`.
 *   3. `#[allow(unreachable_patterns)]` / `#[expect(unreachable_patterns)]` match arms
 *      (and wildcard `_ =>` arms of a `#[allow(unreachable_patterns)] match`).
 *   4. Single-line and multi-line unsupported-feature `unimplemented!(...)` messages
 *      (normal strings, backslash-continued strings, raw strings, `concat!(...)`).
 *   5. Mock/fake/dummy struct `impl` blocks, `mod mock(s)`, and Cargo `examples/`
 *      paths (downgraded to warning rather than silently erased).
 */

const { tokenizeRust } = require('./rust-ast-lexer');
const { codeMatches } = require('./language-rules/shared');
const {
  findMatchingToken,
  isUnsupportedFeatureMessage,
  extractUnimplementedMessage,
  classifyAttribute,
  implTargetIsMock,
} = require('./rust-attr-classifier');

const HEADER_KW_KEEP_COMMA = new Set(['fn', 'impl', 'trait', 'enum', 'struct', 'type']);
const ARM_BLOCK_HEAD_KW = new Set(['unsafe', 'if', 'match', 'loop', 'while', 'for']);
const ARM_CONTINUATION_NEXT = new Set(['else', '.', '?', ',']);
const QUOTE_MACROS = new Set(['quote', 'quote_spanned', 'parse_quote', 'parse_quote_spanned']);
const MOCK_MOD_RE = /^(?:mocks?|mock_\w+|\w+_mocks?|fake_\w+|\w+_fakes?|dummy_\w+|\w+_dummy)$/i;
const RUST_EXAMPLE_PATH_RE = /(?:^|\/)examples\//i;
const RUST_MOCK_PATH_RE = /(?:^|\/)(?:mocks?\/|(?:mocks?|mock_[^/]+|[^/]+_mocks?)\.rs$)/i;

let analysisCache = { content: null, result: null };

function emptyPending() {
  return { isTest: false, isCfgNotFallback: false, isAllowUnreachablePatterns: false };
}

function makeFrame(parent, opts = {}) {
  return {
    isTest: Boolean((parent && parent.isTest) || opts.isTest),
    isCfgNotFallback: Boolean((parent && parent.isCfgNotFallback) || opts.isCfgNotFallback),
    isAllowUnreachableArm: Boolean((parent && parent.isAllowUnreachableArm) || opts.isAllowUnreachableArm),
    isAllowUnreachableMatch: Boolean(opts.isAllowUnreachableMatch),
    isMock: Boolean((parent && parent.isMock) || opts.isMock),
    isQuoteMacro: Boolean((parent && parent.isQuoteMacro) || opts.isQuoteMacro),
    isMatchBody: Boolean(opts.isMatchBody),
    endsMatchArmOnClose: Boolean(opts.endsMatchArmOnClose),
    parenBase: opts.parenBase || 0,
    bracketBase: opts.bracketBase || 0,
    armSide: 'pattern',
    armPatternCount: 0,
    armPatternIsWildcard: false,
    armStartedWithBlockExpr: false,
    armFlags: { isTest: false, isCfgNotFallback: false, isAllowUnreachableArm: false },
  };
}

function resetMatchArm(frame) {
  frame.armSide = 'pattern';
  frame.armPatternCount = 0;
  frame.armPatternIsWildcard = false;
  frame.armStartedWithBlockExpr = false;
  frame.armFlags = { isTest: false, isCfgNotFallback: false, isAllowUnreachableArm: false };
}

/**
 * Analyze a Rust source file in one O(N) lexical + token pass (cached by content).
 * @param {string} content
 */
function analyzeRustFile(content) {
  if (analysisCache.content === content && analysisCache.result) return analysisCache.result;
  const src = String(content || '');
  const lineCount = src.split('\n').length;
  const { tokens } = tokenizeRust(src);

  const hasTestCode = new Uint8Array(lineCount);
  const hasNonTestCode = new Uint8Array(lineCount);
  const unimplementedByPos = new Map();

  const stack = [makeFrame(null)];
  let pending = emptyPending();
  let pendingMatch = false;
  let pendingMatchAllowUnreachable = false;
  let pendingMatchHasScrutinee = false;
  let pendingMock = false;
  let pendingQuote = false;
  let itemHeaderKind = null;
  let inWhereClause = false;
  let parenDepth = 0;
  let bracketDepth = 0;
  const quoteParenDepths = [];
  const quoteBracketDepths = [];

  const clearPending = () => {
    pending = emptyPending();
    pendingMatch = false;
    pendingMatchAllowUnreachable = false;
    pendingMatchHasScrutinee = false;
    pendingMock = false;
    pendingQuote = false;
    itemHeaderKind = null;
    inWhereClause = false;
  };

  const markLineTestState = (line0, isTestTok) => {
    if (line0 < 0 || line0 >= lineCount) return;
    if (isTestTok) hasTestCode[line0] = 1;
    else hasNonTestCode[line0] = 1;
  };

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    const frame = stack[stack.length - 1];
    const atFrameTop = parenDepth === frame.parenBase && bracketDepth === frame.bracketBase;

    // Outer `#[...]` and inner `#![...]` attributes
    if (tok.value === '#') {
      const isInner = tokens[i + 1]?.value === '!' && tokens[i + 2]?.value === '[';
      const isOuter = !isInner && tokens[i + 1]?.value === '[';
      if (isInner || isOuter) {
        const openIdx = isInner ? i + 2 : i + 1;
        const closeIdx = findMatchingToken(tokens, openIdx, '[', ']');
        if (closeIdx > openIdx) {
          const flags = classifyAttribute(tokens, openIdx + 1, closeIdx);
          if (isInner) {
            if (flags.isTest) frame.isTest = true;
            if (flags.isCfgNotFallback) frame.isCfgNotFallback = true;
          } else {
            if (flags.isTest) pending.isTest = true;
            if (flags.isCfgNotFallback) pending.isCfgNotFallback = true;
            if (flags.isAllowUnreachablePatterns) pending.isAllowUnreachablePatterns = true;
          }
          if (frame.isTest || flags.isTest) {
            for (let k = i; k <= closeIdx; k += 1) markLineTestState(tokens[k].line - 1, true);
          }
          i = closeIdx;
          continue;
        }
      }
    }

    const inMatchArmBody = frame.isMatchBody && frame.armSide === 'body';
    const curIsTest = frame.isTest || pending.isTest || (inMatchArmBody && frame.armFlags.isTest);
    const curIsCfgNot = frame.isCfgNotFallback || pending.isCfgNotFallback || (inMatchArmBody && frame.armFlags.isCfgNotFallback);
    const curIsUnreachableArm = frame.isAllowUnreachableArm || (inMatchArmBody && frame.armFlags.isAllowUnreachableArm);
    const curIsMock = frame.isMock || pendingMock;
    const curIsQuote = frame.isQuoteMacro || quoteParenDepths.length > 0 || quoteBracketDepths.length > 0;

    markLineTestState(tok.line - 1, curIsTest);

    // Record every real-code `unimplemented!(` invocation by exact (line0, col)
    if (tok.type === 'ident' && tok.value === 'unimplemented'
      && tokens[i + 1]?.value === '!' && tokens[i + 2]?.value === '(') {
      const msg = extractUnimplementedMessage(tokens, i + 2);
      unimplementedByPos.set(`${tok.line - 1}:${tok.col}`, {
        inTestScope: curIsTest,
        inCfgNotFallback: curIsCfgNot,
        inAllowUnreachablePattern: curIsUnreachableArm,
        inMockScope: curIsMock,
        inQuoteMacro: curIsQuote,
        unsupportedMessage: isUnsupportedFeatureMessage(msg),
      });
    }

    if (tok.type === 'ident' && QUOTE_MACROS.has(tok.value) && tokens[i + 1]?.value === '!') {
      pendingQuote = true;
      i += 1;
      continue;
    }

    if (tok.value === '(') {
      parenDepth += 1;
      if (pendingQuote) { quoteParenDepths.push(parenDepth); pendingQuote = false; }
      if (pendingMatch) pendingMatchHasScrutinee = true;
      continue;
    }
    if (tok.value === ')') {
      if (quoteParenDepths[quoteParenDepths.length - 1] === parenDepth) quoteParenDepths.pop();
      if (parenDepth > 0) parenDepth -= 1;
      continue;
    }
    if (tok.value === '[') {
      bracketDepth += 1;
      if (pendingQuote) { quoteBracketDepths.push(bracketDepth); pendingQuote = false; }
      if (pendingMatch) pendingMatchHasScrutinee = true;
      continue;
    }
    if (tok.value === ']') {
      if (quoteBracketDepths[quoteBracketDepths.length - 1] === bracketDepth) quoteBracketDepths.pop();
      if (bracketDepth > 0) bracketDepth -= 1;
      continue;
    }

    if (tok.value === '{') {
      const isMatchOpening = atFrameTop && pendingMatch && pendingMatchHasScrutinee;
      const isArmBlock = atFrameTop && inMatchArmBody
        && (tokens[i - 1]?.value === '=>' || frame.armStartedWithBlockExpr);
      stack.push(makeFrame(frame, {
        isTest: pending.isTest || (inMatchArmBody && frame.armFlags.isTest),
        isCfgNotFallback: pending.isCfgNotFallback || (inMatchArmBody && frame.armFlags.isCfgNotFallback),
        isAllowUnreachableArm: inMatchArmBody && frame.armFlags.isAllowUnreachableArm,
        isAllowUnreachableMatch: isMatchOpening && pendingMatchAllowUnreachable,
        isMock: pendingMock,
        isQuoteMacro: pendingQuote,
        isMatchBody: isMatchOpening,
        endsMatchArmOnClose: isArmBlock,
        parenBase: parenDepth,
        bracketBase: bracketDepth,
      }));
      pendingQuote = false;
      if (atFrameTop) clearPending();
      continue;
    }

    if (tok.value === '}') {
      const popped = stack.length > 1 ? stack.pop() : null;
      clearPending();
      const parent = stack[stack.length - 1];
      if (popped && popped.endsMatchArmOnClose && parent.isMatchBody
        && !ARM_CONTINUATION_NEXT.has(tokens[i + 1]?.value)) {
        resetMatchArm(parent);
      }
      continue;
    }

    if (!atFrameTop) continue;

    if (frame.isMatchBody) {
      if (frame.armSide === 'pattern') {
        if (tok.value === '=>') {
          frame.armSide = 'body';
          const nextTok = tokens[i + 1];
          frame.armStartedWithBlockExpr = Boolean(nextTok && (
            nextTok.value === '{' || (nextTok.type === 'ident' && ARM_BLOCK_HEAD_KW.has(nextTok.value))
          ));
          frame.armFlags = {
            isTest: pending.isTest,
            isCfgNotFallback: pending.isCfgNotFallback,
            isAllowUnreachableArm: pending.isAllowUnreachablePatterns
              || (frame.isAllowUnreachableMatch && frame.armPatternIsWildcard && frame.armPatternCount === 1),
          };
          pending = emptyPending();
          continue;
        }
        if (tok.value === ',') { resetMatchArm(frame); clearPending(); continue; }
        frame.armPatternCount += 1;
        frame.armPatternIsWildcard = frame.armPatternCount === 1 && tok.type === 'ident' && tok.value.startsWith('_');
        continue;
      }
      if (tok.value === ',') { resetMatchArm(frame); clearPending(); continue; }
    }

    if (tok.value === ';') { clearPending(); continue; }
    if (tok.value === ',') {
      if (!inWhereClause && !HEADER_KW_KEEP_COMMA.has(itemHeaderKind)) clearPending();
      continue;
    }

    const prevPunct = tokens[i - 1]?.value;
    const isMemberOrPathTail = prevPunct === '.' || prevPunct === '::';
    if (tok.type === 'ident' && !isMemberOrPathTail) {
      if (tok.value === 'match') {
        pendingMatch = true;
        pendingMatchAllowUnreachable = pending.isAllowUnreachablePatterns;
        pendingMatchHasScrutinee = false;
        continue;
      }
      if (pendingMatch) pendingMatchHasScrutinee = true;
      if (tok.value === 'where') { inWhereClause = true; continue; }
      if (HEADER_KW_KEEP_COMMA.has(tok.value) && !itemHeaderKind) itemHeaderKind = tok.value;
      if (tok.value === 'impl' && implTargetIsMock(tokens, i)) pendingMock = true;
      else if (tok.value === 'mod' && tokens[i + 1]?.type === 'ident'
        && MOCK_MOD_RE.test(tokens[i + 1].value) && tokens[i + 2]?.value === '{') pendingMock = true;
    } else if (pendingMatch) {
      pendingMatchHasScrutinee = true;
    }
  }

  const testScopeLines = new Uint8Array(lineCount);
  for (let l = 0; l < lineCount; l += 1) {
    if (hasTestCode[l] && !hasNonTestCode[l]) testScopeLines[l] = 1;
  }

  const result = { testScopeLines, unimplementedByPos };
  analysisCache = { content, result };
  return result;
}

/** Per-line Rust test-scope flags (`Uint8Array`) for universal-checker.js. */
function rustTestScopeLines(content) {
  return analyzeRustFile(content).testScopeLines;
}

/**
 * Exempt hook for `rust:unimplemented`: returns true iff the `unimplemented!(`
 * at `(index, m.index)` is NOT real executable code (inside raw/multi-line string
 * or nested block comment), or is an unsupported-feature message,
 * `#[allow(unreachable_patterns)]` arm, or `#[cfg(not(<feature/platform>))]` stub.
 */
function isRustUnimplementedExempt(line, lines, index, m, content) {
  if (typeof content !== 'string' || !m) return false;
  const { unimplementedByPos } = analyzeRustFile(content);
  const info = unimplementedByPos.get(`${index}:${m.index}`);
  if (!info) return true;
  return info.inQuoteMacro || info.unsupportedMessage || info.inAllowUnreachablePattern || info.inCfgNotFallback;
}

/**
 * Downgrade hook for `rust:unimplemented`: drops `error` -> `warning` for Cargo
 * `examples/`, mock files, and lines whose every non-exempt `unimplemented!(`
 * sits inside a `Mock*`/`Fake*`/`Dummy*` struct `impl` or `mod mock(s)` scope.
 */
function rustUnimplementedDowngrade(line, content, ctx) {
  const rel = String((ctx && ctx.relPath) || '').replace(/\\/g, '/');
  if (RUST_EXAMPLE_PATH_RE.test(rel)) return 'Cargo example target — not shipped library/binary code';
  if (RUST_MOCK_PATH_RE.test(rel)) return 'mock/test-double module — not shipped production implementation';
  if (typeof content !== 'string' || !ctx) return null;
  const { unimplementedByPos } = analyzeRustFile(content);
  const matches = codeMatches(ctx, /\bunimplemented!\s*\(/g);
  if (matches.length === 0) return null;
  let sawMock = false;
  for (const { index: col } of matches) {
    const info = unimplementedByPos.get(`${ctx.index}:${col}`);
    if (!info || info.unsupportedMessage || info.inAllowUnreachablePattern || info.inCfgNotFallback) continue;
    if (!info.inMockScope) return null;
    sawMock = true;
  }
  return sawMock ? 'mock/test-double struct impl — not shipped production implementation' : null;
}

module.exports = {
  analyzeRustFile,
  rustTestScopeLines,
  isRustUnimplementedExempt,
  rustUnimplementedDowngrade,
  isUnsupportedFeatureMessage,
};
