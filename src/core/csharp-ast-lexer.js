'use strict';

/**
 * Deterministic Linear-Time C# Lexical Analyzer (`csharp-ast-lexer.js`).
 * Single-pass O(n) iterative tokenizer (zero recursion, zero external deps):
 * comments (`//`, `/*...* /`), `#` preprocessor lines, `"..."`, `@"..."`,
 * interpolated `$"..."` / `$@"..."` / `@$"..."`, raw `"""..."""`, char
 * literals, exact 1-based line numbers, and brace/paren depth.
 */

const THREE_OPS = new Set(['??=', '<<=', '>>=', '>>>']);
const TWO_OPS = new Set([
  '=>', '??', '?.', '?[', '==', '!=', '<=', '>=', '&&', '||',
  '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=', '++', '--',
  '<<', '>>', '::', '..', '->',
]);
const TYPE_KEYWORDS = new Set(['class', 'struct', 'record', 'interface', 'enum']);
const CONTROL_KEYWORDS = new Set([
  'if', 'else', 'for', 'foreach', 'while', 'do', 'switch',
  'try', 'catch', 'finally', 'using', 'lock', 'checked', 'unchecked', 'unsafe', 'fixed',
]);

const isIdentStart = (c) => (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c >= 0x80;
const isDigit = (c) => c >= 48 && c <= 57;
const isIdentPart = (c) => isIdentStart(c) || isDigit(c);
const isHexDigit = (c) => isDigit(c) || (c >= 65 && c <= 70) || (c >= 97 && c <= 102);

function stripFormatSpecifier(raw) {
  let depth = 0;
  let state = 'code';
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (state === 'dquote' || state === 'squote') {
      if (ch === '\\') { i += 1; continue; }
      if ((state === 'dquote' && ch === '"') || (state === 'squote' && ch === "'")) state = 'code';
      continue;
    }
    if (state === 'vquote') {
      if (ch === '"') { if (raw[i + 1] === '"') { i += 1; continue; } state = 'code'; }
      continue;
    }
    if (ch === '@' && raw[i + 1] === '"') { state = 'vquote'; i += 1; continue; }
    if (ch === '"') { state = 'dquote'; continue; }
    if (ch === "'") { state = 'squote'; continue; }
    if (ch === '(' || ch === '[' || ch === '{') { depth += 1; continue; }
    if (ch === ')' || ch === ']' || ch === '}') { if (depth > 0) depth -= 1; continue; }
    if (depth === 0 && (ch === ':' || ch === ',')) return raw.slice(0, i).trim();
  }
  return raw.trim();
}

