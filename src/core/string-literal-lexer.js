'use strict';

/**
 * Forward state-machine string-literal lexers for JS/TS and Python.
 *
 * Returns a Uint8Array mask over `src` where `mask[offset] === 1` iff `offset`
 * lies strictly inside a closed string or template-literal quasi — never inside
 * comments, regex literals, identifiers, `${...}` JS template expression holes,
 * or `{...}` Python f-string expression holes (unless inside a nested string).
 * Unterminated literals fail closed (mask stays 0).
 */

const { REGEX_PRECEDERS, isJsxSlash } = require('./source-strip');

function markJsStringLiteralOffsets(src) {
  const n = src.length;
  const mask = new Uint8Array(n);
  const holeDepths = [];
  const templateQuasis = [];
  let lastSig = '\n';
  let i = n > 0 && src.charCodeAt(0) === 0xFEFF ? 1 : 0;

  const scanTemplateQuasi = (start) => {
    let j = start;
    while (j < n) {
      const d = src.charCodeAt(j);
      if (d === 92 /* \ */) { j += 2; continue; }
      if (d === 96 /* ` */) {
        const spans = templateQuasis.pop();
        if (spans) {
          spans.push([start, j]);
          for (const [a, b] of spans) {
            for (let p = a; p < b; p += 1) mask[p] = 1;
          }
        }
        lastSig = '`';
        return j + 1;
      }
      if (d === 36 /* $ */ && src.charCodeAt(j + 1) === 123 /* { */) {
        const spans = templateQuasis[templateQuasis.length - 1];
        if (spans) spans.push([start, j]);
        holeDepths.push(1);
        lastSig = '{';
        return j + 2;
      }
      j += 1;
    }
    templateQuasis.pop();
    return n;
  };

  while (i < n) {
    const c = src.charCodeAt(i);
    if (c === 47 /* / */) {
      const next = src.charCodeAt(i + 1);
      if (next === 47 /* // */) {
        const nl = src.indexOf('\n', i + 2);
        i = nl === -1 ? n : nl + 1;
        lastSig = '\n';
        continue;
      }
      if (next === 42 /* /* */) {
        const end = src.indexOf('*/', i + 2);
        i = end === -1 ? n : end + 2;
        continue;
      }
      if (REGEX_PRECEDERS.test(lastSig) && !isJsxSlash(src, i, lastSig)) {
        let j = i + 1;
        let inClass = false;
        while (j < n) {
          const d = src.charCodeAt(j);
          if (d === 92 /* \ */) { j += 2; continue; }
          if (inClass) { if (d === 93 /* ] */) inClass = false; j += 1; continue; }
          if (d === 91 /* [ */) { inClass = true; j += 1; continue; }
          if (d === 47 /* / */ || d === 10 /* \n */ || d === 13 /* \r */) break;
          j += 1;
        }
        if (j < n && src.charCodeAt(j) === 47) {
          let k = j + 1;
          while (k < n && /[gimsuydv]/.test(src[k])) k += 1;
          i = k;
          lastSig = '/';
        } else {
          i = j < n ? j + 1 : n;
          lastSig = '\n';
        }
        continue;
      }
      lastSig = '/';
      i += 1;
      continue;
    }
    if (c === 39 /* ' */ || c === 34 /* " */) {
      let j = i + 1;
      let closed = false;
      while (j < n) {
        const d = src.charCodeAt(j);
        if (d === 92 /* \ */) {
          j += (src.charCodeAt(j + 1) === 13 && src.charCodeAt(j + 2) === 10) ? 3 : 2;
          continue;
        }
        if (d === c) { closed = true; break; }
        if (d === 10 /* \n */ || d === 13 /* \r */) break;
        j += 1;
      }
      if (closed) {
        for (let p = i + 1; p < j; p += 1) mask[p] = 1;
        i = j + 1;
        lastSig = src[j];
      } else {
        i = j < n ? j + 1 : n;
        lastSig = '\n';
      }
      continue;
    }
    if (c === 96 /* ` */) {
      templateQuasis.push([]);
      i = scanTemplateQuasi(i + 1);
      continue;
    }
    if (holeDepths.length > 0) {
      if (c === 123 /* { */) {
        holeDepths[holeDepths.length - 1] += 1;
        lastSig = '{';
        i += 1;
        continue;
      }
      if (c === 125 /* } */) {
        holeDepths[holeDepths.length - 1] -= 1;
        if (holeDepths[holeDepths.length - 1] === 0) {
          holeDepths.pop();
          i = scanTemplateQuasi(i + 1);
          continue;
        }
        lastSig = '}';
        i += 1;
        continue;
      }
    }
    if (c > 32) lastSig = src[i];
    i += 1;
  }
  return mask;
}

