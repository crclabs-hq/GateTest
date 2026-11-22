'use strict';
/**
 * Handler reading for src/core/webview-rules.js: the functions an
 * `onShouldStartLoadWithRequest` prop can name, found ONCE per file.
 *
 * `handlerIndex(masked, budget)` makes one pass over the masked text and
 * records where each `function name` / `const name` is declared; a name is
 * parsed and judged the first time a tag asks for it and cached after, so a
 * file with a thousand WebViews costs one walk, not a thousand.
 */

const { IDENT, MAX_SPAN, spend, skipWs, matchForward } = require('./webview-scan');

const esc = (s) => s.replace(/\$/g, '\\$');

/** Parse a function expression starting at `from`: { params, bs, be, block } (body offsets). */
function parseFn(masked, from, budget, depthLeft = 2) {
  let i = skipWs(masked, from);
  const wrap = /^(?:React\s*\.\s*)?(?:useCallback|useMemo)\s*\(/.exec(masked.slice(i, i + 40));
  if (wrap) {
    const inner = parseFn(masked, i + wrap[0].length, budget, depthLeft);
    if (!inner) return null;
    if (/useMemo/.test(wrap[0]) && depthLeft > 0 && !inner.block) return parseFn(masked, inner.bs, budget, depthLeft - 1) || inner;
    return inner;
  }
  const asy = /^async\b\s*/.exec(masked.slice(i, i + 12));
  if (asy) i += asy[0].length;
  const fnKw = new RegExp(`^function\\b\\s*\\*?\\s*(?:${IDENT})?\\s*(?:<[^>(]*>)?\\s*\\(`).exec(masked.slice(i, i + 200));
  if (fnKw) {
    const open = i + fnKw[0].length - 1;
    const close = matchForward(masked, open, budget);
    if (close < 0) return null;
    let b = skipWs(masked, close + 1);
    if (masked[b] === ':') { b = masked.indexOf('{', b); if (b < 0 || b - close > 400) return null; }
    if (masked[b] !== '{') return null;
    const be = matchForward(masked, b, budget);
    return be < 0 ? null : { params: masked.slice(open + 1, close), bs: b + 1, be, block: true };
  }
  let params;
  let after;
  if (masked[i] === '(') {
    const close = matchForward(masked, i, budget);
    if (close < 0) return null;
    const next = skipWs(masked, close + 1);
    if (masked.startsWith('=>', next) || masked[next] === ':') { params = masked.slice(i + 1, close); after = close + 1; }
    else if (depthLeft > 0) return parseFn(masked, i + 1, budget, depthLeft - 1); // `(fn) satisfies T`, `(fn as T)`
    else return null;
  } else {
    const id = new RegExp(`^(${IDENT})\\s*=>`).exec(masked.slice(i, i + 200));
    if (!id) return null;
    params = id[1];
    after = i + id[1].length;
  }
  const arrow = masked.indexOf('=>', after);
  if (arrow < 0 || arrow - after > 400 || masked.slice(after, arrow).replace(/[\s\w$:<>,.|&?[\]{}]/g, '') !== '') return null;
  const b = skipWs(masked, arrow + 2);
  if (masked[b] === '{') { const be = matchForward(masked, b, budget); return be < 0 ? null : { params, bs: b + 1, be, block: true }; }
  let depth = 0;
  const stop = Math.min(masked.length, b + MAX_SPAN);
  let e = b;
  for (; e < stop; e++) {
    const c = masked[e];
    if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') { if (depth === 0) break; depth--; } else if ((c === ',' || c === ';') && depth === 0) break;
  }
  spend(budget, e - b);
  return e >= stop && stop - b >= MAX_SPAN ? null : { params, bs: b, be: e, block: false };
}

/** { reads, canOpen, delegated } over one function's body. */
function judgeHandler(masked, fn) {
  const body = masked.slice(fn.bs, fn.be);
  const reads = /\bnavigationType\b/.test(body) || /\bnavigationType\b/.test(fn.params);
  const first = fn.params.trim().replace(/^\(|\)$/g, '').split(',')[0].replace(/[:=][\s\S]*$/, '').trim();
  const simple = new RegExp(`^${IDENT}$`).test(first);
  const delegated = simple && new RegExp(`(?<![\\w$.])${esc(first)}\\b(?!\\s*[.[?])`).test(body);
  const returnsOther = fn.block ? /\breturn\b(?!\s*false\b)(?!\s*;)/.test(body) : body.trim() !== 'false';
  const canOpen = returnsOther || /\bLinking\s*\.\s*openURL\b|\bopenURL\s*\(/.test(body);
  return { reads, canOpen, delegated };
}

/**
 * Name -> verdict lookup. `verdictOf(name)` is null when the file declares no
 * such function we can read; otherwise 'quiet' (reads navigationType, hands
 * the request on, or cannot open anything) or 'ungated'.
 */
function handlerIndex(masked, budget) {
  const decls = new Map();
  const add = (name, at, kind) => { const l = decls.get(name); if (l) l.push([at, kind]); else decls.set(name, [[at, kind]]); };
  const re = new RegExp(`\\bfunction\\s+(${IDENT})\\s*[(<]|\\b(?:const|let|var)\\s+(${IDENT})\\b`, 'g');
  for (let m = re.exec(masked); m !== null; m = re.exec(masked)) {
    if (m[1]) add(m[1], m.index, 'fn'); else add(m[2], m.index + m[0].length, 'var');
  }
  const cache = new Map();
  const parseDecl = ([at, kind]) => {
    if (kind === 'fn') return parseFn(masked, at, budget);
    let i = at;
    let depth = 0;
    const stop = Math.min(masked.length, at + 2000);
    for (; i < stop; i++) { // the `=` of this declarator, past any type annotation
      const c = masked[i];
      if (c === '(' || c === '[' || c === '{' || c === '<') depth++;
      else if (c === ')' || c === ']' || c === '}') depth--;
      else if (c === '>' && masked[i - 1] !== '=') depth--;
      else if (c === '=' && depth <= 0 && masked[i + 1] !== '>' && masked[i + 1] !== '=') break;
      else if (c === ';' && depth <= 0) return null;
    }
    spend(budget, i - at);
    return i >= stop ? null : parseFn(masked, i + 1, budget);
  };
  return function verdictOf(name) {
    if (cache.has(name)) return cache.get(name);
    const fns = (decls.get(name) || []).map(parseDecl).filter(Boolean);
    let out = null;
    if (fns.length > 0) {
      const judged = fns.map((f) => judgeHandler(masked, f));
      out = judged.some((j) => j.reads || j.delegated) || !judged.some((j) => j.canOpen) ? 'quiet' : 'ungated';
    }
    cache.set(name, out);
    return out;
  };
}

module.exports = { parseFn, judgeHandler, handlerIndex };