function scanInterpolatedString(src, startIdx, verbatim, startLine) {
  const len = src.length;
  let i = startIdx;
  let line = startLine;
  const interpolations = [];
  const stack = [{ kind: 'str', verbatim }];
  let topExprStart = -1;

  while (i < len && stack.length > 0) {
    const frame = stack[stack.length - 1];
    const ch = src[i];
    if (frame.kind === 'str') {
      if (!frame.verbatim && ch === '\\' && i + 1 < len) { if (src[i + 1] === '\n') line += 1; i += 2; continue; }
      if (frame.verbatim && ch === '"' && src[i + 1] === '"') { i += 2; continue; }
      if (ch === '"') {
        stack.pop();
        if (stack.length === 0) return { value: src.slice(startIdx, i), interpolations, next: i + 1, line };
        i += 1; continue;
      }
      if (!frame.verbatim && ch === '\n') return { value: src.slice(startIdx, i), interpolations, next: i, line };
      if (ch === '{') {
        if (src[i + 1] === '{') { i += 2; continue; }
        if (stack.length === 1) topExprStart = i + 1;
        stack.push({ kind: 'expr', depth: 1 });
        i += 1; continue;
      }
      if (ch === '}' && src[i + 1] === '}') { i += 2; continue; }
      if (ch === '\n') line += 1;
      i += 1; continue;
    }
    if (frame.kind === 'plain-str') {
      if (!frame.verbatim && ch === '\\' && i + 1 < len) { if (src[i + 1] === '\n') line += 1; i += 2; continue; }
      if (frame.verbatim && ch === '"' && src[i + 1] === '"') { i += 2; continue; }
      if (ch === '"' || (!frame.verbatim && ch === '\n')) { stack.pop(); if (ch === '"') i += 1; continue; }
      if (ch === '\n') line += 1;
      i += 1; continue;
    }
    if (frame.kind === 'char') {
      if (ch === '\\' && i + 1 < len) { i += 2; continue; }
      if (ch === "'" || ch === '\n') { stack.pop(); if (ch === "'") i += 1; continue; }
      i += 1; continue;
    }
    const next = src[i + 1] || '';
    const next2 = src[i + 2] || '';
    if ((ch === '$' && next === '@' && next2 === '"') || (ch === '@' && next === '$' && next2 === '"')) {
      stack.push({ kind: 'str', verbatim: true }); i += 3; continue;
    }
    if (ch === '$' && next === '"') { stack.push({ kind: 'str', verbatim: false }); i += 2; continue; }
    if (ch === '@' && next === '"') { stack.push({ kind: 'plain-str', verbatim: true }); i += 2; continue; }
    if (ch === '"') { stack.push({ kind: 'plain-str', verbatim: false }); i += 1; continue; }
    if (ch === "'") { stack.push({ kind: 'char' }); i += 1; continue; }
    if (ch === '{') { frame.depth += 1; i += 1; continue; }
    if (ch === '}') {
      frame.depth -= 1;
      if (frame.depth === 0) {
        stack.pop();
        if (stack.length === 1 && topExprStart >= 0) {
          const cleaned = stripFormatSpecifier(src.slice(topExprStart, i));
          if (cleaned) interpolations.push(cleaned);
          topExprStart = -1;
        }
      }
      i += 1; continue;
    }
    if (ch === '\n') line += 1;
    i += 1;
  }
  return { value: src.slice(startIdx, len), interpolations, next: len, line };
}

function extractRawInterpolations(body, dollarCount) {
  if (dollarCount <= 0) return [];
  const out = [];
  let i = 0;
  while (i < body.length) {
    if (body[i] !== '{') { i += 1; continue; }
    let openRun = 0;
    while (i + openRun < body.length && body[i + openRun] === '{') openRun += 1;
    if (openRun < dollarCount || openRun >= dollarCount * 2) { i += openRun; continue; }
    const exprStart = i + dollarCount;
    let j = exprStart;
    let closeIdx = -1;
    while (j < body.length) {
      if (body[j] === '}') {
        let closeRun = 0;
        while (j + closeRun < body.length && body[j + closeRun] === '}') closeRun += 1;
        if (closeRun >= dollarCount) { closeIdx = j; j += dollarCount; break; }
        j += closeRun; continue;
      }
      j += 1;
    }
    if (closeIdx < 0) break;
    const cleaned = stripFormatSpecifier(body.slice(exprStart, closeIdx));
    if (cleaned) out.push(cleaned);
    i = j;
  }
  return out;
}

function scanRawString(src, startIdx, quoteCount, dollarCount, startLine) {
  const len = src.length;
  let i = startIdx;
  let line = startLine;
  while (i < len) {
    if (src[i] === '\n') { line += 1; i += 1; continue; }
    if (src[i] === '"') {
      let run = 0;
      while (i + run < len && src[i + run] === '"') run += 1;
      if (run >= quoteCount) {
        const value = src.slice(startIdx, i + (run - quoteCount));
        return { value, interpolations: extractRawInterpolations(value, dollarCount), next: i + run, line };
      }
      i += run; continue;
    }
    i += 1;
  }
  const value = src.slice(startIdx, len);
  return { value, interpolations: extractRawInterpolations(value, dollarCount), next: len, line };
}

