/**
 * N+1 module, state a loop changes without assigning a bare name, and the file-wide index.
 * Split out of ../n-plus-one.js; behaviour is unchanged.
 */

const { EXPR_KEYWORDS, PURE_FREE_CALLS, MUTATING_METHODS, VALUE_WRITES, READ_METHODS, GLOBAL_BASES, CALL_KEYWORDS, bindingNames, ASSIGN_RE, FOR_VAR_RE } = require('./loop-values');

// ---- State a loop changes without assigning a bare name (ASSIGN_RE cannot see these) ---------------------
// Inside the loop region ANY of these makes the BASE identifier per-item for the whole loop, wherever it is
// read, `x[0]` and `x.at(-1)` included: a write to a member or element (`s.cur = …`, `o['k'] = …`, `ids[0] = …`,
// `a.b += …`, `a.b++`, `delete a.b`); a mutator (`q.shift()`, `pop`, `splice`, `sort`, `reverse`, `fill`, `delete`…; `push`/`unshift`/`add`/`set` by the value given);
// a method that is neither a mutator nor a reader (`it.next()`); `Object.assign(a, …)`; destructuring with a
// default (see analyseLoop); passing the bare name to an unknown free call (`advance(state)`). A query result
// (`batch`) is spared the last two, never the mutators and writes.
const WRITE_TAIL_RE = /^\s*(?:(?:\*\*|\?\?|\|\||&&|>>>|<<|>>|[-+*/%&|^])?=(?![=>])|\+\+|--)/;
const IDENT_AT_RE = /[A-Za-z_$#][\w$]*/y;
const ASSIGN_CALL_RE = /\b(?:Object\.(?:assign|defineProperty|defineProperties|setPrototypeOf)|Reflect\.(?:set|defineProperty|deleteProperty))\s*\(\s*([A-Za-z_$][\w$]*)/g;
// Index just past the bracket that closes the one at `open`; the text's length when it never closes. With
// `pairs` (bracketPairs of the same text) it is one lookup, not a scan: a line of unclosed `x[x[x[` cannot cost
// a pass to the end of the region per bracket.
function bracketPairs(m) {
  const pairs = new Int32Array(m.length).fill(-1);
  const stack = [];
  for (let j = 0; j < m.length; j += 1) {
    if ('([{'.includes(m[j])) stack.push(j);
    else if (')]}'.includes(m[j]) && stack.length) pairs[stack.pop()] = j;
  }
  return pairs;
}
function balancedEnd(m, open, pairs) {
  if (pairs) return pairs[open] < 0 ? m.length : pairs[open] + 1;
  let depth = 0;
  for (let j = open; j < m.length; j += 1) {
    if ('([{'.includes(m[j])) depth += 1;
    else if (')]}'.includes(m[j])) { depth -= 1; if (depth === 0) return j + 1; }
  }
  return m.length;
}
// Walks the member chain after `base` (`.a`, `?.a`, `[…]`, `(…)`); returns what it does to `base`.
function memberChain(m, base, at, ops, pairs) {
  let j = at + base.length;
  let segs = 0;
  let name = null;
  let lastWasCall = false;
  const skipWs = (k) => { let x = k; while (/\s/.test(m[x] || '')) x += 1; return x; };
  for (;;) {
    let k = skipWs(j);
    let member = false;
    if (m[k] === '?' && m[k + 1] === '.' && !/\d/.test(m[k + 2] || '')) { member = true; k = skipWs(k + 2); } else if (m[k] === '.' && m[k + 1] !== '.') { member = true; k = skipWs(k + 1); }
    if (member && m[k] !== '[' && m[k] !== '(') {
      IDENT_AT_RE.lastIndex = k;
      const id = IDENT_AT_RE.exec(m);
      if (!id) break;
      name = id[0]; segs += 1; lastWasCall = false; j = k + id[0].length;
    } else if (m[k] === '[') {
      segs += 1; name = null; lastWasCall = false; j = balancedEnd(m, k, pairs);
    } else if (m[k] === '(' && segs > 0) {
      if (name !== null && VALUE_WRITES.has(name)) { if (segs > 1) ops.writes.add(base); }
      else if (name !== null && MUTATING_METHODS.has(name)) ops.writes.add(base);
      else if (name === null || !READ_METHODS.has(name)) ops.unknown.add(base);
      name = null; lastWasCall = true; j = balancedEnd(m, k, pairs);
    } else break;
  }
  if (segs === 0 || lastWasCall) return;
  if (WRITE_TAIL_RE.test(m.slice(j, j + 12)) || /(?:\+\+|--|\bdelete)\s*$/.test(m.slice(Math.max(0, at - 10), at))) ops.writes.add(base);
}
function scanMemberOps(m) {
  const ops = { writes: new Set(), unknown: new Set(), passed: new Set() };
  const pairs = bracketPairs(m);
  for (const b of m.matchAll(/(?<![\w$.#])([A-Za-z_$][\w$]*)(?=\s*(?:\?\.(?!\d)|\.(?!\.)|\[))/g)) {
    if (!GLOBAL_BASES.has(b[1]) && !EXPR_KEYWORDS.has(b[1])) memberChain(m, b[1], b.index, ops, pairs);
  }
  for (const x of m.matchAll(ASSIGN_CALL_RE)) ops.writes.add(x[1]);
  // `for (state.cur of users)`: the loop variable is a member of `state`.
  for (const x of m.matchAll(/\bfor\s*(?:await\s*)?\(\s*([A-Za-z_$][\w$]*)\s*(?:\??\.\s*[\w$]+|\[[^\]]*\])+\s+(?:of|in)\s/g)) ops.writes.add(x[1]);
  for (const c of m.matchAll(/(?<![\w$.#])(?<!\bfunction\s+)([A-Za-z_$][\w$]*)\s*\(/g)) {
    if (CALL_KEYWORDS.has(c[1]) || PURE_FREE_CALLS.has(c[1])) continue;
    const open = c.index + c[0].length - 1;
    const body = m.slice(open + 1, balancedEnd(m, open, pairs) - 1);
    let depth = 0;
    let from = 0;
    for (let i = 0; i <= body.length; i += 1) {
      if (i < body.length && '([{'.includes(body[i])) depth += 1;
      else if (i < body.length && ')]}'.includes(body[i])) depth -= 1;
      else if (i === body.length || (body[i] === ',' && depth === 0)) {
        const id = /^\s*(?:\.\.\.)?\s*([A-Za-z_$][\w$]*)\s*$/.exec(body.slice(from, i));
        if (id && !EXPR_KEYWORDS.has(id[1])) ops.passed.add(id[1]);
        from = i + 1;
      }
    }
  }
  return ops;
}
// ---- The file-wide index: what the WHOLE file assigns, writes and declares as a parameter -----------------
// Built once per file. A name the loop reads but does not assign is loop-invariant only if the file nowhere
// assigns it after its declaration (`cur = …`, `+=`, `++`, a destructuring target, `for (cur of …)`) and nowhere
// writes a member or element of it or calls a mutator on it: a closure, a helper above the loop or a statement
// after it can change it between passes. A parameter of an enclosing function stays safe (per-user paging).
function declaratorStarts(all, pairs) {
  const out = new Set();
  const ws = (j) => { let k = j; while (k < all.length && /\s/.test(all[k])) k += 1; return k; };
  for (const d of all.matchAll(/\b(?:let|var|const)\s+/g)) {
    let j = d.index + d[0].length;
    for (;;) {
      j = ws(j);
      out.add(j);
      if (all[j] === '{' || all[j] === '[') j = pairs[j] < 0 ? all.length : pairs[j] + 1;
      else {
        IDENT_AT_RE.lastIndex = j;
        const id = IDENT_AT_RE.exec(all);
        if (!id) break;
        j += id[0].length;
      }
      j = ws(j);
      if (all[j] === ':') while (j < all.length && !'=,;\n'.includes(all[j])) j += 1;
      j = ws(j);
      if (all[j] === '=' && all[j + 1] !== '=') j = initEnd(all, j + 1, pairs);
      if (all[j] !== ',') break;
      j += 1;
    }
  }
  return out;
}
// End of a declarator's initialiser: the next `,` / `;` / unmatched closer at depth 0, or a line end that
// does not continue the expression. One pass: brackets are jumped by `pairs`.
function initEnd(all, from, pairs) {
  for (let j = from; j < all.length; j += 1) {
    const ch = all[j];
    if ('([{'.includes(ch)) { if (pairs[j] < 0) return all.length; j = pairs[j]; } else if (')]}'.includes(ch) || ch === ';' || ch === ',') return j;
    else if (ch === '\n') {
      let b = j - 1; while (b >= from && /\s/.test(all[b])) b -= 1;
      let n = j + 1; while (n < all.length && /\s/.test(all[n])) n += 1;
      if (!/[=+\-*/&|?:,(]/.test(all[b] || '') && !/[.?:+\-*/&|,)]/.test(all[n] || '')) return j;
    }
  }
  return all.length;
}
function paramNames(list) {
  const out = [];
  let depth = 0;
  let from = 0;
  for (let i = 0; i <= list.length; i += 1) {
    if (i < list.length && '([{<'.includes(list[i])) depth += 1;
    else if (i < list.length && ')]}>'.includes(list[i]) && list[i - 1] !== '=') depth -= 1;
    else if (i === list.length || (list[i] === ',' && depth === 0)) {
      const seg = list.slice(from, i).replace(/^\s*(?:(?:public|private|protected|readonly)\s+)*(?:\.\.\.)?/, '').trim();
      if (/^[{[]/.test(seg)) out.push(...bindingNames(seg.slice(0, seg.search(/[}\]]\s*(?::|=|$)/) + 1 || seg.length)));
      else { const id = /^[A-Za-z_$][\w$]*/.exec(seg); if (id) out.push(id[0]); }
      from = i + 1;
    }
  }
  return out;
}
const METHOD_KEYWORDS = new Set(['if', 'for', 'while', 'switch', 'catch', 'with', 'function', 'return', 'else']);
function functionSpans(all, pairs) {
  const out = [];
  const add = (end, params) => { const open = end - 1; if (pairs[open] >= 0) out.push({ open, close: pairs[open], params: paramNames(params) }); };
  for (const x of all.matchAll(/\bfunction\b[^(){}]*\(([^()]*)\)\s*(?::[^{;=]+)?\{/g)) add(x.index + x[0].length, x[1]);
  for (const x of all.matchAll(/(?:\(([^()]*)\)|(?<![\w$.])([A-Za-z_$][\w$]*))\s*(?::[^=;{()]+)?=>\s*\{/g)) add(x.index + x[0].length, x[1] === undefined ? x[2] : x[1]);
  for (const x of all.matchAll(/(?:^|[\n;{}])\s*(?:(?:async|static|public|private|protected|get|set)\s+)*\*?\s*([A-Za-z_$][\w$]*)\s*\(([^()]*)\)\s*(?::[^{;=]+)?\{/g)) {
    if (!METHOD_KEYWORDS.has(x[1])) add(x.index + x[0].length, x[2]);
  }
  return out;
}
function buildFileIndex(masked) {
  const all = masked.join('\n');
  const pairs = bracketPairs(all);
  const lineStarts = [];
  let at = 0;
  for (const l of masked) { lineStarts.push(at); at += l.length + 1; }
  const decl = declaratorStarts(all, pairs);
  const assigned = new Set();
  for (const x of all.matchAll(ASSIGN_RE)) {
    if (!x[2]) { assigned.add(x[3] || x[5]); continue; }
    if (/^(?:const|let|var)\s/.test(x[0]) || decl.has(x.index)) continue;
    for (const n of bindingNames(x[1])) assigned.add(n);
  }
  for (const x of all.matchAll(FOR_VAR_RE)) {
    if (!/\b(?:const|let|var)\s/.test(x[0])) for (const n of bindingNames(x[1])) assigned.add(n);
  }
  return { assigned, writes: scanMemberOps(all).writes, fns: functionSpans(all, pairs), lineStarts };
}
function enclosingParams(fx, loop) {
  const from = fx.lineStarts[loop.headerStart];
  const to = fx.lineStarts[loop.end];
  const out = new Set();
  for (const f of fx.fns) if (f.open < from && f.close > to) for (const p of f.params) out.add(p);
  return out;
}

module.exports = { buildFileIndex, balancedEnd, scanMemberOps, enclosingParams };
