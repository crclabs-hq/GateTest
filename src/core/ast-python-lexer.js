'use strict';

/**
 * Zero-Dependency Linear-Time Python 3 Lexical Tokenizer (`ast-python-lexer.js`).
 * Explicit state machine (`mode = 'code' | 'string' | 'comment'`) in O(n) time.
 */

const VALID_PREFIXES = new Set(['r', 'u', 'f', 'b', 'rf', 'fr', 'rb', 'br']);
const THREE_CHAR_OPS = new Set(['//=', '**=', '>>=', '<<=', '...']);
const TWO_CHAR_OPS = new Set([
  '==', '!=', '<=', '>=', '//', '**', '+=', '-=', '*=', '/=', '%=',
  '&=', '|=', '^=', ':=', '->', '<<', '>>',
]);

function isIdentStart(ch) {
  return Boolean(ch) && ((ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || ch === '_' || ch.charCodeAt(0) >= 0x80);
}
function isIdentPart(ch) { return isIdentStart(ch) || (ch >= '0' && ch <= '9'); }
function isDigit(ch) { return ch >= '0' && ch <= '9'; }
function isNumPart(ch) {
  return isDigit(ch) || ch === '_' || ch === '.'
    || (ch >= 'a' && ch <= 'f') || (ch >= 'A' && ch <= 'F')
    || ch === 'x' || ch === 'X' || ch === 'o' || ch === 'O' || ch === 'j' || ch === 'J';
}

function cleanFStringExpr(raw) {
  let depth = 0;
  let scanState = 'expr';
  let cutAt = raw.length;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (scanState === 'squote' || scanState === 'dquote') {
      if (ch === '\\') { i += 1; continue; }
      if ((scanState === 'squote' && ch === "'") || (scanState === 'dquote' && ch === '"')) scanState = 'expr';
      continue;
    }
    if (ch === "'") { scanState = 'squote'; continue; }
    if (ch === '"') { scanState = 'dquote'; continue; }
    if (ch === '(' || ch === '[' || ch === '{') { depth += 1; continue; }
    if (ch === ')' || ch === ']' || ch === '}') { if (depth > 0) depth -= 1; continue; }
    if (depth === 0 && (ch === ':' || (ch === '!' && (raw[i + 1] === 'r' || raw[i + 1] === 's' || raw[i + 1] === 'a')))) {
      cutAt = i;
      break;
    }
  }
  let out = raw.slice(0, cutAt).trim();
  if (out.endsWith('=') && !/[=!<>]=$/.test(out)) out = out.slice(0, -1).trim();
  return out;
}

function extractFStringInterpolations(body) {
  const exprs = [];
  let i = 0;
  let scanState = 'text';
  let braceDepth = 0;
  let exprStart = 0;
  while (i < body.length) {
    const ch = body[i];
    if (scanState === 'text') {
      if (ch === '{') {
        if (body[i + 1] === '{') { i += 2; continue; }
        scanState = 'expr';
        braceDepth = 1;
        exprStart = i + 1;
      } else if (ch === '}' && body[i + 1] === '}') { i += 2; continue; }
      i += 1;
      continue;
    }
    if (scanState === 'squote' || scanState === 'dquote') {
      if (ch === '\\') { i += 2; continue; }
      if ((scanState === 'squote' && ch === "'") || (scanState === 'dquote' && ch === '"')) scanState = 'expr';
      i += 1;
      continue;
    }
    if (ch === "'") scanState = 'squote';
    else if (ch === '"') scanState = 'dquote';
    else if (ch === '{') braceDepth += 1;
    else if (ch === '}') {
      braceDepth -= 1;
      if (braceDepth === 0) {
        const cleaned = cleanFStringExpr(body.slice(exprStart, i));
        if (cleaned) exprs.push(cleaned);
        scanState = 'text';
      }
    }
    i += 1;
  }
  return exprs;
}