function tokenizeCSharp(source) {
  const src = typeof source === 'string' ? source : '';
  const len = src.length;
  const tokens = [];
  let i = 0;
  let line = 1;
  let braceDepth = 0;
  let parenDepth = 0;
  let atLineStart = true;

  const pushTok = (type, value, tokLine, extra) => {
    const tok = { type, value, line: tokLine, braceDepth, parenDepth };
    if (extra) Object.assign(tok, extra);
    tokens.push(tok);
  };

  while (i < len) {
    const code = src.charCodeAt(i);
    if (code === 32 || code === 9 || code === 13) { i += 1; continue; }
    if (code === 10) { line += 1; atLineStart = true; i += 1; continue; }
    if (code === 35 && atLineStart) { const nl = src.indexOf('\n', i + 1); if (nl < 0) break; i = nl; continue; }
    if (code === 47 && i + 1 < len && src.charCodeAt(i + 1) === 47) {
      const nl = src.indexOf('\n', i + 2); if (nl < 0) break; i = nl; continue;
    }
    if (code === 47 && i + 1 < len && src.charCodeAt(i + 1) === 42) {
      i += 2;
      while (i < len) {
        if (src.charCodeAt(i) === 10) { line += 1; atLineStart = true; }
        if (src.charCodeAt(i) === 42 && i + 1 < len && src.charCodeAt(i + 1) === 47) { i += 2; break; }
        i += 1;
      }
      continue;
    }

    atLineStart = false;
    const ch = src[i];
    const next = i + 1 < len ? src[i + 1] : '';
    const next2 = i + 2 < len ? src[i + 2] : '';

    // Raw string literals: """...""" or $"""...""" / $$"""..."""
    if (ch === '$' || (ch === '"' && next === '"' && next2 === '"')) {
      let dCount = 0; let j = i;
      while (j < len && src[j] === '$') { dCount += 1; j += 1; }
      let qCount = 0;
      while (j + qCount < len && src[j + qCount] === '"') qCount += 1;
      if (qCount >= 3) {
        const res = scanRawString(src, j + qCount, qCount, dCount, line);
        pushTok('string', res.value, line, { raw: true, verbatim: false, interpolated: dCount > 0, interpolations: res.interpolations });
        line = res.line; i = res.next; continue;
      }
    }

    // Interpolated verbatim string: $@"..." or @$"..."
    if ((ch === '$' && next === '@' && next2 === '"') || (ch === '@' && next === '$' && next2 === '"')) {
      const startLine = line;
      const res = scanInterpolatedString(src, i + 3, true, startLine);
      pushTok('string', res.value, startLine, { raw: false, verbatim: true, interpolated: true, interpolations: res.interpolations });
      line = res.line; i = res.next; continue;
    }

    // Interpolated regular string: $"..."
    if (ch === '$' && next === '"') {
      const startLine = line;
      const res = scanInterpolatedString(src, i + 2, false, startLine);
      pushTok('string', res.value, startLine, { raw: false, verbatim: false, interpolated: true, interpolations: res.interpolations });
      line = res.line; i = res.next; continue;
    }

    // Verbatim string: @"..."
    if (ch === '@' && next === '"') {
      const startLine = line;
      const bodyStart = i + 2;
      i = bodyStart;
      while (i < len) {
        if (src[i] === '"') { if (i + 1 < len && src[i + 1] === '"') { i += 2; continue; } break; }
        if (src[i] === '\n') line += 1;
        i += 1;
      }
      pushTok('string', src.slice(bodyStart, i).replace(/""/g, '"'), startLine, { raw: false, verbatim: true, interpolated: false, interpolations: [] });
      if (i < len && src[i] === '"') i += 1;
      continue;
    }

    // Regular string: "..."
    if (ch === '"') {
      const startLine = line; const bodyStart = i + 1; i = bodyStart;
      while (i < len) {
        if (src[i] === '\\' && i + 1 < len) { i += 2; continue; }
        if (src[i] === '"' || src[i] === '\n') break;
        i += 1;
      }
      pushTok('string', src.slice(bodyStart, i), startLine, { raw: false, verbatim: false, interpolated: false, interpolations: [] });
      if (i < len && src[i] === '"') i += 1;
      continue;
    }

    // Char literal: '...'
    if (ch === "'") {
      const startLine = line; const bodyStart = i + 1; i = bodyStart;
      while (i < len) {
        if (src[i] === '\\' && i + 1 < len) { i += 2; continue; }
        if (src[i] === "'" || src[i] === '\n') break;
        i += 1;
      }
      pushTok('char', src.slice(bodyStart, i), startLine);
      if (i < len && src[i] === "'") i += 1;
      continue;
    }

    // Verbatim identifier (`@class`) or identifier
    if ((ch === '@' && i + 1 < len && isIdentStart(src.charCodeAt(i + 1))) || isIdentStart(code)) {
      const start = i;
      i += ch === '@' ? 2 : 1;
      while (i < len && isIdentPart(src.charCodeAt(i))) i += 1;
      pushTok('ident', src.slice(start, i), line);
      continue;
    }

    // Number literal
    if (isDigit(code) || (code === 46 && i + 1 < len && isDigit(src.charCodeAt(i + 1)))) {
      const start = i;
      if (ch === '0' && (next === 'x' || next === 'X' || next === 'b' || next === 'B')) {
        i += 2;
        while (i < len && (isHexDigit(src.charCodeAt(i)) || src[i] === '_')) i += 1;
      } else {
        while (i < len && (isDigit(src.charCodeAt(i)) || src[i] === '_')) i += 1;
        if (i < len && src[i] === '.' && i + 1 < len && isDigit(src.charCodeAt(i + 1))) {
          i += 1;
          while (i < len && (isDigit(src.charCodeAt(i)) || src[i] === '_')) i += 1;
        }
        if (i < len && (src[i] === 'e' || src[i] === 'E')) {
          i += 1;
          if (i < len && (src[i] === '+' || src[i] === '-')) i += 1;
          while (i < len && (isDigit(src.charCodeAt(i)) || src[i] === '_')) i += 1;
        }
      }
      while (i < len && /[fFdDmMuUlL]/.test(src[i])) i += 1;
      pushTok('number', src.slice(start, i), line);
      continue;
    }

    if (ch === '{') { pushTok('punct', '{', line); braceDepth += 1; i += 1; continue; }
    if (ch === '}') { if (braceDepth > 0) braceDepth -= 1; pushTok('punct', '}', line); i += 1; continue; }
    if (ch === '(') { pushTok('punct', '(', line); parenDepth += 1; i += 1; continue; }
    if (ch === ')') { if (parenDepth > 0) parenDepth -= 1; pushTok('punct', ')', line); i += 1; continue; }

    const three = i + 2 < len ? ch + next + next2 : '';
    if (THREE_OPS.has(three)) { pushTok('op', three, line); i += 3; continue; }
    const two = ch + next;
    if (TWO_OPS.has(two)) { pushTok('op', two, line); i += 2; continue; }
    pushTok('punct', ch, line);
    i += 1;
  }
  return tokens;
}

