/**
 * N+1 module, per-item value analysis: which values a loop reads are positively safe (see analyseLoop).
 * Split out of ../n-plus-one.js; behaviour is unchanged.
 */


// ---- Per-item values: UNKNOWN MEANS PER-ITEM ---------------------------------------------------
// Inside a candidate loop (`while`, `do`, `for (;;)`), a value is SAFE only when it is positively one of:
// a literal; a variable the loop never assigns (loop-invariant); a variable the loop assigns only from safe
// values (the page-advance variable `skip += 50`, a cursor taken from the fetched batch, the batch itself
// and whatever is derived from it). ANY other value assigned in the loop body or its condition is per-item:
// a helper call result (`await nextUser()`), `it.next().value`, `q.dequeue()`, `rows.slice(n, n + 1)[0]`,
// `rows[i]`, a destructuring of any of them. The fixed point is computed ONCE per loop (one scan of its
// assignments, a Set, bounded sweeps) and every query in the loop reuses it; past the caps nothing is
// proven and the finding stays an error.
// `_walk` stops a loop's body at 200 lines, so a loop region is at most that long unless its header itself
// spans lines; the cap is that same 200 (a region past it is never proven: the finding stays an error).
const LOOP_REGION_MAX_LINES = 200;
const LOOP_ASSIGN_MAX = 400;
// Bracket matching is linear per bracket: past this many characters (a minified line) nothing is proven.
const LOOP_REGION_MAX_CHARS = 24000;
const LOOP_SWEEP_MAX = 12;
const EXPR_KEYWORDS = new Set(['await', 'new', 'typeof', 'void', 'in', 'of', 'instanceof', 'true', 'false', 'null', 'undefined', 'NaN', 'Infinity', 'async', 'function', 'return', 'as']);
const PURE_FREE_CALLS = new Set(['Math', 'Number', 'String', 'Boolean', 'parseInt', 'parseFloat', 'BigInt', 'Date', 'Array', 'Object', 'JSON',
  'eq', 'ne', 'gt', 'gte', 'lt', 'lte', 'and', 'or', 'not', 'inArray', 'notInArray', 'like', 'ilike', 'between', 'isNull', 'isNotNull', 'sql', 'desc', 'asc']);
const PURE_METHODS = new Set(['map', 'filter', 'flatMap', 'some', 'every', 'join', 'includes', 'concat', 'toISOString', 'getTime', 'toString',
  'trim', 'toLowerCase', 'toUpperCase', 'floor', 'ceil', 'round', 'abs', 'min', 'max', 'keys', 'values', 'sql', 'raw', 'isArray', 'from']);
// Builder methods of a query CHAIN (`db.select().from(t).where(...).limit(n)`): the chain is judged by its
// arguments, never by these names.
const CHAIN_METHODS = new Set(['from', 'where', 'and', 'or', 'limit', 'offset', 'orderBy', 'groupBy', 'having', 'innerJoin', 'leftJoin', 'rightJoin',
  'fullJoin', 'join', 'select', 'set', 'values', 'returning', 'execute', 'then', 'catch', 'finally', 'onConflictDoUpdate', 'onConflictDoNothing', 'distinct',
  'whereIn', 'whereNotIn', 'andWhere', 'orWhere', 'orderByRaw', 'skip', 'take', 'lean', 'exec', 'with', 'for', 'all', 'get', 'first']);
// What a method may do to the object it is called on. A mutator makes its base per-item; a method that is
// neither a mutator nor a reader is UNKNOWN and does the same (an iterator's `next()`, `hasNext()`).
const MUTATING_METHODS = new Set(['pop', 'shift', 'splice', 'sort', 'reverse', 'fill', 'copyWithin', 'delete', 'clear', 'assign']);
// `list.push(v)`, `unshift`, `add`, `set(k, v)`, `append` on a bare name add what they are GIVEN: judged by the value pushed
// (PUSH_RE), so `frontier.push(kid.id)` of a fetched batch stays safe and `ids.push(users[k++].id)` is per-item.
// Anything deeper than `base.push(` (`state.items.push(…)`) is a write to the base.
const VALUE_WRITES = new Set(['push', 'unshift', 'add', 'set', 'append']);
const READ_METHODS = new Set([...PURE_METHODS, 'slice', 'at', 'find', 'findLast', 'findIndex', 'findLastIndex', 'indexOf', 'lastIndexOf', 'forEach', 'entries', 'has',
  'get', 'reduce', 'reduceRight', 'flat', 'toSorted', 'toReversed', 'toSpliced', 'with', 'startsWith', 'endsWith', 'split', 'replace', 'replaceAll', 'match',
  'substring', 'substr', 'charAt', 'padStart', 'padEnd', 'toFixed', 'localeCompare', 'toLocaleString', 'valueOf']);
