'use strict';

/**
 * Deterministic Linear-Time O(n) Rust Lexical Tokenizer (`rust-ast-lexer.js`).
 *
 * Strips and tracks `//` line comments and arbitrarily nested block comments,
 * decodes normal/byte/C strings with `\"` escapes, raw strings `r#"..."#`,
 * char literals `'a'` without confusing Rust lifetimes `'a` / `'static`,
 * raw identifiers `r#match`, and brace/paren nesting + `unsafe { ... }` depth.
 */

const TWO_CHAR_PUNCT = new Set([
  '::', '->', '=>', '..', '==', '!=', '<=', '>=', '&&', '||', '<<', '>>',
  '+=', '-=', '*=', '/=', '%=',
]);

function isIdentStart(ch) {
  return Boolean(ch) && (
    (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z')
    || ch === '_' || ch.charCodeAt(0) >= 0x80
  );
}

function isIdentPart(ch) {
  return isIdentStart(ch) || (ch >= '0' && ch <= '9');
}

function isDigit(ch) {
  return ch >= '0' && ch <= '9';
}

function matchRawStringStart(src, i) {
  let pos = -1;
  if ((src[i] === 'b' || src[i] === 'c') && src[i + 1] === 'r') pos = i + 2;
  else if (src[i] === 'r') pos = i + 1;
  else return null;
  let hashes = 0;
  while (src[pos] === '#') { hashes += 1; pos += 1; }
  return src[pos] === '"' ? { hashes, quoteIdx: pos } : null;
}

function tokenizeRust(source) {
  const src = String(source || '');
  const len = src.length;
  const tokens = [];
  const comments = [];
  let i = 0;
  let line = 1;
  let lineStart = 0;
  let braceDepth = 0;
  let parenDepth = 0;
  const unsafeStack = [];

  const push = (tok) => {
    tok.braceDepth = braceDepth;
    tok.parenDepth = parenDepth;
    tok.unsafeDepth = unsafeStack.length;
    tokens.push(tok);
  };

  while (i < len) {
    const ch = src[i];
    if (ch === '\n') { line += 1; lineStart = i + 1; i += 1; continue; }
    if (ch === ' ' || ch === '\t' || ch === '\r') { i += 1; continue; }

    // Line comment `// ...`
    if (ch === '/' && src[i + 1] === '/') {
      const start = i + 2;
      i += 2;
      while (i < len && src[i] !== '\n') i += 1;
      comments.push({ type: 'line', value: src.slice(start, i), line, endLine: line });
      continue;
    }

    // Nested block comment `/* ... /* ... */ ... */`
    if (ch === '/' && src[i + 1] === '*') {
      const startLine = line;
      const start = i + 2;
      let depth = 1;
      i += 2;
      while (i < len && depth > 0) {
        if (src[i] === '/' && src[i + 1] === '*') { depth += 1; i += 2; }
        else if (src[i] === '*' && src[i + 1] === '/') { depth -= 1; i += 2; }
        else { if (src[i] === '\n') { line += 1; lineStart = i + 1; } i += 1; }
      }
      const end = depth === 0 ? i - 2 : i;
      comments.push({ type: 'block', value: src.slice(start, end), line: startLine, endLine: line });
      continue;
    }

    // Raw string `r"..."`, `r#"..."#`, `br#"..."#`, `cr#"..."#`
    const rawInfo = (ch === 'r' || ch === 'b' || ch === 'c') ? matchRawStringStart(src, i) : null;
    if (rawInfo) {
      const startLine = line;
      const startCol = i - lineStart;
      const bodyStart = rawInfo.quoteIdx + 1;
      let bodyEnd = len;
      i = bodyStart;
      while (i < len) {
        if (src[i] === '\n') { line += 1; lineStart = i + 1; i += 1; }
        else if (src[i] === '"') {
          let m = 0;
          while (m < rawInfo.hashes && src[i + 1 + m] === '#') m += 1;
          if (m === rawInfo.hashes) { bodyEnd = i; i += 1 + rawInfo.hashes; break; }
          i += 1 + m;
        } else i += 1;
      }
      push({ type: 'string', value: src.slice(bodyStart, bodyEnd), raw: true, line: startLine, col: startCol });
      continue;
    }

    // Normal, byte, or C string `"..."`, `b"..."`, `c"..."`
    if (ch === '"' || ((ch === 'b' || ch === 'c') && src[i + 1] === '"')) {
      const startLine = line;
      const startCol = i - lineStart;
      i += ch === '"' ? 1 : 2;
      const bodyStart = i;
      while (i < len && src[i] !== '"') {
        if (src[i] === '\\' && i + 1 < len) {
          if (src[i + 1] === '\n') { line += 1; lineStart = i + 2; }
          else if (src[i + 1] === '\r' && src[i + 2] === '\n') { line += 1; lineStart = i + 3; i += 3; continue; }
          i += 2;
        } else {
          if (src[i] === '\n') { line += 1; lineStart = i + 1; }
          i += 1;
        }
      }
      push({ type: 'string', value: src.slice(bodyStart, i), raw: false, line: startLine, col: startCol });
      if (i < len && src[i] === '"') i += 1;
      continue;
    }

    // Byte char literal `b'x'`
    if (ch === 'b' && src[i + 1] === "'") {
      const col = i - lineStart;
      let end = i + (src[i + 2] === '\\' ? 4 : 3);
      while (end < len && end < i + 12 && src[end] !== "'" && src[end] !== '\n') end += 1;
      if (src[end] === "'") {
        push({ type: 'char', value: src.slice(i + 2, end), line, col });
        i = end + 1;
        continue;
      }
    }

    // Char literal `'a'` / `'\n'` vs Rust lifetime `'a` / `'static` / `'_`
    if (ch === "'") {
      const col = i - lineStart;
      if (src[i + 1] === '\\') {
        let end = i + 3;
        while (end < len && end < i + 16 && src[end] !== "'" && src[end] !== '\n') end += 1;
        if (src[end] === "'") {
          push({ type: 'char', value: src.slice(i + 1, end), line, col });
          i = end + 1;
          continue;
        }
      } else if (i + 2 < len && src[i + 1] !== "'" && src[i + 1] !== '\n') {
        const step = src.codePointAt(i + 1) > 0xFFFF ? 2 : 1;
        if (src[i + 1 + step] === "'") {
          push({ type: 'char', value: src.slice(i + 1, i + 1 + step), line, col });
          i += 2 + step;
          continue;
        }
      }
      if (isIdentStart(src[i + 1])) {
        const start = i;
        i += 2;
        while (i < len && isIdentPart(src[i])) i += 1;
        push({ type: 'lifetime', value: src.slice(start, i), line, col });
        continue;
      }
      push({ type: 'punct', value: "'", line, col });
      i += 1;
      continue;
    }

    // Raw identifier `r#ident`
    if (ch === 'r' && src[i + 1] === '#' && isIdentStart(src[i + 2])) {
      const col = i - lineStart;
      const start = i + 2;
      i += 3;
      while (i < len && isIdentPart(src[i])) i += 1;
      push({ type: 'ident', value: src.slice(start, i), line, col });
      continue;
    }

    if (isIdentStart(ch)) {
      const start = i;
      const col = start - lineStart;
      while (i < len && isIdentPart(src[i])) i += 1;
      push({ type: 'ident', value: src.slice(start, i), line, col });
      continue;
    }

    if (isDigit(ch)) {
      const start = i;
      const col = start - lineStart;
      while (i < len && (isIdentPart(src[i]) || (src[i] === '.' && isDigit(src[i + 1])))) i += 1;
      push({ type: 'number', value: src.slice(start, i), line, col });
      continue;
    }

    if (ch === '{') {
      const col = i - lineStart;
      const prev = tokens[tokens.length - 1];
      const opensUnsafe = Boolean(prev && prev.type === 'ident' && prev.value === 'unsafe');
      braceDepth += 1;
      if (opensUnsafe) unsafeStack.push(braceDepth);
      push(opensUnsafe
        ? { type: 'punct', value: '{', line, col, opensUnsafe: true, unsafeLine: prev.line }
        : { type: 'punct', value: '{', line, col });
      i += 1;
      continue;
    }

    if (ch === '}') {
      const col = i - lineStart;
      if (unsafeStack[unsafeStack.length - 1] === braceDepth) unsafeStack.pop();
      if (braceDepth > 0) braceDepth -= 1;
      push({ type: 'punct', value: '}', line, col });
      i += 1;
      continue;
    }

    if (ch === '(' || ch === ')') {
      const col = i - lineStart;
      if (ch === '(') parenDepth += 1;
      else if (parenDepth > 0) parenDepth -= 1;
      push({ type: 'punct', value: ch, line, col });
      i += 1;
      continue;
    }

    const col = i - lineStart;
    const three = src.slice(i, i + 3);
    if (three === '..=' || three === '<<=' || three === '>>=') {
      push({ type: 'punct', value: three, line, col });
      i += 3;
      continue;
    }
    const two = src.slice(i, i + 2);
    if (TWO_CHAR_PUNCT.has(two)) {
      push({ type: 'punct', value: two, line, col });
      i += 2;
      continue;
    }

    push({ type: 'punct', value: ch, line, col });
    i += 1;
  }

  return { tokens, comments };
}

function findMatchingDelim(tokens, openIdx, openVal, closeVal) {
  let depth = 0;
  for (let i = openIdx; i < tokens.length; i += 1) {
    if (tokens[i].value === openVal) depth += 1;
    else if (tokens[i].value === closeVal && (depth -= 1) === 0) return i;
  }
  return tokens.length - 1;
}

function skipTurbofish(tokens, idx) {
  if (!tokens[idx] || tokens[idx].value !== '::' || !tokens[idx + 1] || tokens[idx + 1].value !== '<') return idx;
  let depth = 0;
  for (let i = idx + 1; i < tokens.length; i += 1) {
    if (tokens[i].value === '<') depth += 1;
    else if (tokens[i].value === '>' && (depth -= 1) === 0) return i + 1;
    else if (tokens[i].value === ';' || tokens[i].value === '{') return idx;
  }
  return idx;
}

function splitTopLevelArgs(tokens, startIdx, endIdx) {
  const args = [];
  let cur = [];
  let depth = 0;
  for (let i = startIdx; i < endIdx; i += 1) {
    const v = tokens[i].value;
    if (v === '(' || v === '[' || v === '{') depth += 1;
    else if ((v === ')' || v === ']' || v === '}') && depth > 0) depth -= 1;
    if (v === ',' && depth === 0) { args.push(cur); cur = []; }
    else cur.push(tokens[i]);
  }
  if (cur.length > 0) args.push(cur);
  return args;
}

function stripRefWrapper(argTokens) {
  let s = 0;
  let e = argTokens.length;
  while (s < e && (argTokens[s].value === '&' || argTokens[s].value === '*' || argTokens[s].value === 'mut')) s += 1;
  while (e - s >= 2 && argTokens[s].value === '(' && argTokens[e - 1].value === ')') { s += 1; e -= 1; }
  return argTokens.slice(s, e);
}

const MASK_NON_NL_RE = /[^\n\r]/g;
const maskSpan = (s) => (s.indexOf('\n') < 0 && s.indexOf('\r') < 0 ? ' '.repeat(s.length) : s.replace(MASK_NON_NL_RE, ' '));

/**
 * Offset-preserving Rust source masker (blanks comments including nested
 * block comments, normal/raw/byte/C string interiors, and char literal
 * interiors while preserving lifetimes `'a`, raw identifiers, and newlines).
 */
function maskRustSource(source) {
  const src = String(source || '');
  const len = src.length;
  const parts = [];
  let copyFrom = 0;
  const emitCode = (end) => { if (end > copyFrom) parts.push(src.slice(copyFrom, end)); copyFrom = end; };
  const emitMask = (from, to) => { emitCode(from); if (to > from) parts.push(maskSpan(src.slice(from, to))); copyFrom = to; };
  let i = 0;
  while (i < len) {
    const ch = src[i];
    if (ch === '/' && src[i + 1] === '/') {
      let j = src.indexOf('\n', i + 2);
      if (j === -1) j = len;
      emitMask(i, j);
      i = j;
      continue;
    }
    if (ch === '/' && src[i + 1] === '*') {
      let depth = 1;
      let j = i + 2;
      while (j < len && depth > 0) {
        if (src[j] === '/' && src[j + 1] === '*') { depth += 1; j += 2; }
        else if (src[j] === '*' && src[j + 1] === '/') { depth -= 1; j += 2; }
        else j += 1;
      }
      emitMask(i, j);
      i = j;
      continue;
    }
    const rawInfo = (ch === 'r' || ch === 'b' || ch === 'c') ? matchRawStringStart(src, i) : null;
    if (rawInfo) {
      const bodyStart = rawInfo.quoteIdx + 1;
      let j = bodyStart;
      let bodyEnd = len;
      while (j < len) {
        if (src[j] === '"') {
          let m = 0;
          while (m < rawInfo.hashes && src[j + 1 + m] === '#') m += 1;
          if (m === rawInfo.hashes) { bodyEnd = j; j += 1 + rawInfo.hashes; break; }
          j += 1 + m;
        } else j += 1;
      }
      emitMask(bodyStart, bodyEnd);
      i = j;
      continue;
    }
    if (ch === '"' || ((ch === 'b' || ch === 'c') && src[i + 1] === '"')) {
      const bodyStart = i + (ch === '"' ? 1 : 2);
      let j = bodyStart;
      while (j < len && src[j] !== '"') j += (src[j] === '\\' && j + 1 < len) ? 2 : 1;
      emitMask(bodyStart, j);
      i = j < len ? j + 1 : len;
      continue;
    }
    if (ch === 'b' && src[i + 1] === "'") {
      let end = i + (src[i + 2] === '\\' ? 4 : 3);
      while (end < len && end < i + 12 && src[end] !== "'" && src[end] !== '\n') end += 1;
      if (src[end] === "'") { emitMask(i + 2, end); i = end + 1; continue; }
    }
    if (ch === "'") {
      if (src[i + 1] === '\\') {
        let end = i + 3;
        while (end < len && end < i + 16 && src[end] !== "'" && src[end] !== '\n') end += 1;
        if (src[end] === "'") { emitMask(i + 1, end); i = end + 1; continue; }
      } else if (i + 2 < len && src[i + 1] !== "'" && src[i + 1] !== '\n') {
        const step = src.codePointAt(i + 1) > 0xFFFF ? 2 : 1;
        if (src[i + 1 + step] === "'") { emitMask(i + 1, i + 1 + step); i += 2 + step; continue; }
      }
      if (isIdentStart(src[i + 1])) { i += 2; while (i < len && isIdentPart(src[i])) i += 1; continue; }
    }
    i += 1;
  }
  emitCode(len);
  return parts.join('');
}

module.exports = {
  tokenizeRust,
  maskRustSource,
  findMatchingDelim,
  skipTurbofish,
  splitTopLevelArgs,
  stripRefWrapper,
};