function buildPairMap(tokens) {
  const pairs = new Int32Array(tokens.length).fill(-1);
  const stack = [];
  const openFor = { ')': '(', ']': '[', '}': '{' };
  for (let i = 0; i < tokens.length; i += 1) {
    const v = tokens[i].value;
    if (v === '(' || v === '[' || v === '{') stack.push(i);
    else if (v === ')' || v === ']' || v === '}') {
      const want = openFor[v];
      while (stack.length > 0 && tokens[stack[stack.length - 1]].value !== want) stack.pop();
      if (stack.length > 0) { const open = stack.pop(); pairs[open] = i; pairs[i] = open; }
    }
  }
  return pairs;
}

function splitCallArgs(tokens, openParen, closeParen, pairs) {
  const args = [];
  let cur = [];
  for (let i = openParen + 1; i < closeParen;) {
    const t = tokens[i];
    if ((t.value === '(' || t.value === '[' || t.value === '{') && pairs[i] > i && pairs[i] < closeParen) {
      for (let k = i; k <= pairs[i]; k += 1) cur.push(tokens[k]);
      i = pairs[i] + 1; continue;
    }
    if (t.value === ',') { args.push(cur); cur = []; i += 1; continue; }
    cur.push(t); i += 1;
  }
  if (cur.length > 0) args.push(cur);
  return args;
}