const GLOBAL_BASES = new Set(['Math', 'JSON', 'Object', 'Array', 'Number', 'String', 'Date', 'console', 'Promise', 'process', 'Reflect', 'BigInt', 'Boolean',
  'Symbol', 'Buffer', 'Intl', 'Set', 'Map', 'WeakMap', 'globalThis', 'window', 'document']);
const CALL_KEYWORDS = new Set(['if', 'for', 'while', 'switch', 'catch', 'function', 'return', 'typeof', 'await', 'void', 'super', 'import', 'delete', 'throw',
  'in', 'of', 'else', 'do', 'async', 'yield', 'case', 'knex', 'db', 'getRepository']);

const MAX_TEMPLATE_DEPTH = 64;

// Source text with comments and string contents removed; a template literal keeps only its `${…}` expressions.
function codeOnly(src, templateDepth = 0) {
  if (templateDepth >= MAX_TEMPLATE_DEPTH) return ' this ';
  let out = '';
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (ch === '/' && src[i + 1] === '/') { while (i < src.length && src[i] !== '\n') i += 1; out += '\n'; continue; }
    if (ch === '/' && src[i + 1] === '*') { const e = src.indexOf('*/', i + 2); i = e < 0 ? src.length : e + 1; out += ' '; continue; }
    if (ch === '\'' || ch === '"') {
      for (i += 1; i < src.length && src[i] !== ch && src[i] !== '\n'; i += 1) if (src[i] === '\\') i += 1;
      out += ' 0 ';
      continue;
    }
    if (ch === '`') {
      out += ' 0 ';
      for (i += 1; i < src.length && src[i] !== '`'; i += 1) {
        if (src[i] === '\\') { i += 1; continue; }
        if (src[i] === '$' && src[i + 1] === '{') {
          let depth = 1;
          const from = i + 2;
          for (i += 2; i < src.length && depth > 0; i += 1) { if (src[i] === '{') depth += 1; else if (src[i] === '}') depth -= 1; }
          out += ` ( ${codeOnly(src.slice(from, i - 1), templateDepth + 1)} ) `;
          i -= 1;
        }
      }
      continue;
    }
    out += ch;
  }
  return out;
}
const TOKEN_RE = /[A-Za-z_$][\w$]*|\d[\w.]*|\.\.\.|\?\.|=>|\S/g;

// True when EVERY value the expression reads is safe: no unsafe variable, no `this`, no call to an unknown
// function or method, no index other than a literal or `x[x.length - 1]`.
function exprIsSafe(rawExpr, unsafe, self, chain = false) {
  const text = codeOnly(rawExpr);
  const local = new Set();
  for (const m of text.matchAll(/\(([^()]*)\)\s*=>|([A-Za-z_$][\w$]*)\s*=>|\bfunction\s*[\w$]*\s*\(([^()]*)\)/g)) {
    for (const n of (m[1] || m[2] || m[3] || '').match(/[A-Za-z_$][\w$]*/g) || []) local.add(n);
  }
  const toks = text.match(TOKEN_RE) || [];
  for (let k = 0; k < toks.length; k += 1) {
    const v = toks[k];
    const prev = toks[k - 1];
    const next = toks[k + 1];
    if (/^[A-Za-z_$]/.test(v)) {
      if (prev === '.' || prev === '?.') {
        if (next === '(' && !PURE_METHODS.has(v) && !(chain && CHAIN_METHODS.has(v)) && !(v === 'at' && toks[k + 2] === '-' && toks[k + 3] === '1')) return false;
      } else if (v === 'this') return false; // the receiver's state is unknowable from here
      else if (EXPR_KEYWORDS.has(v)) continue;
      else if (next === ':' && (prev === '{' || prev === ',')) continue;
      else if (next === '(' && !local.has(v)) { if (!PURE_FREE_CALLS.has(v)) return false; }
      else if (unsafe.has(v) && v !== self && !local.has(v)) return false;
    } else if (v === '[' && prev !== undefined && (/^[\w$]/.test(prev) || prev === ')' || prev === ']') && !EXPR_KEYWORDS.has(prev)) {
      let depth = 1;
      let j = k + 1;
      for (; j < toks.length && depth > 0; j += 1) { if (toks[j] === '[') depth += 1; else if (toks[j] === ']') depth -= 1; }
      const inner = toks.slice(k + 1, j - 1);
      const literal = inner.length === 1 && /^\d/.test(inner[0]);
      const last = inner.length >= 4 && inner[inner.length - 1] === '1' && inner[inner.length - 2] === '-' && inner[inner.length - 3] === 'length' && inner[inner.length - 4] === '.';
      if (!literal && !last) return false;
      if (last && inner.slice(0, -4).some((t) => unsafe.has(t) && t !== self)) return false;
      k = j - 1;
    }
  }
  return true;
}

