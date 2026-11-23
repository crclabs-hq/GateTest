'use strict';
/**
 * Python reads a test of the SAME variable guards. Only these conditions count:
 *   "X" in os.environ, os.environ.get("X"), os.getenv("X"), either `is not None`
 *   or `!= None`, and a walrus binding of the get (`(v := os.environ.get("X"))`),
 * joined by `and` (any operand guards) or `or` (EVERY operand must guard).
 * `not ...`, `"X" not in ...`, `... is None` and an `or debug` are no guard. A
 * read is guarded when it sits in the block of an `if` / `elif` / `while` header
 * with such a condition, in the body of a one-line `if COND: read`, in the first
 * branch of `read if COND else d`, or is itself the `.get(...)` test in a header.
 */
const MAX_ANCESTORS = 64;
const MAX_HEADER_LINES = 40;
const LINE_LIMIT = 1920;

function pyIndent(line) { return line.length - line.replace(/^[ \t]+/, '').length; }

function pyParents(lines) {
  const parentOf = new Int32Array(lines.length).fill(-1);
  const stack = [];
  const indents = [];
  for (let j = 0; j < lines.length; j += 1) {
    const t = lines[j].trim();
    if (!t || t.startsWith('#')) continue;
    const ind = pyIndent(lines[j]);
    indents[j] = ind;
    while (stack.length && indents[stack[stack.length - 1]] >= ind) stack.pop();
    parentOf[j] = stack.length ? stack[stack.length - 1] : -1;
    stack.push(j);
  }
  return parentOf;
}

// Split at depth-0 whole-word `word` (`and` / `or`), skipping quoted text.
function splitTop(text, word) {
  const parts = [];
  let depth = 0;
  let quote = '';
  let from = 0;
  const re = new RegExp(`^\\s${word}\\s`);
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    if (quote) { if (c === '\\') i += 1; else if (c === quote) quote = ''; continue; }
    if (c === '"' || c === '\'') quote = c;
    else if (c === '(' || c === '[' || c === '{') depth += 1;
    else if (c === ')' || c === ']' || c === '}') depth -= 1;
    else if (depth === 0 && /\s/.test(c) && re.test(text.slice(i, i + word.length + 2))) {
      parts.push(text.slice(from, i));
      from = i + word.length + 2;
      i = from - 1;
    }
  }
  parts.push(text.slice(from));
  return parts;
}

function unwrap(t) {
  let s = t.trim();
  while (s.startsWith('(') && s.endsWith(')') && balanced(s.slice(1, -1))) s = s.slice(1, -1).trim();
  return s;
}

function balanced(t) {
  let d = 0;
  for (const c of t) { if (c === '(') d += 1; else if (c === ')') { d -= 1; if (d < 0) return false; } }
  return d === 0;
}

const patternCache = new Map();
function patterns(key) {
  let p = patternCache.get(key);
  if (p) return p;
  const get = `(?:os\\.environ\\.get|os\\.getenv)\\(\\s*["']${key}["']\\s*\\)`;
  p = {
    present: [
      new RegExp(`^["']${key}["']\\s+in\\s+os\\.environ$`),
      new RegExp(`^${get}$`),
      new RegExp(`^${get}\\s+is\\s+not\\s+None$`),
      new RegExp(`^${get}\\s*!=\\s*None$`),
      new RegExp(`^\\(?\\s*[A-Za-z_]\\w*\\s*:=\\s*${get}\\s*\\)?$`),
      new RegExp(`^\\(\\s*[A-Za-z_]\\w*\\s*:=\\s*${get}\\s*\\)\\s+is\\s+not\\s+None$`),
    ],
    test: new RegExp(`^(?:not\\s+)?(?:${get}|\\(?\\s*[A-Za-z_]\\w*\\s*:=\\s*${get}\\s*\\)?)(?:\\s+is\\s+(?:not\\s+)?None|\\s*[!=]=\\s*None)?$`),
  };
  if (patternCache.size > 4000) patternCache.clear();
  patternCache.set(key, p);
  return p;
}