function tokenizePython(source) {
  const src = String(source || '');
  const len = src.length;
  const tokens = [];
  let i = 0;
  let line = 1;
  let mode = 'code';
  let bracketDepth = 0;
  let atLineStart = true;
  let currentIndent = 0;
  let lineHasTokens = false;

  let strDelim = '';
  let strPrefix = '';
  let strIsF = false;
  let strIsTriple = false;
  let strStartLine = 1;
  let strBodyStart = 0;

  const pushToken = (tok) => {
    if (!lineHasTokens) { lineHasTokens = true; tok.indent = currentIndent; }
    tokens.push(tok);
  };

  const emitString = (endIdx) => {
    const val = src.slice(strBodyStart, endIdx);
    pushToken({
      type: 'string', value: val, prefix: strPrefix, triple: strIsTriple,
      line: strStartLine, interpolations: strIsF ? extractFStringInterpolations(val) : [],
    });
  };

  while (i < len) {
    if (mode === 'comment') {
      const nl = src.indexOf('\n', i);
      if (nl < 0) break;
      i = nl;
      mode = 'code';
      continue;
    }
    if (mode === 'string') {
      const ch = src[i];
      if (ch === '\\' && i + 1 < len) { if (src[i + 1] === '\n') line += 1; i += 2; continue; }
      if (strIsTriple && ch === strDelim[0] && src[i + 1] === strDelim[0] && src[i + 2] === strDelim[0]) {
        emitString(i); i += 3; mode = 'code'; continue;
      }
      if (!strIsTriple && ch === strDelim) { emitString(i); i += 1; mode = 'code'; continue; }
      if (ch === '\n') line += 1;
      i += 1;
      continue;
    }

    const ch = src[i];
    const next = i + 1 < len ? src[i + 1] : '';
    if (ch === '\r') { i += 1; continue; }
    if (ch === '\n') {
      if (bracketDepth === 0) {
        if (lineHasTokens) { tokens.push({ type: 'newline', value: '\n', line }); lineHasTokens = false; }
        atLineStart = true;
        currentIndent = 0;
      }
      line += 1;
      i += 1;
      continue;
    }
    if (ch === ' ' || ch === '\t') {
      if (atLineStart && bracketDepth === 0) currentIndent += ch === '\t' ? 4 : 1;
      i += 1;
      continue;
    }
    if (ch === '\\' && (next === '\n' || (next === '\r' && src[i + 2] === '\n'))) {
      i += next === '\r' ? 3 : 2;
      line += 1;
      continue;
    }
    if (ch === '#') { mode = 'comment'; i += 1; continue; }
    atLineStart = false;

    let prefixLen = -1;
    if (ch === "'" || ch === '"') prefixLen = 0;
    else if ((next === "'" || next === '"') && VALID_PREFIXES.has(ch.toLowerCase())) prefixLen = 1;
    else if (i + 2 < len && (src[i + 2] === "'" || src[i + 2] === '"') && VALID_PREFIXES.has((ch + next).toLowerCase())) prefixLen = 2;

    if (prefixLen >= 0) {
      const qIdx = i + prefixLen;
      const qChar = src[qIdx];
      strPrefix = src.slice(i, qIdx).toLowerCase();
      strIsF = strPrefix.includes('f');
      strStartLine = line;
      strIsTriple = src[qIdx + 1] === qChar && src[qIdx + 2] === qChar;
      strDelim = strIsTriple ? qChar + qChar + qChar : qChar;
      strBodyStart = qIdx + (strIsTriple ? 3 : 1);
      i = strBodyStart;
      mode = 'string';
      continue;
    }
    if (isDigit(ch)) {
      const start = i;
      while (i < len && isNumPart(src[i])) i += 1;
      pushToken({ type: 'number', value: src.slice(start, i), line });
      continue;
    }
    if (isIdentStart(ch)) {
      const start = i;
      while (i < len && isIdentPart(src[i])) i += 1;
      pushToken({ type: 'ident', value: src.slice(start, i), line });
      continue;
    }
    if (ch === '(' || ch === '[' || ch === '{') { bracketDepth += 1; pushToken({ type: 'punct', value: ch, line }); i += 1; continue; }
    if (ch === ')' || ch === ']' || ch === '}') { if (bracketDepth > 0) bracketDepth -= 1; pushToken({ type: 'punct', value: ch, line }); i += 1; continue; }
    const three = i + 2 < len ? ch + next + src[i + 2] : '';
    if (THREE_CHAR_OPS.has(three)) { pushToken({ type: 'op', value: three, line }); i += 3; continue; }
    const two = ch + next;
    if (TWO_CHAR_OPS.has(two)) { pushToken({ type: 'op', value: two, line }); i += 2; continue; }
    pushToken({ type: 'punct', value: ch, line });
    i += 1;
  }

  if (mode === 'string') emitString(len);
  return tokens;
}

function splitLogicalLines(tokens) {
  const lines = [];
  let cur = [];
  let indent = 0;
  let startLine = 1;
  let depth = 0;
  let lineIndent = 0;
  let fresh = true;
  const flush = () => { if (cur.length > 0) { lines.push({ indent, line: startLine, tokens: cur }); cur = []; } };

  for (let i = 0; i < tokens.length; i += 1) {
    const t = tokens[i];
    if (t.type === 'newline') { flush(); depth = 0; fresh = true; continue; }
    if (cur.length === 0) {
      // A statement after `;` shares the physical line, so it keeps that line's indent: a 0 would close the
      // enclosing def and drop every tainted name (found on DSVW, where the sink follows a `;`).
      if (fresh) { lineIndent = typeof t.indent === 'number' ? t.indent : 0; fresh = false; }
      indent = lineIndent; startLine = t.line;
    }
    if (t.value === '(' || t.value === '[' || t.value === '{') depth += 1;
    else if ((t.value === ')' || t.value === ']' || t.value === '}') && depth > 0) depth -= 1;
    if (t.value === ';' && depth === 0) { flush(); continue; }
    cur.push(t);
  }
  flush();
  return lines;
}

module.exports = { tokenizePython, splitLogicalLines, extractFStringInterpolations };
