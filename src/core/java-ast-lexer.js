'use strict';

/**
 * Deterministic Zero-Dependency Linear-Time Java Lexer & Token Helpers (`java-ast-lexer.js`).
 *
 * Single-pass O(n) character scanner supporting:
 * - Single-line (`//`) and block/Javadoc (`/* ... *\/`) comments
 * - Double-quoted string literals (`"..."`) with backslash escapes
 * - Java 15+ text blocks (`"""..."""`) with embedded quotes & escapes
 * - Character literals (`'a'`, `'\''`) and annotations (`@Override`)
 * - Exact 1-based line numbers and brace/paren nesting depths
 * - O(n) brace-scope indexing and expression splitting helpers
 */

const THREE_CHAR_OPS = new Set(['>>>', '>>=', '<<=', '...']);
const TWO_CHAR_OPS = new Set([
  '==', '!=', '<=', '>=', '&&', '||', '+=', '-=', '*=', '/=', '%=',
  '&=', '|=', '^=', '++', '--', '<<', '>>', '->', '::',
]);
const TYPE_DECL_KEYWORDS = new Set(['class', 'interface', 'enum', 'record']);
const LITERAL_IDENTS = new Set(['true', 'false', 'null']);

function isIdentStart(c) {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 36 || c >= 0x80;
}
function isIdentPart(c) { return isIdentStart(c) || (c >= 48 && c <= 57); }
function isDigit(c) { return c >= 48 && c <= 57; }
function isNumPart(c) {
  return isDigit(c) || c === 95 || c === 46
    || (c >= 65 && c <= 70) || (c >= 97 && c <= 102)
    || c === 120 || c === 88 || c === 108 || c === 76 || c === 112 || c === 80;
}

/**
 * Tokenize Java source in strict O(n) time.
 * @param {string} source
 */
