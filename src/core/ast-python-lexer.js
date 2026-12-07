'use strict';

/**
 * Zero-Dependency Linear-Time Python 3 Lexical Tokenizer (`ast-python-lexer.js`).
 * Integer-charCode fast-path tokenizer in strict O(n) time.
 */

const F_IDENT_START = 1;
const F_DIGIT = 2;
const F_IDENT_PART = 3; // F_IDENT_START | F_DIGIT
const F_NUM_PART = 4;
const F_STR_PREFIX1 = 8;
const F_OP_START = 16;
const F_OP_SECOND = 32;

const CHAR_FLAGS = new Uint8Array(128);
const SINGLE_CHAR = new Array(128);
for (let c = 0; c < 128; c += 1) SINGLE_CHAR[c] = String.fromCharCode(c);
for (let c = 65; c <= 90; c += 1) CHAR_FLAGS[c] |= F_IDENT_START;
for (let c = 97; c <= 122; c += 1) CHAR_FLAGS[c] |= F_IDENT_START;
CHAR_FLAGS[95] |= F_IDENT_START | F_NUM_PART; // _
for (let c = 48; c <= 57; c += 1) CHAR_FLAGS[c] |= F_DIGIT | F_NUM_PART;
CHAR_FLAGS[46] |= F_NUM_PART | F_OP_START | F_OP_SECOND; // .
for (let c = 65; c <= 70; c += 1) CHAR_FLAGS[c] |= F_NUM_PART; // A-F
for (let c = 97; c <= 102; c += 1) CHAR_FLAGS[c] |= F_NUM_PART; // a-f
for (const c of [120, 88, 111, 79, 106, 74]) CHAR_FLAGS[c] |= F_NUM_PART; // x X o O j J
for (const c of [114, 82, 117, 85, 102, 70, 98, 66]) CHAR_FLAGS[c] |= F_STR_PREFIX1; // r R u U f F b B
for (const c of [61, 58, 33, 43, 45, 37, 38, 124, 94, 47, 42, 60, 62]) CHAR_FLAGS[c] |= F_OP_START;
for (const c of [61, 47, 42, 60, 62]) CHAR_FLAGS[c] |= F_OP_SECOND; // = / * < > (and . above)

function cleanFStringExprSlice(body, start, end) {
  let depth = 0;
  let quote = 0;
  let cutAt = end;
  for (let i = start; i < end; i += 1) {
    const c = body.charCodeAt(i);
    if (quote !== 0) {
      if (c === 92) { i += 1; continue; }
      if (c === quote) quote = 0;
      continue;
    }
    if (c === 39 || c === 34) { quote = c; continue; }
    if (c === 40 || c === 91 || c === 123) { depth += 1; continue; }
    if (c === 41 || c === 93 || c === 125) { if (depth > 0) depth -= 1; continue; }
    if (depth === 0) {
      if (c === 58) { cutAt = i; break; }
      if (c === 33 && i + 1 < end) {
        const nc = body.charCodeAt(i + 1);
        if (nc === 114 || nc === 115 || nc === 97) { cutAt = i; break; }
      }
    }
  }
  let out = body.slice(start, cutAt).trim();
  const tLen = out.length;
  if (tLen > 0 && out.charCodeAt(tLen - 1) === 61) {
    const prev = tLen >= 2 ? out.charCodeAt(tLen - 2) : 0;
    if (prev !== 61 && prev !== 33 && prev !== 60 && prev !== 62) {
      out = out.slice(0, -1).trim();
    }
  }
  return out;
}

function extractFStringInterpolations(body) {
  const bLen = body.length;
  let i = body.indexOf('{');
  if (i < 0) return [];
  const exprs = [];
  while (i < bLen) {
    if (i + 1 < bLen && body.charCodeAt(i + 1) === 123) {
      i = body.indexOf('{', i + 2);
      if (i < 0) break;
      continue;
    }
    const exprStart = i + 1;
    let j = exprStart;
    let braceDepth = 1;
    let quote = 0;
    let dirty = false;
    while (j < bLen) {
      const c = body.charCodeAt(j);
      if (quote !== 0) {
        if (c === 92) { j += 2; continue; }
        if (c === quote) quote = 0;
        j += 1;
        continue;
      }
      if (c === 125) {
        braceDepth -= 1;
        if (braceDepth === 0) {
          if (j > exprStart) {
            const cleaned = dirty ? cleanFStringExprSlice(body, exprStart, j) : body.slice(exprStart, j);
            if (cleaned) exprs.push(cleaned);
          }
          break;
        }
      } else if (c === 123) {
        braceDepth += 1;
      } else if (c === 39 || c === 34) {
        quote = c;
      } else if (c <= 32 || c >= 127 || c === 58 || c === 33 || c === 61) {
        dirty = true;
      }
      j += 1;
    }
    if (braceDepth !== 0) break;
    i = body.indexOf('{', j + 1);
    if (i < 0) break;
  }
  return exprs;
}