function isPythonFStringPrefix(src, quoteIdx) {
  let start = quoteIdx;
  while (start > 0 && quoteIdx - start < 2 && /[rRuUbBfF]/.test(src[start - 1])) start -= 1;
  if (start === quoteIdx) return false;
  if (start > 0 && /[A-Za-z0-9_]/.test(src[start - 1])) return false;
  return /[fF]/.test(src.slice(start, quoteIdx));
}

function markPythonStringLiteralOffsets(src) {
  const n = src.length;
  const mask = new Uint8Array(n);
  let i = n > 0 && src.charCodeAt(0) === 0xFEFF ? 1 : 0;

  while (i < n) {
    const ch = src[i];
    if (ch === '#') {
      const nl = src.indexOf('\n', i + 1);
      i = nl === -1 ? n : nl + 1;
      continue;
    }
    if (ch === '\'' || ch === '"') {
      const triple = src[i + 1] === ch && src[i + 2] === ch;
      const delimLen = triple ? 3 : 1;
      const open = triple ? ch + ch + ch : ch;
      const isFString = isPythonFStringPrefix(src, i);
      const from = i + delimLen;
      let j = from;
      let closed = false;
      const spans = [];
      let segStart = from;
      let braceDepth = 0;

      while (j < n) {
        const c = src[j];
        if (braceDepth > 0) {
          if (c === '#') {
            const nl = src.indexOf('\n', j + 1);
            j = nl === -1 ? n : nl + 1;
            continue;
          }
          if (c === '\'' || c === '"') {
            const qTriple = src[j + 1] === c && src[j + 2] === c;
            const qOpen = qTriple ? c + c + c : c;
            let k = j + qOpen.length;
            while (k < n) {
              if (src[k] === '\\') {
                k += (src.charCodeAt(k + 1) === 13 && src.charCodeAt(k + 2) === 10) ? 3 : 2;
                continue;
              }
              if (!qTriple && (src[k] === '\n' || src[k] === '\r')) break;
              if (src.startsWith(qOpen, k)) { k += qOpen.length; break; }
              k += 1;
            }
            j = k;
            continue;
          }
          if (c === '{') { braceDepth += 1; j += 1; continue; }
          if (c === '}') {
            braceDepth -= 1;
            j += 1;
            if (braceDepth === 0) segStart = j;
            continue;
          }
          if (!triple && (c === '\n' || c === '\r')) break;
          j += 1;
          continue;
        }
        if (c === '\\') {
          j += (src.charCodeAt(j + 1) === 13 && src.charCodeAt(j + 2) === 10) ? 3 : 2;
          continue;
        }
        if (!triple && (c === '\n' || c === '\r')) break;
        if (src.startsWith(open, j)) {
          spans.push([segStart, j]);
          closed = true;
          break;
        }
        if (isFString && c === '{') {
          if (src[j + 1] === '{') { j += 2; continue; }
          spans.push([segStart, j]);
          braceDepth = 1;
          j += 1;
          continue;
        }
        if (isFString && c === '}' && src[j + 1] === '}') { j += 2; continue; }
        j += 1;
      }

      if (closed) {
        for (const [a, b] of spans) {
          for (let p = a; p < b; p += 1) mask[p] = 1;
        }
        i = j + delimLen;
      } else {
        i = j < n ? j + 1 : n;
      }
      continue;
    }
    i += 1;
  }
  return mask;
}

function splitLinesWithOffsets(content) {
  const lines = [];
  const lineStarts = [];
  let pos = 0;
  while (pos <= content.length) {
    lineStarts.push(pos);
    const nl = content.indexOf('\n', pos);
    if (nl === -1) {
      lines.push(content.slice(pos));
      break;
    }
    const end = nl > pos && content.charCodeAt(nl - 1) === 13 ? nl - 1 : nl;
    lines.push(content.slice(pos, end));
    pos = nl + 1;
  }
  return { lines, lineStarts };
}

module.exports = { markJsStringLiteralOffsets, markPythonStringLiteralOffsets, splitLinesWithOffsets };
