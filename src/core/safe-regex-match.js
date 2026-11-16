'use strict';
/**
 * Our own regex matcher for a pattern taken from a SCANNED repository
 * (parser: src/core/safe-regex-parse.js). The pattern is never handed to the
 * JavaScript regex engine: it is compiled to a Thompson NFA and run by
 * state-set simulation, O(states x input length), with no backtracking and no
 * recursion on the input. `.test()` semantics (search anywhere; ^ only at 0, $
 * only at the very end, no `m` flag) are honoured, with the `i`, `s` and `u`
 * flags. `m`, back-references, lookaround and everything the parser refuses
 * make the pattern "not verifiable": compileRegex returns null.
 *
 * Bounds: pattern <= 200 characters, <= 2,000 NFA states (counted quantifiers
 * are expanded), input <= 1,000 characters.
 * `i` folds ASCII case only. Patterns are ASCII-only (the parser refuses
 * anything else, and `iu`); the differential test in tests/rules-security-safe-regex.test.js
 * compares this matcher with the real engine on thousands of generated cases.
 */

const { parseRegex, Unsupported } = require('./safe-regex-parse');

const MAX_STATES = 2000;
const MAX_INPUT = 1000;
const WHITESPACE = [[9, 13], [32, 32], [160, 160], [0x1680, 0x1680], [0x2000, 0x200a], [0x2028, 0x2029], [0x202f, 0x202f], [0x205f, 0x205f], [0x3000, 0x3000], [0xfeff, 0xfeff]];
const SET_RANGES = { d: [[48, 57]], w: [[48, 57], [65, 90], [95, 95], [97, 122]], s: WHITESPACE };

const inRanges = (code, ranges) => ranges.some(([lo, hi]) => code >= lo && code <= hi);
const isLineTerminator = (c) => c === 10 || c === 13 || c === 0x2028 || c === 0x2029;

function setMatches(set, code) {
  const base = SET_RANGES[set.toLowerCase()];
  return set === set.toLowerCase() ? inRanges(code, base) : !inRanges(code, base);
}

/** Does the class (before negation) contain this code? */
function classHas(cls, code) {
  return inRanges(code, cls.ranges) || cls.sets.some((s) => setMatches(s, code));
}

/** A predicate on a character code for one `char` node. */
function charTest(node, flags) {
  if (node.dot) return flags.s ? () => true : (c) => !isLineTerminator(c);
  const cls = node.cls;
  const raw = (c) => classHas(cls, c);
  const folded = (c) => {
    // Only ASCII characters fold (plain `i` never maps a non-ASCII character onto an ASCII one).
    if (raw(c) || c >= 128) return raw(c);
    const ch = String.fromCodePoint(c);
    const variants = [ch.toLowerCase(), ch.toUpperCase()].filter((v) => v !== ch && [...v].length === 1);
    return variants.some((v) => raw(v.codePointAt(0)));
  };
  const has = flags.i ? folded : raw;
  return cls.neg ? (c) => !has(c) : has;
}

const CHAR = 0;
const SPLIT = 1;
const START = 2;
const END = 3;
const MATCH = 4;

/** Compile the AST into parallel state arrays, continuation-passing from the right. */
function buildNfa(ast, flags) {
  const kind = [];
  const test = [];
  const out = [];
  const out1 = [];
  const add = (k, t, o, o1) => {
    if (kind.length >= MAX_STATES) throw new Unsupported('too many states');
    kind.push(k); test.push(t); out.push(o); out1.push(o1);
    return kind.length - 1;
  };
  const compile = (node, next) => {
    switch (node.t) {
      case 'char': return add(CHAR, charTest(node, flags), next, -1);
      case 'start': return add(START, null, next, -1);
      case 'end': return add(END, null, next, -1);
      case 'seq': return node.items.reduceRight((cur, item) => compile(item, cur), next);
      case 'alt': return node.alts.map((a) => compile(a, next)).reduceRight((rest, start) => add(SPLIT, null, start, rest));
      default: return compileRep(node, next);
    }
  };
  const compileRep = (node, next) => {
    let cur;
    if (node.max === Infinity) {
      const loop = add(SPLIT, null, -1, next);
      out[loop] = compile(node.node, loop);
      cur = loop;
    } else {
      cur = next;
      for (let k = node.min; k < node.max; k++) cur = add(SPLIT, null, compile(node.node, cur), next);
    }
    for (let k = 0; k < node.min; k++) cur = compile(node.node, cur);
    return cur;
  };
  const match = add(MATCH, null, -1, -1);
  const start = compile(ast, match);
  return { kind, test, out, out1, start, match };
}

/** Add `state` and everything reachable by empty moves at position `pos` into `list`. */
function closure(nfa, state, pos, end, list, seen, stamp, stack) {
  stack.push(state);
  while (stack.length) {
    const s = stack.pop();
    if (seen[s] === stamp) continue;
    seen[s] = stamp;
    const k = nfa.kind[s];
    if (k === SPLIT) { stack.push(nfa.out1[s], nfa.out[s]); }
    else if (k === START) { if (pos === 0) stack.push(nfa.out[s]); }
    else if (k === END) { if (pos === end) stack.push(nfa.out[s]); }
    else list.push(s);
  }
}

function simulate(nfa, codes) {
  const seen = new Int32Array(nfa.kind.length).fill(-1);
  const stack = [];
  const end = codes.length;
  let cur = [];
  let stamp = 0;
  for (let pos = 0; pos <= end; pos++) {
    closure(nfa, nfa.start, pos, end, cur, seen, stamp, stack); // search: a new attempt at every position
    if (cur.includes(nfa.match)) return true;
    if (pos === end) break;
    const next = [];
    stamp++;
    for (const s of cur) if (nfa.kind[s] === CHAR && nfa.test[s](codes[pos])) closure(nfa, nfa.out[s], pos + 1, end, next, seen, stamp, stack);
    cur = next;
  }
  return false;
}

/** Every alternative begins with ^ and ends with $ (the pattern cannot match a substring); a lone group is looked through. */
function fullyAnchored(ast) {
  if (ast.t === 'alt') return ast.alts.every(fullyAnchored);
  if (ast.t !== 'seq' || ast.items.length === 0) return false;
  if (ast.items.length === 1 && (ast.items[0].t === 'seq' || ast.items[0].t === 'alt')) return fullyAnchored(ast.items[0]);
  return ast.items[0].t === 'start' && ast.items[ast.items.length - 1].t === 'end';
}

/**
 * @param {string} source regex literal source (between the slashes)
 * @param {string} flags
 * @returns {{test: (s: string) => boolean|null, anchored: boolean}|null} null when not verifiable
 */
function compileRegex(source, flags = '') {
  try {
    const { ast, flags: f } = parseRegex(source, flags);
    const nfa = buildNfa(ast, f);
    return {
      anchored: fullyAnchored(ast),
      test(str) {
        const codes = f.u ? Array.from(String(str), (c) => c.codePointAt(0)) : Array.from({ length: String(str).length }, (_, i) => String(str).charCodeAt(i));
        return codes.length > MAX_INPUT ? null : simulate(nfa, codes);
      },
    };
  } catch (e) {
    if (e instanceof Unsupported) return null;
    throw e;
  }
}

module.exports = { compileRegex, MAX_STATES, MAX_INPUT };