function matchMultiOp(src, i, len, c, nc) {
  if (nc === 61) {
    switch (c) {
      case 61: return '==';
      case 33: return '!=';
      case 60: return '<=';
      case 62: return '>=';
      case 43: return '+=';
      case 45: return '-=';
      case 42: return '*=';
      case 47: return '/=';
      case 37: return '%=';
      case 38: return '&=';
      case 124: return '|=';
      case 94: return '^=';
      case 58: return ':=';
      default: return null;
    }
  }
  if (c === 47 && nc === 47) return i + 2 < len && src.charCodeAt(i + 2) === 61 ? '//=' : '//';
  if (c === 42 && nc === 42) return i + 2 < len && src.charCodeAt(i + 2) === 61 ? '**=' : '**';
  if (c === 60 && nc === 60) return i + 2 < len && src.charCodeAt(i + 2) === 61 ? '<<=' : '<<';
  if (c === 62 && nc === 62) return i + 2 < len && src.charCodeAt(i + 2) === 61 ? '>>=' : '>>';
  if (c === 45 && nc === 62) return '->';
  if (c === 46 && nc === 46 && i + 2 < len && src.charCodeAt(i + 2) === 46) return '...';
  return null;
}

function matchStrPrefix(c, nc, c2) {
  const l1 = c | 32;
  if (nc === 39 || nc === 34) {
    if (l1 === 102) return 'f';
    if (l1 === 114) return 'r';
    if (l1 === 98) return 'b';
    return 'u';
  }
  if (c2 === 39 || c2 === 34) {
    const l2 = nc | 32;
    if (l1 === 114 && l2 === 102) return 'rf';
    if (l1 === 102 && l2 === 114) return 'fr';
    if (l1 === 114 && l2 === 98) return 'rb';
    if (l1 === 98 && l2 === 114) return 'br';
  }
  return null;
}

function scanEscapedString(src, len, bodyStart, qCode, isTriple) {
  let i = bodyStart;
  let bodyEnd = len;
  let extraLines = 0;
  while (i < len) {
    const sc = src.charCodeAt(i);
    if (sc === qCode) {
      if (!isTriple) { bodyEnd = i; i += 1; break; }
      if (i + 2 < len && src.charCodeAt(i + 1) === qCode && src.charCodeAt(i + 2) === qCode) {
        bodyEnd = i;
        i += 3;
        break;
      }
    } else if (sc === 92) {
      if (i + 1 < len) { if (src.charCodeAt(i + 1) === 10) extraLines += 1; i += 2; continue; }
      i += 1;
      break;
    } else if (sc === 10) {
      extraLines += 1;
    }
    i += 1;
  }
  return { val: src.slice(bodyStart, bodyEnd), nextI: i, extraLines };
}

