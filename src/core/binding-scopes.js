'use strict';
/**
 * How many times is a name bound or written inside one callable's scope?
 * (Doctrine 4: the taint engine's digest rule and its function-summary rule
 * both ask this, so it has one home.)
 *
 * The taint engine keys its sets by NAME for the whole file; a name proved
 * safe in one handler must not be believed in another that binds the same
 * name differently, and a function proved digest-only must not be believed once
 * the name is rebound, shadowed by a parameter, or assigned again. The answer
 * here is deliberately over-counting: a name counts as bound by a declaration,
 * a destructuring target, a parameter list (function, arrow, method, catch), a
 * loop variable, any assignment (`=`, `+=`, `||=`, `++`) or an array/object
 * assignment target. Only "exactly one declaration and nothing else" is safe.
 *
 * Input is the string-masked source joined with "\n" (string and comment
 * bodies blanked, offsets preserved).
 */

const { BoundedLru } = require('./bounded-lru');
const CONTROL = new Set(['if', 'for', 'while', 'switch', 'catch', 'with', 'function', 'return']);
const esc = (n) => n.replace(/\$/g, '\\$');

// Matching `(` for the `)` at `close`, or -1.
function openParen(text, close) {
  let depth = 0;
  for (let i = close; i >= 0; i -= 1) {
    if (text[i] === ')') depth += 1;
    else if (text[i] === '(' && --depth === 0) return i;
  }
  return -1;
}

// Every `{ ... }` that opens a callable body: after `)` (function, method,
// arrow with parens; a control statement is not one) or after `=>`.
function callableRanges(text) {
  const ranges = [];
  const stack = [];
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    if (c === '{') {
      let k = i - 1;
      while (k >= 0 && /\s/.test(text[k])) k -= 1;
      let head = -1;
      if (text[k] === ')') {
        const open = openParen(text, k);
        const word = open > 0 ? /([\w$]+)\s*$/.exec(text.slice(Math.max(0, open - 40), open)) : null;
        if (open >= 0 && !(word && CONTROL.has(word[1]) && word[1] !== 'function')) head = open;
      } else if (text[k] === '>' && text[k - 1] === '=') {
        k -= 2;
        while (k >= 0 && /\s/.test(text[k])) k -= 1;
        head = text[k] === ')' ? openParen(text, k) : (/[\w$]/.test(text[k] || '') ? text.slice(0, k + 1).search(/[\w$]+$/) : -1);
      }
      stack.push({ open: i, head });
    } else if (c === '}') {
      const top = stack.pop();
      if (top && top.head >= 0) ranges.push({ start: top.head, end: i, open: top.open });
    }
  }
  return ranges;
}