function tokenizeJava(source) {
  const src = String(source || '');
  const len = src.length;
  const tokens = [];
  let i = 0;
  let line = 1;
  let braceDepth = 0;
  let parenDepth = 0;

  while (i < len) {
    const ch = src[i];
    const code = src.charCodeAt(i);
    if (ch === '\r' || ch === ' ' || ch === '\t' || ch === '\f') { i += 1; continue; }
    if (ch === '\n') { line += 1; i += 1; continue; }

    if (ch === '/' && i + 1 < len) {
      const next = src[i + 1];
      if (next === '/') {
        const nl = src.indexOf('\n', i + 2);
        if (nl < 0) break;
        i = nl;
        continue;
      }
      if (next === '*') {
        i += 2;
        while (i < len) {
          if (src[i] === '*' && i + 1 < len && src[i + 1] === '/') { i += 2; break; }
          if (src[i] === '\n') line += 1;
          i += 1;
        }
        continue;
      }
    }

    // Java 15+ text blocks: """..."""
    if (ch === '"' && i + 2 < len && src[i + 1] === '"' && src[i + 2] === '"') {
      const startLine = line;
      i += 3;
      const bodyStart = i;
      let bodyEnd = len;
      while (i < len) {
        const c = src[i];
        if (c === '\\' && i + 1 < len) { if (src[i + 1] === '\n') line += 1; i += 2; continue; }
        if (c === '"' && i + 2 < len && src[i + 1] === '"' && src[i + 2] === '"') { bodyEnd = i; i += 3; break; }
        if (c === '\n') line += 1;
        i += 1;
      }
      tokens.push({ type: 'string', value: src.slice(bodyStart, bodyEnd), textBlock: true, line: startLine, braceDepth, parenDepth });
      continue;
    }

    // Standard string "..." or char literal '...'
    if (ch === '"' || ch === "'") {
      const delim = ch;
      const startLine = line;
      i += 1;
      const bodyStart = i;
      let bodyEnd = len;
      while (i < len) {
        const c = src[i];
        if (c === '\\' && i + 1 < len) { if (src[i + 1] === '\n') line += 1; i += 2; continue; }
        if (c === delim) { bodyEnd = i; i += 1; break; }
        if (c === '\n') { bodyEnd = i; line += 1; i += 1; break; }
        i += 1;
      }
      const tok = { type: delim === '"' ? 'string' : 'char', value: src.slice(bodyStart, bodyEnd), line: startLine, braceDepth, parenDepth };
      if (delim === '"') tok.textBlock = false;
      tokens.push(tok);
      continue;
    }

    // Annotations: @Override, @SuppressWarnings, etc.
    if (ch === '@' && i + 1 < len && isIdentStart(src.charCodeAt(i + 1))) {
      const start = i;
      i += 2;
      while (i < len && isIdentPart(src.charCodeAt(i))) i += 1;
      tokens.push({ type: 'annotation', value: src.slice(start, i), line, braceDepth, parenDepth });
      continue;
    }

    // Numeric literals
    if (isDigit(code) || (ch === '.' && i + 1 < len && isDigit(src.charCodeAt(i + 1)))) {
      const start = i;
      i += 1;
      while (i < len && isNumPart(src.charCodeAt(i))) {
        const prev = src[i - 1];
        if ((prev === 'e' || prev === 'E' || prev === 'p' || prev === 'P') && (src[i] === '+' || src[i] === '-')) {
          i += 1;
          continue;
        }
        i += 1;
      }
      tokens.push({ type: 'number', value: src.slice(start, i), line, braceDepth, parenDepth });
      continue;
    }

    // Identifiers and keywords
    if (isIdentStart(code)) {
      const start = i;
      i += 1;
      while (i < len && isIdentPart(src.charCodeAt(i))) i += 1;
      tokens.push({ type: 'ident', value: src.slice(start, i), line, braceDepth, parenDepth });
      continue;
    }

    if (ch === '{') { tokens.push({ type: 'punct', value: '{', line, braceDepth, parenDepth }); braceDepth += 1; i += 1; continue; }
    if (ch === '}') { if (braceDepth > 0) braceDepth -= 1; tokens.push({ type: 'punct', value: '}', line, braceDepth, parenDepth }); i += 1; continue; }
    if (ch === '(') { tokens.push({ type: 'punct', value: '(', line, braceDepth, parenDepth }); parenDepth += 1; i += 1; continue; }
    if (ch === ')') { if (parenDepth > 0) parenDepth -= 1; tokens.push({ type: 'punct', value: ')', line, braceDepth, parenDepth }); i += 1; continue; }

    if (i + 3 < len && src.slice(i, i + 4) === '>>>=') {
      tokens.push({ type: 'op', value: '>>>=', line, braceDepth, parenDepth }); i += 4; continue;
    }
    if (i + 2 < len && THREE_CHAR_OPS.has(src.slice(i, i + 3))) {
      tokens.push({ type: 'op', value: src.slice(i, i + 3), line, braceDepth, parenDepth }); i += 3; continue;
    }
    if (i + 1 < len && TWO_CHAR_OPS.has(src.slice(i, i + 2))) {
      tokens.push({ type: 'op', value: src.slice(i, i + 2), line, braceDepth, parenDepth }); i += 2; continue;
    }
    tokens.push({ type: 'punct', value: ch, line, braceDepth, parenDepth });
    i += 1;
  }
  return tokens;
}

function findMatchingToken(tokens, openIdx, openVal, closeVal) {
  let depth = 0;
  for (let i = openIdx; i < tokens.length; i += 1) {
    const v = tokens[i].value;
    if (v === openVal) depth += 1;
    else if (v === closeVal && (depth -= 1) === 0) return i;
  }
  return tokens.length - 1;
}

function splitCallArgs(tokens, openParenIdx, closeParenIdx) {
  const args = [];
  let cur = [];
  let depth = 0;
  for (let i = openParenIdx + 1; i < closeParenIdx; i += 1) {
    const t = tokens[i];
    if (t.value === '(' || t.value === '[' || t.value === '{') depth += 1;
    else if ((t.value === ')' || t.value === ']' || t.value === '}') && depth > 0) depth -= 1;
    if (t.value === ',' && depth === 0) { args.push(cur); cur = []; continue; }
    cur.push(t);
  }
  if (cur.length > 0) args.push(cur);
  return args;
}