// Names bound by an assignment target: `x`, `{ id: uid, name }`, `[a, b]` (a key before `:` is not a binding).
function bindingNames(lhs) {
  const t = lhs.trim();
  if (!/^[{[]/.test(t)) return [t];
  return [...t.matchAll(/([A-Za-z_$][\w$]*)(\s*:)?/g)].filter((m) => !m[2]).map((m) => m[1]);
}
const ASSIGN_RE = /(?<![\w$.])(?:(?:const|let|var)\s+)?(\{[^{}]*\}|\[[^[\]]*\]|[A-Za-z_$][\w$]*)\s*(?::\s*[\w$.<>[\]| ]+?\s*)?(\+=|-=|\*=|\/=|%=|\*\*=|\?\?=|\|\|=|&&=|=)(?![=>])|(?<![\w$.])([A-Za-z_$][\w$]*)\s*(\+\+|--)|(?:\+\+|--)\s*([A-Za-z_$][\w$]*)/g;
const FOR_VAR_RE = /\bfor\s*(?:await\s*)?\(\s*(?:(?:const|let|var)\s+)?(\{[^{}]*\}|\[[^[\]]*\]|[A-Za-z_$][\w$]*)\s+(of|in)\s+/g;
const PUSH_RE = /(?<![\w$.])([A-Za-z_$][\w$]*)\s*\.\s*(?:push|add|unshift|set|append)\s*\(/g;

// The end of a call's arguments: the unmatched `)` after `from`.
function argsEnd(text, from) {
  let depth = 0;
  for (let j = from; j < text.length; j += 1) {
    if ('([{'.includes(text[j])) depth += 1;
    else if (')]}'.includes(text[j])) { depth -= 1; if (depth < 0) return j; }
  }
  return text.length;
}

// The expression an assignment writes: from `from` to a `;`, an unmatched `)`/`}`/`]`, or a line end at depth 0.
function rhsEnd(text, from) {
  let depth = 0;
  for (let j = from; j < text.length; j += 1) {
    const ch = text[j];
    if ('([{'.includes(ch)) depth += 1;
    else if (')]}'.includes(ch)) { depth -= 1; if (depth < 0) return j; }
    else if (ch === ';' && depth === 0) return j;
    else if (ch === ',' && depth === 0) return j;
    else if (ch === '\n' && depth === 0) {
      const before = text.slice(from, j).trimEnd();
      const after = text.slice(j + 1).trimStart();
      if (!/[=+\-*/&|?:,(]$/.test(before) && !/^[.?:+\-*/&|,)]/.test(after)) return j;
    }
  }
  return text.length;
}

module.exports = { EXPR_KEYWORDS, PURE_FREE_CALLS, MUTATING_METHODS, VALUE_WRITES, READ_METHODS, GLOBAL_BASES, CALL_KEYWORDS, bindingNames, ASSIGN_RE, FOR_VAR_RE, LOOP_REGION_MAX_LINES, LOOP_ASSIGN_MAX, LOOP_REGION_MAX_CHARS, LOOP_SWEEP_MAX, codeOnly, TOKEN_RE, exprIsSafe, PUSH_RE, argsEnd, rhsEnd };