function paramLists(text) {
  const out = [];
  const add = (re) => { for (const m of text.matchAll(re)) out.push(m[1]); };
  add(/\bfunction\b[^(]*\(([^)]*)\)/g);
  add(/\(([^()]*)\)\s*(?::[^=;{()]*)?=>/g);
  add(/(?<![\w$.])([A-Za-z_$][\w$]*)\s*=>/g);
  add(/\bcatch\s*\(([^)]*)\)/g);
  add(/(?<![\w$.])(?!(?:if|for|while|switch|with|catch|function|return)\b)[\w$]+\s*\(([^()]*)\)\s*\{/g);
  return out;
}

/**
 * `{ declarations, others }` for `name` inside `text`: declarations is how
 * many `function/class/const/let/var name` there are, others is every other way
 * the name is bound or written. Safe means declarations === 1 && others === 0.
 */
function countBindings(text, name) {
  const re = bindingRes(name);
  // Every pattern below, and every parameter list test, needs the name as a token.
  if (!re.name.test(text)) return { declarations: 0, others: 0 };
  const count = (r) => (text.match(r) || []).length;
  const declarations = count(re.decl);
  let others = count(re.destructure);
  others += count(re.bracketWrite);
  others += count(re.assign);
  others += count(re.incdec);
  others += count(re.forIn);
  for (const list of paramListsOf(text)) if (re.name.test(list)) others += 1;
  return { declarations, others };
}

// The seven RegExps for one name, built once (a file asks about the same name
// in every scope), and the parameter lists of the text last asked about (a
// text is asked about once per candidate name, and its lists do not change).
// Both are bounded: one text, and at most BINDING_RES_CAP names.
// Measured 2026-11-24: 4096 names held 42.8 MB of heap (compiled RegExps, ~10 KB per name once used), so the cap is 512
// (~5 MB), evicting the least recently used name; a name rebuilt after eviction gets the same RegExps.
const BINDING_RES_CAP = 512;
const bindingResCache = new BoundedLru({ maxEntries: BINDING_RES_CAP });
function bindingRes(name) {
  let hit = bindingResCache.get(name);
  if (hit) return hit;
  const n = esc(name);
  const tok = `(?<![\\w$.])${n}(?![\\w$])`;
  hit = {
    decl: new RegExp(`(?<![\\w$.])(?:function\\s*\\*?|class|const|let|var)\\s+${n}(?![\\w$])`, 'g'),
    destructure: new RegExp(`(?:const|let|var)\\s*[{\\[][^;]*?${tok}[^;]*?=`, 'g'),
    bracketWrite: new RegExp(`[\\[{][^;=]*?${tok}[^;=]*?[\\]}]\\s*=(?![=>])`, 'g'),
    assign: new RegExp(`(?<!(?:const|let|var)\\s+)${tok}\\s*(?:\\*\\*|<<|>>>?|&&|\\|\\||\\?\\?|[-+*/%&|^])?=(?![=>])`, 'g'),
    incdec: new RegExp(`${tok}\\s*(?:\\+\\+|--)|(?:\\+\\+|--)\\s*${tok}`, 'g'),
    forIn: new RegExp(`\\bfor\\s*\\(\\s*${tok}\\s+(?:of|in)\\b`, 'g'),
    name: new RegExp(tok),
  };
  bindingResCache.set(name, hit);
  return hit;
}
let lastParamText = null;
let lastParamLists = null;
function paramListsOf(text) {
  if (text !== lastParamText) { lastParamLists = paramLists(text); lastParamText = text; }
  return lastParamLists;
}

/**
 * Scope oracle over one file's masked text.
 *   idAt(offset)      id of the innermost callable around `offset` (-1: top level)
 *   sole(name, offset) { ok, id }: `name` has exactly one declaration and no
 *                      other binding or write in that scope (nested callables
 *                      included, which only over-counts)
 */
function bindingScopes(text) {
  const ranges = callableRanges(text);
  // Innermost callable around an offset: the containing range with the greatest start (the later one on a
  // tie). Ranges sorted by (start, index) are walked back from the last start at or before the offset, and
  // the walk stops once no earlier range reaches the offset (prefix maximum of the ends), so a file of
  // thousands of sibling functions pays O(log n) per query, not one pass over every range.
  const order = ranges.map((r, i) => i).sort((a, b) => ranges[a].start - ranges[b].start || a - b);
  const reach = [];
  order.forEach((ri, k) => { reach.push(k === 0 ? ranges[ri].end : Math.max(reach[k - 1], ranges[ri].end)); });
  const inner = (offset) => {
    let lo = 0;
    let hi = order.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (ranges[order[mid]].start <= offset) lo = mid + 1; else hi = mid;
    }
    for (let k = lo - 1; k >= 0 && reach[k] >= offset; k--) {
      if (ranges[order[k]].end >= offset) return order[k];
    }
    return -1;
  };
  return {
    idAt: inner,
    sole(name, offset) {
      const id = offset < 0 ? -1 : inner(offset);
      const scope = id === -1 ? text : text.slice(ranges[id].start, ranges[id].end + 1);
      const { declarations, others } = countBindings(scope, name);
      return { ok: declarations === 1 && others === 0, id };
    },
  };
}

// Offset of the start of each line when the lines are joined with "\n".
function lineOffsets(lines) {
  const out = [];
  let at = 0;
  for (const l of lines) { out.push(at); at += l.length + 1; }
  return out;
}

module.exports = { bindingScopes, countBindings, lineOffsets };