function tokenizePython(source) {
  const src = String(source || '');
  const len = src.length;
  const tokens = [];
  let i = 0;
  let line = 1;
  let bracketDepth = 0;
  let atLineStart = true;
  let currentIndent = 0;
  let lineHasTokens = false;

  while (i < len) {
    const c = src.charCodeAt(i);
    if (c <= 32) {
      if (c === 32 || c === 9) {
        if (atLineStart && bracketDepth === 0) {
          while (i < len) {
            const wc = src.charCodeAt(i);
            if (wc === 32) { currentIndent += 1; i += 1; }
            else if (wc === 9) { currentIndent += 4; i += 1; }
            else break;
          }
        } else {
          i += 1;
          while (i < len) {
            const wc = src.charCodeAt(i);
            if (wc === 32 || wc === 9) i += 1;
            else break;
          }
        }
        continue;
      }
      if (c === 10) {
        if (bracketDepth === 0) {
          if (lineHasTokens) { tokens.push({ type: 'newline', value: '\n', line }); lineHasTokens = false; }
          atLineStart = true;
          currentIndent = 0;
        }
        line += 1;
        i += 1;
        continue;
      }
      if (c === 13) { i += 1; continue; }
    }

    if (c === 35) {
      const nl = src.indexOf('\n', i + 1);
      if (nl < 0) break;
      if (bracketDepth === 0) {
        if (lineHasTokens) { tokens.push({ type: 'newline', value: '\n', line }); lineHasTokens = false; }
        atLineStart = true;
        currentIndent = 0;
      }
      line += 1;
      i = nl + 1;
      continue;
    }

    if (c === 92 && i + 1 < len) {
      const nc = src.charCodeAt(i + 1);
      if (nc === 10) { i += 2; line += 1; continue; }
      if (nc === 13 && i + 2 < len && src.charCodeAt(i + 2) === 10) { i += 3; line += 1; continue; }
    }

    atLineStart = false;

    const flags = c < 128 ? CHAR_FLAGS[c] : F_IDENT_START;
    let qIdx = -1;
    let strPrefix = '';
    if (c === 39 || c === 34) {
      qIdx = i;
    } else if ((flags & F_STR_PREFIX1) !== 0 && i + 1 < len) {
      const nc = src.charCodeAt(i + 1);
      const c2 = i + 2 < len ? src.charCodeAt(i + 2) : 0;
      if (nc === 39 || nc === 34 || c2 === 39 || c2 === 34) {
        const pref = matchStrPrefix(c, nc, c2);
        if (pref !== null) { strPrefix = pref; qIdx = i + pref.length; }
      }
    }

    if (qIdx >= 0) {
      const qCode = src.charCodeAt(qIdx);
      const strStartLine = line;
      const isTriple = qIdx + 2 < len && src.charCodeAt(qIdx + 1) === qCode && src.charCodeAt(qIdx + 2) === qCode;
      const delimLen = isTriple ? 3 : 1;
      const bodyStart = qIdx + delimLen;
      const delim = isTriple ? (qCode === 34 ? '"""' : "'''") : (qCode === 34 ? '"' : "'");
      const close = src.indexOf(delim, bodyStart);
      let val;
      if (close >= 0) {
        const cand = src.slice(bodyStart, close);
        if (cand.indexOf('\\') < 0) {
          val = cand;
          let nl = cand.indexOf('\n');
          while (nl >= 0) { line += 1; nl = cand.indexOf('\n', nl + 1); }
          i = close + delimLen;
        }
      }
      if (val === undefined) {
        const esc = scanEscapedString(src, len, bodyStart, qCode, isTriple);
        val = esc.val;
        i = esc.nextI;
        line += esc.extraLines;
      }
      const isF = strPrefix === 'f' || strPrefix === 'rf' || strPrefix === 'fr';
      const interps = isF ? extractFStringInterpolations(val) : [];
      if (!lineHasTokens) {
        lineHasTokens = true;
        tokens.push({
          type: 'string', value: val, prefix: strPrefix, triple: isTriple,
          line: strStartLine, interpolations: interps, indent: currentIndent,
        });
      } else {
        tokens.push({
          type: 'string', value: val, prefix: strPrefix, triple: isTriple,
          line: strStartLine, interpolations: interps,
        });
      }
      continue;
    }

    let tokType = 'punct';
    let tokVal;
    if ((flags & F_IDENT_START) !== 0) {
      const start = i;
      i += 1;
      while (i < len) {
        const ic = src.charCodeAt(i);
        if (ic >= 128 || (CHAR_FLAGS[ic] & F_IDENT_PART) !== 0) i += 1;
        else break;
      }
      tokType = 'ident';
      tokVal = src.slice(start, i);
    } else if ((flags & F_DIGIT) !== 0) {
      const start = i;
      i += 1;
      while (i < len) {
        const nc = src.charCodeAt(i);
        if (nc < 128 && (CHAR_FLAGS[nc] & F_NUM_PART) !== 0) i += 1;
        else break;
      }
      tokType = 'number';
      tokVal = src.slice(start, i);
    } else if (c === 40 || c === 91 || c === 123) {
      bracketDepth += 1;
      tokVal = SINGLE_CHAR[c];
      i += 1;
    } else if (c === 41 || c === 93 || c === 125) {
      if (bracketDepth > 0) bracketDepth -= 1;
      tokVal = SINGLE_CHAR[c];
      i += 1;
    } else {
      let op = null;
      if ((flags & F_OP_START) !== 0 && i + 1 < len) {
        const nc = src.charCodeAt(i + 1);
        if (nc < 128 && (CHAR_FLAGS[nc] & F_OP_SECOND) !== 0) op = matchMultiOp(src, i, len, c, nc);
      }
      if (op !== null) {
        tokType = 'op';
        tokVal = op;
        i += op.length;
      } else {
        tokVal = c < 128 ? SINGLE_CHAR[c] : src[i];
        i += 1;
      }
    }

    if (!lineHasTokens) {
      lineHasTokens = true;
      tokens.push({ type: tokType, value: tokVal, line, indent: currentIndent });
    } else {
      tokens.push({ type: tokType, value: tokVal, line });
    }
  }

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

  for (let i = 0; i < tokens.length; i += 1) {
    const t = tokens[i];
    if (t.type === 'newline') {
      if (cur.length > 0) { lines.push({ indent, line: startLine, tokens: cur }); cur = []; }
      depth = 0;
      fresh = true;
      continue;
    }
    if (cur.length === 0) {
      // A statement after `;` shares the physical line, so it keeps that line's indent: a 0 would close the
      // enclosing def and drop every tainted name (found on DSVW, where the sink follows a `;`).
      if (fresh) { lineIndent = typeof t.indent === 'number' ? t.indent : 0; fresh = false; }
      indent = lineIndent;
      startLine = t.line;
    }
    const v = t.value;
    if (v.length === 1) {
      const vc = v.charCodeAt(0);
      if (vc === 40 || vc === 91 || vc === 123) depth += 1;
      else if ((vc === 41 || vc === 93 || vc === 125) && depth > 0) depth -= 1;
      else if (vc === 59 && depth === 0) {
        if (cur.length > 0) { lines.push({ indent, line: startLine, tokens: cur }); cur = []; }
        continue;
      }
    }
    cur.push(t);
  }
  if (cur.length > 0) lines.push({ indent, line: startLine, tokens: cur });
  return lines;
}

module.exports = { tokenizePython, splitLogicalLines, extractFStringInterpolations };