function splitTopLevelPlus(expr) {
  const parts = [];
  let cur = [];
  let depth = 0;
  for (let i = 0; i < expr.length; i += 1) {
    const t = expr[i];
    if (t.value === '(' || t.value === '[' || t.value === '{') depth += 1;
    else if ((t.value === ')' || t.value === ']' || t.value === '}') && depth > 0) depth -= 1;
    if (t.value === '+' && depth === 0) { parts.push(cur); cur = []; continue; }
    cur.push(t);
  }
  if (cur.length > 0) parts.push(cur);
  return parts;
}

function evalConstantString(expr, constStrings) {
  if (!expr || expr.length === 0) return null;
  let out = '';
  for (const part of splitTopLevelPlus(expr)) {
    if (part.length !== 1) return null;
    const t = part[0];
    if (t.type === 'string' || t.type === 'char' || t.type === 'number') out += t.value;
    else if (t.type === 'ident' && constStrings.has(t.value)) out += constStrings.get(t.value);
    else return null;
  }
  return out;
}

function isPureConstantExpr(expr, constStrings) {
  if (!expr || expr.length === 0) return true;
  if (evalConstantString(expr, constStrings) !== null) return true;
  if (expr.length === 1) {
    const t = expr[0];
    return t.type === 'string' || t.type === 'char' || t.type === 'number' || (t.type === 'ident' && LITERAL_IDENTS.has(t.value));
  }
  return false;
}

function classifyBraceBlock(tokens, openIdx) {
  let seenParen = false;
  for (let look = openIdx - 1; look >= 0 && look >= openIdx - 40; look -= 1) {
    const v = tokens[look].value;
    if (v === ';' || v === '{' || v === '}') break;
    if (v === ')') {
      seenParen = true;
      let pDepth = 0;
      let pStart = look;
      for (let k = look; k >= 0; k -= 1) {
        if (tokens[k].value === ')') pDepth += 1;
        else if (tokens[k].value === '(' && (pDepth -= 1) === 0) { pStart = k; break; }
      }
      for (let k = pStart - 1; k >= Math.max(0, pStart - 8); k -= 1) {
        if (tokens[k].value === 'new') return 'anon';
        if (tokens[k].value === ';' || tokens[k].value === '{' || tokens[k].value === '}') break;
      }
      break;
    }
    if (!seenParen && tokens[look].type === 'ident' && TYPE_DECL_KEYWORDS.has(v)) return 'type';
  }
  return 'block';
}

function buildBraceScopes(tokens) {
  const scopes = [];
  const stack = [];
  const enclosing = new Int32Array(tokens.length).fill(-1);
  for (let i = 0; i < tokens.length; i += 1) {
    const v = tokens[i].value;
    if (v === '{') {
      const parent = stack.length > 0 ? stack[stack.length - 1] : -1;
      const idx = scopes.length;
      scopes.push({ idx, open: i, close: tokens.length - 1, parent, kind: classifyBraceBlock(tokens, i) });
      stack.push(idx);
      enclosing[i] = idx;
    } else if (v === '}') {
      const cur = stack.length > 0 ? stack.pop() : -1;
      if (cur >= 0) scopes[cur].close = i;
      enclosing[i] = cur;
    } else {
      enclosing[i] = stack.length > 0 ? stack[stack.length - 1] : -1;
    }
  }
  return { scopes, enclosing };
}

function getMethodScope(scopes, enclosing, tokIdx, totalTokens) {
  let s = enclosing[tokIdx];
  if (s < 0) return { start: 0, end: totalTokens - 1, classScope: null };
  let methodScope = s;
  let classScope = null;
  while (s >= 0) {
    const sc = scopes[s];
    if (sc.kind === 'type') { classScope = sc; break; }
    methodScope = s;
    s = sc.parent;
  }
  return { start: scopes[methodScope].open, end: scopes[methodScope].close, classScope };
}

