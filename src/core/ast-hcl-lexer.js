'use strict';

/**
 * Linear-time HCL lexical primitives and expression evaluator.
 *
 * Strictly iterative (zero recursion depth overflow on 500k nested braces or
 * 100k nested interpolations) so hostile Terraform inputs scan in O(n).
 */

const blankOf = (ch) => (ch === '\n' || ch === '\r' ? ch : ' ');

/**
 * Index just past the string opening at `i` (honours `\"`, and `${ ... }` with
 * nested strings/braces); iterative with an explicit stack.
 */
function skipString(src, i) {
  const stack = ['s'];
  let j = i + 1;
  while (j < src.length && stack.length > 0) {
    const c = src[j];
    const top = stack[stack.length - 1];
    if (top === 's') {
      if (c === '\\') j += 2;
      else if (c === '$' && src[j + 1] === '{') { stack.push(1); j += 2; }
      else if (c === '"') { stack.pop(); j += 1; }
      else if (c === '\n') return j;
      else j += 1;
      continue;
    }
    if (c === '"') stack.push('s');
    else if (c === '{') stack[stack.length - 1] += 1;
    else if (c === '}') { stack[stack.length - 1] -= 1; if (stack[stack.length - 1] === 0) stack.pop(); }
    j += 1;
  }
  return Math.min(j, src.length);
}

/** Where a heredoc opened at `start` (first body char) ends: { bodyEnd, next }. */
function heredocEnd(src, start, id) {
  let pos = start;
  while (pos < src.length) {
    const nl = src.indexOf('\n', pos);
    const end = nl < 0 ? src.length : nl;
    if (src.slice(pos, end).trim() === id) return { bodyEnd: pos, next: end };
    pos = end + 1;
  }
  return { bodyEnd: src.length, next: src.length };
}

/**
 * Two same-length copies of `src`: `code` blanks comments and heredoc bodies
 * (newlines kept so line numbers hold); `docs` blanks comments only, keeping
 * heredoc bodies (JSON policies, user_data scripts).
 */
function maskHcl(src) {
  const code = src.split('');
  const docs = src.split('');
  const blank = (a, b, arrs) => {
    for (let k = a; k < b; k += 1) {
      for (const arr of arrs) arr[k] = blankOf(src[k]);
    }
  };
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    if (ch === '"') { i = skipString(src, i); continue; }
    if (ch === '#' || (ch === '/' && src[i + 1] === '/')) {
      const nl = src.indexOf('\n', i);
      const end = nl < 0 ? src.length : nl;
      blank(i, end, [code, docs]);
      i = end;
      continue;
    }
    if (ch === '/' && src[i + 1] === '*') {
      const close = src.indexOf('*/', i + 2);
      const end = close < 0 ? src.length : close + 2;
      blank(i, end, [code, docs]);
      i = end;
      continue;
    }
    const hd = ch === '<' ? /^<<-?([A-Za-z_]\w*)[ \t]*\r?\n/.exec(src.slice(i, i + 80)) : null;
    if (hd) {
      const end = heredocEnd(src, i + hd[0].length, hd[1]);
      blank(i + hd[0].length, end.bodyEnd, [code]);
      i = end.next;
      continue;
    }
    i += 1;
  }
  return { code: code.join(''), docs: docs.join('') };
}

/** Index of the matching closing delimiter (`}`, `]`, `)`), strings skipped, or -1. */
function matchDelim(code, open, openCh, closeCh) {
  let depth = 0;
  for (let j = open; j < code.length; j += 1) {
    if (code[j] === '"') { j = skipString(code, j) - 1; continue; }
    if (code[j] === openCh) depth += 1;
    else if (code[j] === closeCh) {
      depth -= 1;
      if (depth === 0) return j;
    }
  }
  return -1;
}

/** 1-based line number of a character offset via binary search. */
function lineIndex(text) {
  const starts = [0];
  for (let k = text.indexOf('\n'); k >= 0; k = text.indexOf('\n', k + 1)) starts.push(k + 1);
  return (idx) => {
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid] <= idx) lo = mid; else hi = mid - 1;
    }
    return lo + 1;
  };
}