// Is `key` present whenever `cond` is true?
function condPresent(cond, key) {
  const t = unwrap(cond);
  const ors = splitTop(t, 'or');
  if (ors.length > 1) return ors.every((d) => condPresent(d, key));
  const ands = splitTop(t, 'and');
  if (ands.length > 1) return ands.some((c) => condPresent(c, key));
  return patterns(key).present.some((re) => re.test(t));
}

// Is a `.get(...)` of `key` an operand of `cond` — the read IS the test?
function condReads(cond, key) {
  const leaves = splitTop(unwrap(cond), 'or').flatMap((d) => splitTop(d, 'and'));
  return leaves.some((l) => patterns(key).test.test(unwrap(l)));
}

// `if COND:` header at line j: the condition (continued over later lines until
// its parentheses balance), the offset of the colon on line j (-1 when it is not
// on that line) and the last line the condition spans.
function header(lines, j) {
  const trimmed = lines[j].trim();
  const m = /^(?:if|elif|while)\b\s*([\s\S]*)$/.exec(trimmed);
  if (!m) return null;
  let text = m[1];
  let last = j;
  for (let k = j + 1; !balanced(text) && k < Math.min(lines.length, j + MAX_HEADER_LINES); k += 1) { text += ` ${lines[k].trim()}`; last = k; }
  const base = lines[j].length - lines[j].trimStart().length + trimmed.length - m[1].length;
  let depth = 0;
  let quote = '';
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    if (quote) { if (c === '\\') i += 1; else if (c === quote) quote = ''; continue; }
    if (c === '"' || c === '\'') quote = c;
    else if (c === '(' || c === '[' || c === '{') depth += 1;
    else if (c === ')' || c === ']' || c === '}') depth -= 1;
    else if (c === ':' && depth === 0 && text[i + 1] !== '=') return { cond: text.slice(0, i), colon: i < m[1].length ? base + i : -1, last };
  }
  return null;
}

// `read if COND else d`: the read is in the first branch, nothing before it at
// the same level, and the parentheses it sits in close before the `if`.
function ternaryGuard(line, start, end, key) {
  const prefix = line.slice(0, start);
  if (/\b(?:if|else|and|or|lambda)\b/.test(prefix)) return false;
  let depth = (prefix.match(/\(/g) || []).length - (prefix.match(/\)/g) || []).length;
  if (depth < 0) return false;
  const tail = line.slice(end);
  for (let i = 0; i < tail.length; i += 1) {
    const c = tail[i];
    if (c === '(') depth += 1;
    else if (c === ')') { depth -= 1; if (depth < 0) return false; }
    else if (depth === 0 && /^\sif\s/.test(tail.slice(i, i + 4))) {
      const rest = tail.slice(i + 4);
      const parts = splitTop(rest, 'else');
      return parts.length > 1 && condPresent(parts[0], key);
    }
  }
  return false;
}

// The line whose indentation is shared with the closing `):` of a multi-line
// condition is NOT the header: its `if (` opener sits above, at the same indent.
function headerLine(lines, j) {
  if (!lines[j].trim().startsWith(')')) return j;
  const ind = pyIndent(lines[j]);
  for (let k = j - 1; k >= Math.max(0, j - MAX_HEADER_LINES); k -= 1) {
    if (pyIndent(lines[k]) === ind && /^\s*(?:if|elif|while)\b/.test(lines[k])) return k;
  }
  return j;
}

function pyGuardedByBlock(lines, parentOf, i, key, start, end) {
  if (lines[i].length > LINE_LIMIT) return false;
  const own = header(lines, i);
  if (own) {
    if (own.colon >= 0 && start > own.colon && condPresent(own.cond, key)) return true;
    if ((own.colon < 0 || start <= own.colon) && condReads(own.cond, key)) return true;
  } else if (ternaryGuard(lines[i], start, end, key)) return true;
  let j = parentOf[i];
  for (let steps = 0; j >= 0 && steps <= MAX_ANCESTORS; steps += 1, j = parentOf[j]) {
    const h = header(lines, headerLine(lines, j));
    if (h && i > h.last && condPresent(h.cond, key)) return true;
  }
  return false;
}

module.exports = { pyParents, pyGuardedByBlock };