function getHeaderParamTokens(tokens, scopeStart) {
  if (scopeStart <= 0) return [];
  let idx = scopeStart - 1;
  while (idx >= 0 && tokens[idx].value !== ')' && tokens[idx].value !== ';' && tokens[idx].value !== '{' && tokens[idx].value !== '}') idx -= 1;
  if (idx < 0 || tokens[idx].value !== ')') return [];
  let depth = 0;
  for (let k = idx; k >= 0; k -= 1) {
    if (tokens[k].value === ')') depth += 1;
    else if (tokens[k].value === '(' && (depth -= 1) === 0) return tokens.slice(k + 1, idx);
  }
  return [];
}

function findAssignedVarBefore(tokens, startIdx, scopeStart) {
  for (let i = startIdx - 1; i >= Math.max(scopeStart, startIdx - 8); i -= 1) {
    const v = tokens[i].value;
    if (v === ';' || v === '{' || v === '}') return null;
    if (v === '=' && i > scopeStart && tokens[i - 1].type === 'ident') return tokens[i - 1].value;
  }
  return null;
}

function collectClassInfo(tokens, scopes, enclosing, classScope, cache) {
  if (!classScope) return { constants: new Map(), hasResolveClass: false };
  if (cache.has(classScope.idx)) return cache.get(classScope.idx);
  const constants = new Map();
  let hasResolveClass = false;
  for (let i = classScope.open + 1; i < classScope.close; i += 1) {
    if (tokens[i].value === '{' && enclosing[i] >= 0 && enclosing[i] !== classScope.idx) {
      i = scopes[enclosing[i]].close;
      continue;
    }
    if (tokens[i].type === 'ident' && tokens[i].value === 'resolveClass' && tokens[i + 1] && tokens[i + 1].value === '(') {
      hasResolveClass = true;
    }
    if (tokens[i].value === '=' && i > classScope.open + 1 && tokens[i - 1].type === 'ident') {
      let end = i + 1;
      while (end < classScope.close && tokens[end].value !== ';') end += 1;
      const val = evalConstantString(tokens.slice(i + 1, end), constants);
      if (val !== null) constants.set(tokens[i - 1].value, val);
      i = end;
    }
  }
  const info = { constants, hasResolveClass };
  cache.set(classScope.idx, info);
  return info;
}

function isConstantTernary(expr, constStrings) {
  for (let i = 0, d = 0, q = -1, qd = 0; i < expr.length; i += 1) {
    const v = expr[i].value;
    if (v === '(' || v === '[') d += 1; else if ((v === ')' || v === ']') && d > 0) d -= 1;
    else if (d === 0 && v === '?') { if (q < 0) q = i; else qd += 1; }
    else if (d === 0 && v === ':' && q >= 0) {
      if (qd === 0) {
        const ok = (e) => { const s = e.length > 2 && e[0].value === '(' && findMatchingToken(e, 0, '(', ')') === e.length - 1 ? e.slice(1, -1) : e; return evalConstantString(s, constStrings) !== null || isConstantTernary(s, constStrings); };
        return ok(expr.slice(q + 1, i)) && ok(expr.slice(i + 1));
      }
      qd -= 1;
    }
  }
  return false;
}
function enclosingMethodName(tokens, scopeStart) {
  let idx = scopeStart - 1;
  while (idx >= 0 && !');{}'.includes(tokens[idx].value)) idx -= 1;
  if (idx < 0 || tokens[idx].value !== ')') return '';
  for (let k = idx, d = 0; k >= 0; k -= 1) { if (tokens[k].value === ')') d += 1; else if (tokens[k].value === '(' && (d -= 1) === 0) return k > 0 && tokens[k - 1].type === 'ident' ? tokens[k - 1].value : ''; }
  return '';
}

module.exports = {
  tokenizeJava,
  findMatchingToken,
  splitCallArgs,
  splitTopLevelPlus,
  evalConstantString,
  isPureConstantExpr,
  isConstantTernary,
  enclosingMethodName,
  buildBraceScopes,
  getMethodScope,
  getHeaderParamTokens,
  findAssignedVarBefore,
  collectClassInfo,
};