function splitTopLevel(str, seps) {
  const out = [];
  let start = 0;
  let bDepth = 0;
  let cDepth = 0;
  let pDepth = 0;
  let i = 0;
  while (i < str.length) {
    const ch = str[i];
    if (ch === '"') { i = skipString(str, i); continue; }
    if (ch === '[') bDepth += 1;
    else if (ch === ']') bDepth -= 1;
    else if (ch === '{') cDepth += 1;
    else if (ch === '}') cDepth -= 1;
    else if (ch === '(') pDepth += 1;
    else if (ch === ')') pDepth -= 1;
    else if (seps.includes(ch) && bDepth === 0 && cDepth === 0 && pDepth === 0) {
      const piece = str.slice(start, i).trim();
      if (piece) out.push(piece);
      start = i + 1;
    }
    i += 1;
  }
  const tail = str.slice(start).trim();
  if (tail) out.push(tail);
  return out;
}

function splitKeyVal(entry) {
  let i = 0;
  while (i < entry.length && /\s/.test(entry[i])) i += 1;
  let key;
  if (entry[i] === '"') {
    const end = skipString(entry, i);
    key = entry.slice(i + 1, Math.max(i + 1, end - 1));
    i = end;
  } else {
    const m = /^([A-Za-z_][A-Za-z0-9_-]*)/.exec(entry.slice(i));
    if (!m) return null;
    key = m[1];
    i += m[1].length;
  }
  while (i < entry.length && /\s/.test(entry[i])) i += 1;
  if (entry[i] !== '=' && entry[i] !== ':') return null;
  return { key, val: entry.slice(i + 1).trim() };
}

/**
 * Evaluate a simple HCL expression into a JS value (string, number, boolean,
 * array, plain object) with `local.*` and `var.*` substitution.
 */
function evalHclExpr(raw, env, depth = 0) {
  if (!raw || depth > 12) return undefined;
  const s = raw.trim();
  if (!s) return undefined;

  if (s === 'true') return true;
  if (s === 'false') return false;
  if (s === 'null') return null;
  if (/^-?\d+(?:\.\d+)?$/.test(s)) return Number(s);

  if (s.startsWith('"') && s.endsWith('"') && skipString(s, 0) === s.length) {
    try {
      return JSON.parse(s);
    } catch (err) {
      return err ? s.slice(1, -1) : s.slice(1, -1);
    }
  }

  const hd = /^<<(-)?([A-Za-z_]\w*)[ \t]*\r?\n([\s\S]*)$/.exec(s);
  if (hd) {
    const end = heredocEnd(s, hd[0].length - hd[3].length, hd[2]);
    return s.slice(hd[0].length - hd[3].length, end.bodyEnd).trim();
  }

  const ref = /^(local|var)\.([A-Za-z_][A-Za-z0-9_-]*)$/.exec(s);
  if (ref && env) {
    const map = ref[1] === 'local' ? env.locals : env.variables;
    if (map && map.has(ref[2])) return map.get(ref[2]);
    return undefined;
  }

  if (/^jsonencode\s*\(/.test(s) && s.endsWith(')')) {
    const open = s.indexOf('(');
    return evalHclExpr(s.slice(open + 1, -1), env, depth + 1);
  }

  if (s.startsWith('[') && s.endsWith(']')) {
    return splitTopLevel(s.slice(1, -1), ',').map((item) => evalHclExpr(item, env, depth + 1)).filter((v) => v !== undefined);
  }

  if (s.startsWith('{') && s.endsWith('}')) {
    const obj = {};
    for (const entry of splitTopLevel(s.slice(1, -1), ',\n')) {
      const kv = splitKeyVal(entry);
      if (!kv) continue;
      const val = evalHclExpr(kv.val, env, depth + 1);
      if (val !== undefined) obj[kv.key] = val;
    }
    return obj;
  }

  return undefined;
}

module.exports = {
  skipString,
  heredocEnd,
  maskHcl,
  matchDelim,
  lineIndex,
  evalHclExpr,
};
