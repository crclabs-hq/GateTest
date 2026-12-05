'use strict';
/**
 * Which JS/TS reads a test of the SAME variable dominates. A read is guarded when
 *   (a) the read is the test itself (an operand of an `if` / `while` condition),
 *   (b) the same statement tests it first (`X && use(X)`, `X ? use(X) : d`,
 *       `!X || use(X)`, `if (X) use(X);`, see expr.js),
 *   (c) it sits inside the block a positive test controls, or the `else` of a
 *       negative one, or
 *   (d) a negative test's block EXITS (statement.js `blockExits`) and the read
 *       follows it in the same function (inside the same `case` of a switch).
 * Proximity is not a guard.
 */
const { blockAt, MAX_ANCESTORS, UNKNOWN_BLOCK } = require('./file-ctx');
const { tokenize, unmask, condClass, factsAfter, EMPTY } = require('./expr');
const { statementStart, statementEnd, blockExits, STMT_LOOKBACK } = require('./statement');

const EXIT_START_RE = /^(?:return|throw|continue|break)(?![\w$])|^process\s*\.\s*exit\s*\(/;
const REF_HINT_RE = /process\s*\.\s*env|(?<![\w$.])env\b/;
const CASE_RE = /(?<![\w$.])(?:case|default)(?![\w$])|[{(]/g;

const srcOf = (s, a, b) => unmask(s.text.slice(a, b), s.raw.slice(a, b));

function hasRefHint(s, code) {
  return REF_HINT_RE.test(code) || (s.watchRe !== null && s.watchRe.test(code));
}

function condOf(s, open, close) {
  if (s.condCache.has(open)) return s.condCache.get(open);
  let cls = EMPTY;
  if (close - open <= 2000 && hasRefHint(s, s.text.slice(open, close))) {
    cls = condClass(tokenize(srcOf(s, open + 1, close), s.watch));
  }
  s.condCache.set(open, cls);
  return cls;
}

function addThen(s, block, key) {
  let set = s.thenGuard.get(block);
  if (!set) { set = new Set(); s.thenGuard.set(block, set); }
  set.add(key);
}

function addExit(s, block, key, at, until) {
  let m = s.exitGuard.get(block);
  if (!m) { m = new Map(); s.exitGuard.set(block, m); }
  const list = m.get(key);
  if (list) list.push({ at, until }); else m.set(key, [{ at, until }]);
}

// Where an exit guard stops covering: the end of its `case` clause inside a switch.
function guardLimit(s, gb, from) {
  if (s.kind[gb] !== 'switch') return Infinity;
  const end = s.closeAt[gb];
  if (end === -1) return from;
  CASE_RE.lastIndex = from;
  let m;
  while ((m = CASE_RE.exec(s.text)) !== null && m.index < end) {
    if (m[0] === '{') {
      const inner = s.atOpen.get(m.index);
      if (inner === undefined || s.closeAt[inner] === -1) return from;
      CASE_RE.lastIndex = s.closeAt[inner] + 1;
    } else if (m[0] === '(') {
      const close = s.paren.get(m.index);
      if (close === undefined) return from;
      CASE_RE.lastIndex = close + 1;
    } else return m.index;
  }
  return end;
}

// An exit guard dominates the later read only when its `if` is a statement of the
// block it guards, not the unbraced body of another statement. The token before
// the `if` (comments are already masked) decides:
//   `{` `}` `;` or start of file          a statement start: accepted;
//   `)`                                   accepted only when its matching `(` does not
//                                         belong to a statement header (`if` `for`
//                                         `for await` `while` `with` `switch` `catch`)
//                                         AND a newline separates it from the `if`
//                                         (`go()\nif`, ASI; `go() if` is not a statement);
//   `:`                                   accepted only as a `case` / `default` clause;
//   `=>`, a binary or unary operator, `,` `.` `?`   rejected (the `if` is not a statement);
//   `else` `do` `typeof` `void` `delete` `in` `instanceof` `new`   rejected;
//   anything else (an identifier or literal ending the previous line)   accepted (ASI).
const HEADER_KW = new Set(['if', 'for', 'while', 'with', 'switch', 'catch']);
const OPERAND_KW = new Set(['else', 'do', 'typeof', 'void', 'delete', 'in', 'instanceof', 'new']);
const CLAUSE_RE = /(?:^|[;{}\s])(?:case\b[^;{}]*|default)\s*:$/;
const WORD_BEFORE_RE = /(?:^|[^\w$.])([A-Za-z_$][\w$]*)\s*$/;

function wordBefore(text, end) {
  const m = WORD_BEFORE_RE.exec(text.slice(Math.max(0, end - 40), end));
  return m ? m[1] : '';
}

function parenBelongsToHeader(text, open) {
  const w = wordBefore(text, open);
  if (HEADER_KW.has(w)) return true;
  if (w !== 'await') return false;
  const before = text.slice(0, open).replace(/\s*await\s*$/, '');
  return wordBefore(before, before.length) === 'for';
}

function isBlockStatement(s, at) {
  const { text } = s;
  let q = at - 1;
  while (q >= 0 && /\s/.test(text[q])) q -= 1;
  if (q < 0) return true;
  const c = text[q];
  if (c === '{' || c === '}' || c === ';') return true;
  if (c === ')') {
    const open = s.parenOpenOf.get(q);
    if (open !== undefined && parenBelongsToHeader(text, open)) return false;
    return text.slice(q + 1, at).includes('\n');
  }
  if (c === ':') return CLAUSE_RE.test(text.slice(Math.max(0, q - 120), q + 1));
  if ((c === '+' || c === '-') && text[q - 1] === c) return true;
  if ('=+-*/%&|^<>!~?,.'.includes(c)) return false;
  return !OPERAND_KW.has(wordBefore(text, q + 1));
}

function analyzeHeader(s, m, ifNeg) {
  const { text } = s;
  const open = m.index + m[0].length - 1;
  const close = s.paren.get(open);
  if (close === undefined) return;
  const cls = condOf(s, open, close);
  if (cls.pos.size === 0 && cls.neg.size === 0) return;
  let j = close + 1;
  while (j < text.length && j < close + 200 && /\s/.test(text[j])) j += 1;
  let bodyEnd;
  let exits = false;
  if (text[j] === '{') {
    const body = s.atOpen.get(j);
    if (body === undefined) return;
    bodyEnd = s.closeAt[body];
    for (const k of cls.pos) addThen(s, body, k);
    if (bodyEnd !== -1 && m[1] === 'if' && cls.neg.size) ifNeg.set(bodyEnd, cls.neg);
    exits = m[1] === 'if' && cls.neg.size > 0 && blockExits(s, body);
  } else {
    bodyEnd = statementEnd(text, j);
    exits = m[1] === 'if' && cls.neg.size > 0 && EXIT_START_RE.test(text.slice(j, j + 40));
  }
  if (!exits || bodyEnd === -1 || !isBlockStatement(s, m.index)) return;
  const gb = blockAt(s, m.index);
  if (gb === UNKNOWN_BLOCK) return;
  const until = gb >= 0 ? guardLimit(s, gb, bodyEnd) : Infinity;
  for (const k of cls.neg) addExit(s, gb, k, bodyEnd, until);
}

// Reads every `if` / `while` header once and records what each one guards:
//   thenGuard  block -> keys a positive test makes present inside it;
//   exitGuard  block -> key -> [{ at, until }]: a negative test whose body LEAVES
//              the scope, so a read in [at, until) of the same function is present.
// An `else` block inherits the negative keys of the `if` it follows.
function analyzeControls(s) {
  const { text } = s;
  const ifNeg = new Map();
  const re = /\b(if|while)\s*\(/g;
  let m;
  while ((m = re.exec(text)) !== null) analyzeHeader(s, m, ifNeg);
  for (let b = 0; b < s.kind.length; b += 1) {
    if (s.kind[b] !== 'else') continue;
    let q = s.elseAt[b] - 1;
    while (q >= 0 && /\s/.test(text[q])) q -= 1;
    const keys = text[q] === '}' ? ifNeg.get(q) : undefined;
    if (keys) for (const k of keys) addThen(s, b, k);
  }
}

// Is the same statement's own earlier text a test that covers the read?
function statementGuarded(s, p, key) {
  const base = statementStart(s, p);
  const needle = key[0] === '@' ? key.slice(1) : key;
  if (!s.text.slice(base, p).includes(needle)) return false;
  return factsAfter(tokenize(srcOf(s, base, p), s.watch)).has(key);
}

// The read IS a test: a direct operand of an `if` / `while` condition, however
// the condition is broken across lines (`if (\n  a &&\n  X\n)`): its neighbours
// are the condition's open paren or `&&` / `||` / `??` / `!`, and the condition's
// close paren or `&&` / `||` / `??`. A read passed to a call inside the condition
// (`if (check(X))`) is not an operand.
function conditionOperand(s, p, endP) {
  const { text } = s;
  const lo = Math.max(0, p - STMT_LOOKBACK);
  const win = text.slice(lo, p);
  // `Boolean(a || process.env.X)` coerces to a flag: unset reads as false.
  const re = /\b(?:if|while|Boolean)\s*\(/g;
  let found = null;
  let m;
  while ((m = re.exec(win)) !== null) {
    const open = lo + m.index + m[0].length - 1;
    const close = s.paren.get(open);
    if (close !== undefined && close >= endP) found = { open, close };
  }
  if (!found) return false;
  let depth = 0;
  for (let k = found.open + 1; k < p; k += 1) {
    const c = text.charCodeAt(k);
    if (c === 40) depth += 1; else if (c === 41) depth -= 1;
  }
  if (depth !== 0) return false;
  const lead = text.slice(Math.max(found.open + 1, p - 12), p).trimEnd();
  if (lead !== '' && !/(?:&&|\|\||\?\?|!)$/.test(lead)) return false;
  let k = endP;
  while (k < found.close && /\s/.test(text[k])) k += 1;
  if (text[k] === ',') { k += 1; while (k < found.close && /\s/.test(text[k])) k += 1; } // prettier's trailing comma
  return k === found.close || /^(?:&&|\|\||\?\?)/.test(text.slice(k, k + 2));
}

// Does a test of `key` DOMINATE the read at `p`? See the file header. Reads whose
// block nesting is too deep to walk are never judged guarded.
function dominated(s, p, key, endP) {
  if (statementGuarded(s, p, key) || conditionOperand(s, p, endP)) return true;
  let cur = blockAt(s, p);
  if (cur === UNKNOWN_BLOCK) return false;
  let crossed = false;
  for (let steps = 0; steps <= MAX_ANCESTORS; steps += 1) {
    const then = s.thenGuard.get(cur);
    if (then && then.has(key)) return true;
    if (!crossed) {
      const list = (s.exitGuard.get(cur) || new Map()).get(key);
      if (list && list.some((g) => g.at <= p && p < g.until)) return true;
    }
    if (cur === -1) return false;
    if (s.kind[cur] === 'func') crossed = true;
    cur = s.parent[cur];
  }
  return false;
}

module.exports = { analyzeControls, dominated };