function splitTopLevelPlus(exprTokens) {
  const parts = [];
  let cur = [];
  let depth = 0;
  for (let i = 0; i < exprTokens.length; i += 1) {
    const t = exprTokens[i];
    if (t.value === '(' || t.value === '[' || t.value === '{') depth += 1;
    else if ((t.value === ')' || t.value === ']' || t.value === '}') && depth > 0) depth -= 1;
    else if (t.value === '+' && depth === 0) { parts.push(cur); cur = []; continue; }
    cur.push(t);
  }
  if (cur.length > 0) parts.push(cur);
  return parts;
}

function evalConstantString(exprTokens, constStrings) {
  if (!exprTokens || exprTokens.length === 0) return null;
  let toks = exprTokens;
  while (toks.length >= 2 && toks[0].value === '(' && toks[toks.length - 1].value === ')') {
    let depth = 0; let wrapsAll = true;
    for (let i = 0; i < toks.length - 1; i += 1) {
      if (toks[i].value === '(') depth += 1; else if (toks[i].value === ')') depth -= 1;
      if (depth === 0) { wrapsAll = false; break; }
    }
    if (!wrapsAll) break;
    toks = toks.slice(1, -1);
  }
  if (toks.length === 1) {
    const t = toks[0];
    if (t.type === 'string' && (!t.interpolated || t.interpolations.length === 0)) return t.value;
    if (t.type === 'ident' && constStrings && constStrings.has(t.value)) return constStrings.get(t.value);
    return null;
  }
  const parts = splitTopLevelPlus(toks);
  if (parts.length < 2) return null;
  let out = '';
  for (const p of parts) { const val = evalConstantString(p, constStrings); if (val === null) return null; out += val; }
  return out;
}

function isPureConstantExpr(exprTokens, constStrings) {
  if (!exprTokens || exprTokens.length === 0) return true;
  if (evalConstantString(exprTokens, constStrings) !== null) return true;
  if (exprTokens.length === 1) {
    const t = exprTokens[0];
    return t.type === 'number' || t.type === 'char' || (t.type === 'ident' && (t.value === 'true' || t.value === 'false' || t.value === 'null'));
  }
  const parts = splitTopLevelPlus(exprTokens);
  return parts.length >= 2 && parts.every((p) => isPureConstantExpr(p, constStrings));
}

function classifyBrace(tokens, openIdx, parentKind) {
  for (let k = openIdx - 1; k >= 0 && tokens[k].value !== ';' && tokens[k].value !== '{' && tokens[k].value !== '}'; k -= 1) {
    const v = tokens[k].value;
    if (v === '=' || v === 'new') return 'initializer';
    if (tokens[k].type === 'ident') {
      if (v === 'namespace') return 'namespace';
      if (TYPE_KEYWORDS.has(v)) return 'type';
      if (CONTROL_KEYWORDS.has(v)) return 'block';
    }
  }
  return (parentKind === 'type' || parentKind === 'namespace' || parentKind === 'root') ? 'method' : 'block';
}

function buildBraceScopes(tokens, pairs) {
  const scopes = [];
  const enclosing = new Int32Array(tokens.length).fill(-1);
  const stack = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const top = stack.length > 0 ? stack[stack.length - 1] : -1;
    enclosing[i] = top;
    if (tokens[i].value === '{' && pairs[i] > i) {
      const parentKind = top >= 0 ? scopes[top].kind : 'root';
      const id = scopes.length;
      scopes.push({ id, open: i, close: pairs[i], parent: top, kind: classifyBrace(tokens, i, parentKind) });
      stack.push(id);
    } else if (tokens[i].value === '}' && stack.length > 0 && scopes[stack[stack.length - 1]].close === i) {
      stack.pop();
    }
  }
  return { scopes, enclosing };
}

module.exports = {
  tokenizeCSharp, buildPairMap, splitCallArgs, splitTopLevelPlus,
  evalConstantString, isPureConstantExpr, buildBraceScopes,
};
