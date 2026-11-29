'use strict';
/**
 * Does an added assertion RUN? (assertion-removed: a removed assertion settles as moved or replaced only when it does.)
 * A list of dead forms is never complete, so a moved copy needs POSITIVE proof: a live test or hook body (or a for / forEach /
 * `if <name>` / called helper inside it), nothing that skips or exits before it, an unshadowed subject, `expect` not redefined.
 * Python: a `def test_*`, not nested, no skip decorator. An in-place replacement inherits the frames of the line it replaces
 * (`replacementDead`). The structure is read from the head file when readable, else from the hunk: a hunk from line 1 gets the
 * full proof, any other hunk fires only for what its visible lines prove dead (unknown settles as moved). Pure.
 */
const { maskSource } = require('./source-strip');
const { changeRun } = require('./test-integrity-lang');

const squash = (s) => s.replace(/\s+/g, '');
const PLAIN_COND_RE = /^[A-Za-z_$][\w$]*(?:\s*\.\s*[A-Za-z_$][\w$]*)*$/;
const CONSTANT_WORDS = new Set(['true', 'false', 'null', 'undefined', 'NaN', 'Infinity', 'this', 'void', 'typeof', 'new']);
const TEST_MODS = new Set(['each', 'only', 'concurrent']);
const DESCRIBE_MODS = new Set(['each', 'only', 'concurrent', 'sequential', 'shuffle']);
const CALLBACK_END_RE = /(?:=>|\bfunction\b[^()]*\([^()]*\))$/;
const FN_HEADER_RES = [
  /^(?:export\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)\s*\([^()]*\)$/,
  /^(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:function\s*[\w$]*\s*\([^()]*\)|\([^()]*\)\s*=>|[A-Za-z_$][\w$]*\s*=>)$/,
];
const FOREACH_RE = /^[A-Za-z_$][\w$]*(?:\s*\.\s*[A-Za-z_$][\w$]*|\([^()]*\))*\s*\.\s*forEach\s*\(\s*(?:async\s+)?(?:function\s*\([^()]*\)|\([^()]*\)\s*=>|[A-Za-z_$][\w$]*\s*=>)$/;
// A statement that ends the test body, or the test, before a later line runs.
const JS_DEAD_RE = /(?<![\w$.])(?:return|throw)\b|\.\s*skip\s*\(|(?<![\w$.])(?:skip|pending)\s*\(|process\s*\.\s*exit\s*\(|(?<![\w$.])exit\s*\(/;
const PY_DEAD_RE = /^\s*(?:return\b|raise\b|pytest\.skip\s*\(|self\.skipTest\s*\(|sys\.exit\s*\(|exit\s*\(|os\._exit\s*\()/;
const PY_SKIP_DECORATOR_RE = /^\s*@.*(?:skip|xfail)/i;

/** Balanced `(...)` starting at `s[open]`; the index after it, or -1. */
/** Text before the first `.`, without the blanks beside it (a split on blanks-dot-blanks rescans a blank run from every start). */
function beforeDot(s) {
  const i = s.indexOf('.');
  return i < 0 ? s : s.slice(0, i).trimEnd();
}

function skipParens(s, open) {
  let d = 0;
  for (let k = open; k < s.length; k += 1) {
    if (s[k] === '(') d += 1;
    else if (s[k] === ')' && (d -= 1) === 0) return k + 1;
  }
  return -1;
}

/** Parse `name(.mod(...)?)*(` and return the modifiers, or null when the header is not that call. */
function callHead(header, names, allowed) {
  const m = new RegExp(`^(?:await\\s+)?(${names})\\b`).exec(header);
  if (!m) return null;
  let pos = m[0].length;
  for (;;) {
    const mm = /^\s*\.\s*([A-Za-z_$][\w$]*)/.exec(header.slice(pos));
    if (!mm) break;
    if (!allowed.has(mm[1])) return null;
    pos += mm[0].length;
    if (mm[1] === 'each' && /^\s*\(/.test(header.slice(pos))) {
      const open = pos + header.slice(pos).indexOf('(');
      const end = skipParens(header, open);
      // An empty literal table runs nothing; a table the file builds elsewhere is not judged here.
      if (end < 0 || /^\[\s*\]$/.test(header.slice(open + 1, end - 1).trim())) return null;
      pos = end;
    }
  }
  return /^\s*\(/.test(header.slice(pos)) ? header.slice(pos) : null;
}

const CONST_WORDS_OK = new Set(['true', 'false', 'null', 'undefined', 'NaN', 'Infinity', 'typeof', 'void']);
/** Is `name` bound anywhere in the file to a literal or an expression of literals only (so an `if (name)` is decided before it runs)? */
function literalBound(lines, name) {
  const re = new RegExp(`(?<![\\w$.])${name.replace(/\$/g, '\\$')}\\s*=(?!=)\\s*([^;\\n]*)`, 'g');
  for (const m of lines.join('\n').matchAll(re)) {
    const rhs = m[1].trim();
    if (!rhs || /^[{[]/.test(rhs)) return true;
    const ids = rhs.replace(/^(?:(?:Boolean|Number|String)\s*\()+/, '').replace(/(['"`]).*?\1/g, '0').match(/[A-Za-z_$][\w$]*/g) || [];
    if (ids.every((w) => CONST_WORDS_OK.has(w))) return true;
  }
  // `const { ok } = { ok: false }` / `const [ok] = [false]`: bound by destructuring from a literal.
  const des = new RegExp(`\\b(?:const|let|var)\\s*[{[][^=;]*(?<![\\w$.])${name.replace(/\$/g, '\\$')}(?![\\w$])[^=;]*[}\\]]\\s*=\\s*[{[]`);
  return des.test(lines.join('\n'));
}

const WRAPPER_FNS = new Set(['Boolean', 'Number', 'String']);
const DEFERRED_RE = /(?<![\w$.])(?:setTimeout|setInterval|setImmediate|queueMicrotask|requestAnimationFrame)\s*\(|(?<![\w$])process\s*\.\s*nextTick\s*\(|\.\s*(?:addEventListener|addListener|on|once)\s*\(/;
// A statement that ends the body, or the test, before a later line runs (an unconditional one: `if (x) return` starts with `if`).
const DEAD_STATEMENT_RE = /^(?:return|throw)\b|^(?:this|t|test|ctx|context)\s*\.\s*(?:skip|fixme)\s*\(\s*\)|^(?:skip|pending)\s*\(|^process\s*\.\s*exit\s*\(|^exit\s*\(/;

/** Is this constant condition text decided before it runs (no identifier but literals, a literal-bound name, `false &&`)? */
function constantCond(body, lines) {
  const ids = (body.replace(/(['"`]).*?\1/g, '0').match(/[A-Za-z_$][\w$]*/g) || []).filter((w) => !WRAPPER_FNS.has(w));
  if (ids.every((w) => CONST_WORDS_OK.has(w))) return true;
  if (/&&\s*(?:false|0|null|undefined|NaN)\s*$/.test(body)) return true;
  return PLAIN_COND_RE.test(body) && literalBound(lines, beforeDot(body));
}

const FAKE_TIMERS_RE = /\buseFakeTimers\s*\(|\.\s*(?:runAllTimers|runOnlyPendingTimers|advanceTimersByTime|advanceTimersToNextTimer|runAllTicks)\s*\(/;
const COMPLETES_RE = /(?<![\w$.])(?:done|resolve|next)\s*\(/;
/** A timer callback is live when fake timers are in the file's view, or its own body calls done / resolve / next. */
function timersLive(ctx, from, expr) {
  if (ctx.some((l) => FAKE_TIMERS_RE.test(l))) return true;
  if (from < 0 || from >= ctx.length) return false;
  const to = expr ? from : closeLine(ctx, from);
  return ctx.slice(from, Math.min(to, ctx.length - 1) + 1).some((l) => COMPLETES_RE.test(l));
}

/**
 * Positive knowledge that a block the added lines open never runs its body, or runs it later: a timer, a listener, an un-awaited
 * promise callback, a skipped test, a constant `if` / `while`, a loop over nothing, a method on an empty literal. Anything else
 * (an unknown callee such as waitFor, act, test.step, retry, a cy chain) is UNKNOWN and the replacement inherits its frames.
 * `inPromise`: the frame sits inside a `new Promise(` executor, where a timer callback is awaited by whoever awaits the promise.
 */
function deadByName(h, lines, inPromise, timersOk = false) {
  if (/\.\s*(?:skip|todo|fixme)\b|^x(?:it|describe|test)\b|\bof\s*\[\s*\]\s*\)$|^\[\s*\]\s*\.|\.\s*each\s*\(\s*\[\s*\]\s*\)/.test(h)) return true;
  const loop = /^while\s*\((.*)\)$/.exec(h);
  if (loop && /^(?:false|0|null|undefined)$/.test(loop[1].trim())) return true;
  const cond = /^if\s*\((.*)\)$/.exec(h);
  if (cond) return constantCond(cond[1].trim(), lines);
  if (/^cy\s*\./.test(h) || inPromise) return false;
  if (DEFERRED_RE.test(h)) return !timersOk;
  const then = /\.\s*(?:then|catch|finally)\s*\(/.exec(h);
  if (!then) return false;
  const before = h.slice(0, then.index);
  return !/(?<![\w$.])(?:await|return|yield)\b|(?<![=!<>])=(?![=>])/.test(before);
}

/** What a block opened by `header` is, for the proof: describe, test, loop, foreach, if, func (with its name) or unknown. */
function classify(header, lines = []) {
  const h = header.replace(/\s+/g, ' ').trim();
  const optionOff = /\b(?:skip|todo|fixme)\s*:/.test(h);
  // Playwright: `test.describe(...)` (serial / parallel / only) is a describe; `test.beforeEach(...)` and its kin are hooks.
  if (/^(?:await\s+)?test\s*\.\s*describe(?:\s*\.\s*(?:serial|parallel|only))*\s*\(/.test(h)) return !optionOff && CALLBACK_END_RE.test(h) ? { kind: 'describe' } : { kind: 'unknown' };
  if (/^(?:await\s+)?test\s*\.\s*(?:beforeEach|afterEach|beforeAll|afterAll)\s*\(/.test(h)) return CALLBACK_END_RE.test(h) ? { kind: 'test', hook: true } : { kind: 'unknown' };
  const test = callHead(h, 'it|test', TEST_MODS);
  if (test !== null) return !optionOff && CALLBACK_END_RE.test(h) ? { kind: 'test' } : { kind: 'unknown' };
  // A hook runs only with the tests of its describe (`hookLive` asks whether it has a live one).
  const hook = callHead(h, 'before|after|beforeEach|afterEach|beforeAll|afterAll', new Set());
  if (hook !== null) return CALLBACK_END_RE.test(h) ? { kind: 'test', hook: true } : { kind: 'unknown' };
  const desc = callHead(h, 'describe|suite|context', DESCRIBE_MODS);
  if (desc !== null) return !optionOff && CALLBACK_END_RE.test(h) ? { kind: 'describe' } : { kind: 'unknown' };
  for (const re of FN_HEADER_RES) {
    const m = re.exec(h);
    if (m) return { kind: 'func', name: m[1] };
  }
  if (FOREACH_RE.test(h)) return { kind: 'foreach' };
  if (/^for\s*(?:await\s*)?\(/.test(h) && h.endsWith(')')) {
    const dead = /\bof\s*\[\s*\]\s*\)$/.test(h) || /^for\s*\(\s*[^;]*;\s*(?:false|0|null|undefined)\s*;/.test(h);
    return dead ? { kind: 'unknown' } : { kind: 'loop' };
  }
  const cond = /^if\s*\(\s*([^()]*?)\s*\)$/.exec(h);
  const root = cond && beforeDot(cond[1]);
  if (cond && PLAIN_COND_RE.test(cond[1]) && !CONSTANT_WORDS.has(root) && !literalBound(lines, root)) return { kind: 'if' };
  return { kind: 'unknown' };
}

const BLOCK_END_RE = /(?:\)|=>|\belse|\btry|\bfinally|\bdo)$/;
const OPERATOR_END_RE = /[,+\-*/%&|^=<>?:.([]$/;

/**
 * Walk masked `lines` from the start to line `upTo` (0-based, exclusive): the open blocks at that point, each with its header
 * text and the statements completed directly inside it. `underflow` is true when a block closed that this text never saw open.
 */
function scanFrames(lines, upTo, partial = false) {
  const stack = [{ header: '', line: -1, done: [], buf: '', paren: 0 }];
  let underflow = false;
  // Every line but the last is complete; `partial` marks a last line cut off at a call (no statement break after it).
  const text = lines.slice(0, upTo).join('\n') + (partial ? '' : '\n');
  const lineAt = [];
  let ln = 0;
  for (let k = 0; k < text.length; k += 1) { lineAt[k] = ln; if (text[k] === '\n') ln += 1; }
  const top = () => stack[stack.length - 1];
  const end = (f) => { if (f.buf.trim()) f.done.push(f.buf.trim()); f.buf = ''; };
  // A braceless arrow body (`() => check()`) is a frame too: it ends at the `)` / `,` / `;` / `}` that closes it, or at a statement break.
  const endsExpr = (fr, k) => {
    const c = text[k];
    if (fr.paren > 0) return false;
    if (')]},;'.includes(c)) return true;
    if (c !== '\n' || !fr.buf.trim() || OPERATOR_END_RE.test(fr.buf.trim())) return false;
    const next = /\S/.exec(text.slice(k + 1));
    return !next || !/^[.?:,)\]]/.test(text.slice(k + 1 + next.index));
  };
  for (let k = 0; k < text.length; k += 1) {
    const ch = text[k];
    while (top().expr && endsExpr(top(), k)) { stack.pop(); top().buf += ' _ '; }
    const f = top();
    if (ch === '>' && text[k - 1] === '=') {
      f.buf += ch;
      const next = /\S/.exec(text.slice(k + 1));
      if (!next || text[k + 1 + next.index] !== '{') stack.push({ header: f.buf.trim(), line: lineAt[k], open: k, done: [], buf: '', paren: 0, expr: true });
    } else if (ch === '(' || ch === '[') { f.paren += 1; f.buf += ch; } else if (ch === ')' || ch === ']') { f.paren = Math.max(0, f.paren - 1); f.buf += ch; } else if (ch === '{') {
      stack.push({ header: f.buf.trim(), line: lineAt[k], open: k, done: [], buf: '', paren: 0 });
    } else if (ch === '}') {
      if (stack.length === 1) { underflow = true; continue; }
      const child = stack.pop();
      const parent = top();
      const block = BLOCK_END_RE.test(child.header) || /=>$/.test(child.header);
      parent.buf += block ? ' {} ' : ` ${text.slice(child.open, k + 1)} `;
      const next = /\S/.exec(text.slice(k + 1));
      const cont = next && /^[).,;(?:\]]|^(?:else|catch|finally|while)\b/.test(text.slice(k + 1 + next.index));
      if (block && parent.paren === 0 && !cont) end(parent);
    } else if (ch === ';' && f.paren === 0) end(f);
    else if (ch === '\n' && f.paren === 0 && f.buf.trim() && !OPERATOR_END_RE.test(f.buf.trim()) && !/^(?:if|for|while)\b.*\)$|\belse$|=>$/.test(f.buf.trim())) {
      const next = /\S/.exec(text.slice(k + 1));
      if (next && !/^[.?:,)\]]/.test(text.slice(k + 1 + next.index))) end(f);
      else f.buf += ' ';
    } else f.buf += ch;
  }
  return { stack, underflow, tail: top().buf };
}

const LOOP_EXIT_RE = /^(?:break|continue)\b/;
/** A `for (... of NAME)` / `NAME.forEach(` header whose NAME is a same-file `const` bound to an empty array literal: the body never runs. */
function emptyNamedLoop(header, lines) {
  const m = /\bof\s+([A-Za-z_$][\w$]*)\s*\)$/.exec(header) || /^([A-Za-z_$][\w$]*)\s*\.\s*forEach\s*\(/.exec(header);
  return Boolean(m) && new RegExp(`\\bconst\\s+${m[1].replace(/\$/g, '\\$')}\\s*=\\s*\\[\\s*\\]\\s*;?\\s*$`, 'm').test(lines.join('\n'));
}

/** Does `name` get bound (declared, assigned, destructured into, taken as a parameter) on this masked line? */
function bindsName(line, name) {
  const n = name.replace(/\$/g, '\\$');
  const id = `(?<![\\w$.])${n}(?![\\w$])`;
  return new RegExp(`\\b(?:const|let|var)\\s+${id}|\\b(?:const|let|var)\\s*[{[][^=;]*${id}|${id}\\s*(?:[-+*/%&|^]|\\*\\*|\\?\\?|\\|\\||&&)?=(?!=)|${id}\\s*(?:\\.\\s*[\\w$]+|\\[[^\\]]*\\])+\\s*(?:[-+*/%&|^]|\\?\\?)?=(?!=)|${id}\\s*(?:\\+\\+|--)|(?:\\+\\+|--)\\s*${id}|${id}\\s*=>|\\([^()]*${id}[^()]*\\)\\s*=>|\\bfunction\\s*[\\w$]*\\s*\\([^()]*${id}|\\bcatch\\s*\\(\\s*${id}`).test(line);
}

/** The identifiers a subject text reads (not members after a dot, not keywords). */
function subjectRoots(subject) {
  const out = new Set();
  for (const m of subject.matchAll(/(?<![\w$.])([A-Za-z_$][\w$]*)/g)) if (!CONSTANT_WORDS.has(m[1]) && m[1] !== 'await' && m[1] !== 'async') out.add(m[1]);
  return [...out];
}

/** `expect` / `assert` declared or assigned in the file as anything but an import. */
function runnerRedefined(lines, word) {
  const text = lines.join('\n');
  const id = `(?<![\\w$.])${word}(?![\\w$])`;
  const notImport = '(?!\\s*(?:require\\b|await\\s+import\\b|import\\b))';
  return new RegExp(`\\b(?:const|let|var)\\s+${id}\\s*=${notImport}|\\b(?:function|class)\\s*\\*?\\s*${id}|${id}\\s*=(?!=)${notImport}|\\b(?:const|let|var)\\s*[{[][^=;]*${id}[^=;]*=${notImport}|\\([^()]*${id}[^()]*\\)\\s*=>|${id}\\s*=>|\\bfunction\\s*[\\w$]*\\s*\\([^()]*${id}`).test(text);
}

/** The matching `}` line for the block opened at `offset` in the masked lines, or lines.length. */
function closeLine(lines, from) {
  let d = 0;
  for (let k = from; k < lines.length; k += 1) {
    for (const ch of lines[k]) { if (ch === '{') d += 1; else if (ch === '}' && (d -= 1) <= 0) return k; }
  }
  return lines.length;
}

/** Build the prover for one diff: `prove(p, at, assertion)` is true only for an added line proven to run. */
function createLive(prepared, readHead) {
  const adds = new Map();
  // The lines TEST files of this diff remove, counted per text: an added line is carried (not new) when a test file gave one up and
  // no other added line has claimed it (a split test file moves its bindings with its assertions). Never a non-test file's lines.
  const removedFrom = new Map();
  const claimed = new Map();
  for (const p of prepared) {
    if (!adds.has(p.file)) { adds.set(p.file, new Map()); }
    p.sign.forEach((sg, i) => {
      if (sg === '+') adds.get(p.file).set(p.line(i), squash(p.code[i]));
      else if (sg === '-' && p.testLike) {
        const text = squash(p.code[i]);
        if (!removedFrom.has(text)) removedFrom.set(text, new Map());
        removedFrom.get(text).set(p.file, (removedFrom.get(text).get(p.file) || 0) + 1);
      }
    });
  }
  const views = new Map();
  const headView = (p) => {
    if (views.has(p.file)) return views.get(p.file);
    let view = null;
    try {
      const text = typeof readHead === 'function' ? readHead(p.file) : null;
      if (typeof text === 'string') view = { raw: text.split(/\r?\n/), masked: maskSource(text, p.file).split('\n') };
    } catch { view = null; }
    views.set(p.file, view);
    return view;
  };
  // The file's lines and the added line's index in them: the head file when it agrees with the diff, else the hunk alone.
  const viewOf = (p, at) => {
    const head = headView(p);
    const n = p.line(at) - 1;
    if (head && head.raw[n] !== undefined && head.raw[n].replace(/\r$/, '') === p.raw[at].replace(/\r$/, '') && head.masked.length === head.raw.length) {
      return { masked: head.masked, idx: n, full: true, lineNo: (k) => k + 1, at: (j) => p.line(j) - 1 };
    }
    const keep = [];
    p.sign.forEach((sg, i) => { if (sg !== '-') keep.push(i); });
    // `top`: the hunk starts at line 1, so nothing is above it. Otherwise what encloses the line is unseen.
    return {
      masked: keep.map((i) => p.code[i]),
      raw: keep.map((i) => p.raw[i]),
      idx: keep.indexOf(at),
      full: false,
      top: keep.length > 0 && p.line(keep[0]) === 1,
      lineNo: (k) => p.line(keep[k]),
      at: (j) => keep.indexOf(j),
    };
  };
  const carried = (p, v, k) => {
    const line = v.lineNo(k);
    const mine = adds.get(p.file);
    if (!mine.has(line)) return true;
    // One removed line excuses one added line, decided once (the proof asks about the same line from several angles).
    const key = `${p.file}\0${line}`;
    if (claimed.has(key)) return claimed.get(key);
    const owners = p.testLike ? removedFrom.get(mine.get(line)) : null;
    const from = owners && ([p.file, ...owners.keys()].find((f) => owners.get(f) > 0));
    if (from) owners.set(from, owners.get(from) - 1);
    claimed.set(key, Boolean(from));
    return Boolean(from);
  };
  // The frames around line `idx` and whether they prove it runs (helper calls resolved up to `depth` levels).
  const frameProof = (p, v, idx, depth) => {
    const { stack, underflow } = scanFrames(v.masked, idx, Boolean(v.partial));
    if (underflow) return null;
    // From the hunk alone, the outermost block opener must stand at column 0: anything indented may sit under a skipped describe above.
    if (!v.full && !v.top && (stack.length < 2 || !/^\S/.test(v.raw[stack[1].line] || ' '))) return null;
    let s = 1;
    // Tests generated by a loop (`for (const x of CASES) { it(...) }`) sit under the same proof as a test under a describe.
    for (;;) {
      const kind = s < stack.length ? classify(stack[s].header, v.masked).kind : '';
      if (kind === 'describe') { s += 1; continue; }
      if (kind !== 'loop' && kind !== 'foreach') break;
      // A loop that never runs its body (a named empty array) or leaves it before the test (`break`, `continue`, `return`) proves nothing live.
      if (emptyNamedLoop(stack[s].header, v.masked) || stack[s].done.some((st) => JS_DEAD_RE.test(st) || LOOP_EXIT_RE.test(st))) return null;
      s += 1;
    }
    if (s >= stack.length) return null;
    const first = classify(stack[s].header, v.masked);
    if (first.kind !== 'test' && first.kind !== 'func') return null;
    if (first.kind === 'test' && first.hook && !hookLive(v, stack, s)) return null;
    for (let f = s; f < stack.length; f += 1) {
      const c = classify(stack[f].header, v.masked);
      if (!['test', 'loop', 'foreach', 'if', 'func'].includes(c.kind) || (c.kind === 'test' && f !== s)) return null;
      if (c.kind === 'func' && !(depth > 0 && calledLive(p, v, c.name, stack[f], depth - 1))) return null;
      if (stack[f].done.some((st) => JS_DEAD_RE.test(st) || LOOP_EXIT_RE.test(st))) return null;
    }
    return { stack, s };
  };
  // A hook is live only when the describe around it holds a live (not skipped, not empty) test.
  const hookLive = (v, stack, s) => {
    const from = s > 1 ? stack[s - 1].line : 0;
    const to = v.full ? closeLine(v.masked, Math.max(from, 0)) : v.masked.length - 1;
    for (let k = from + 1; k <= to && k < v.masked.length; k += 1) {
      if (!/(?<![\w$.])(?:it|test)\b/.test(v.masked[k])) continue;
      const inner = scanFrames(v.masked, k + 1).stack;
      const last = inner[inner.length - 1];
      const kinds = inner.slice(1, -1).map((fr) => classify(fr.header, v.masked).kind);
      const c = classify(last.header, v.masked);
      if (c.kind === 'test' && !c.hook && kinds.every((x) => x === 'describe')) return true;
    }
    return false;
  };
  // Is the helper's name rebound (a same-name const, parameter, assignment) in the body that calls it? Its own declaration is not.
  const shadowed = (v, proof, name, idx) => {
    const from = proof.stack[proof.s].line;
    const to = v.full ? closeLine(v.masked, from) : v.masked.length - 1;
    const ownDecl = (line) => FN_HEADER_RES.some((re) => (re.exec(line.trim().replace(/\s*\{$/, '')) || [])[1] === name);
    for (let j = from; j <= Math.min(to, v.masked.length - 1); j += 1) {
      if (j !== idx && bindsName(v.masked[j], name) && !ownDecl(v.masked[j])) return true;
    }
    return false;
  };
  const calledLive = (p, v, name, frame, depth) => {
    const re = new RegExp(`(?<![\\w$.])${name.replace(/\$/g, '\\$')}\\s*\\(`, 'g');
    const close = closeLine(v.masked, frame.line);
    for (let k = 0; k < v.masked.length; k += 1) {
      if (k >= frame.line && k <= close) continue;
      for (const m of v.masked[k].matchAll(re)) {
        if (/\bfunction\s*\*?\s*$/.test(v.masked[k].slice(0, m.index))) continue;
        const site = { ...v, partial: true, masked: v.masked.map((l, j) => (j === k ? l.slice(0, m.index) : l)) };
        const proof = frameProof(p, site, k + 1, depth);
        if (proof && !shadowed(site, proof, name, k)) return true;
      }
    }
    return false;
  };
  // `replacing`: the line takes a removed one's place in the same edit, where the edit may rewrite the setup too, so what the
  // subject names is not judged (a shadowed name is); where and whether the line runs, and `expect` itself, are.
  // From the hunk alone (no file, and the hunk does not start at line 1) what encloses the line is UNKNOWN, and unknown settles as
  // moved, exactly as before this proof existed. Only what the visible lines prove dead fires: a skipped or constant-conditional
  // block, a timer or un-awaited callback, a skip / return / throw, `expect` redefined, a subject this change rebinds.
  const partialDeadJs = (p, v, shape, replacing, col, name) => {
    const upTo = col > 0 ? v.idx + 1 : v.idx;
    const { stack, tail } = scanFrames(v.masked, upTo, col > 0);
    if (stack.some((fr) => fr.done.some((st) => DEAD_STATEMENT_RE.test(st)))) return true;
    if (/(?:^|[^\w$.])(?:false|0|null|undefined|NaN)\s*(?:&&|\?)\s*$|(?:^|[^\w$.])true\s*\|\|\s*$/.test(tail)) return true;
    const inPromise = stack.slice(1).some((fr) => /new\s+Promise\s*\(/.test(fr.header));
    for (const fr of stack.slice(1)) {
      if (classify(fr.header, v.masked).kind === 'func') continue;
      if (deadByName(fr.header.replace(/\s+/g, ' ').trim(), v.masked, inPromise, timersLive(v.masked, fr.line, fr.expr))) return true;
    }
    const code = v.masked[v.idx];
    if (runnerRedefined(v.masked.slice(0, upTo), /(?<![\w$.])assert\b/.test(code) ? 'assert' : 'expect')) return true;
    const names = name ? [name] : (!replacing && shape ? subjectRoots(shape.subject) : []);
    const ownDecl = (line) => FN_HEADER_RES.some((re) => (re.exec(line.trim().replace(/\s*\{$/, '')) || [])[1] === name);
    for (const n of names) {
      for (let k = 0; k < v.idx; k += 1) if (bindsName(v.masked[k], n) && !(name && ownDecl(v.masked[k])) && !carried(p, v, k)) return true;
    }
    return false;
  };
  const provenJs = (p, at, shape, replacing = false, col = 0) => {
    const whole = viewOf(p, at);
    if (whole.idx < 0) return false;
    // Read at the assertion itself: a one-line test is inside its callback there; an arrow (timer, then) proves nothing.
    const v = col > 0 ? { ...whole, partial: true, masked: whole.masked.map((l, j) => (j === whole.idx ? l.slice(0, col) : l)) } : whole;
    if (!v.full && !v.top) return !partialDeadJs(p, v, shape, replacing, col);
    const proof = frameProof(p, v, col > 0 ? v.idx + 1 : v.idx, 2);
    if (!proof) return false;
    const { stack, s } = proof;
    const word = (shape ? shape.matcher.startsWith('assert') : /(?<![\w$.])assert\b/.test(p.code[at])) ? 'assert' : 'expect';
    if (runnerRedefined(v.masked, word)) return false;
    const roots = replacing || !shape ? [] : subjectRoots(shape.subject);
    const from = stack[s].line < 0 ? 0 : stack[s].line;
    const to = v.full ? closeLine(v.masked, from) : v.masked.length - 1;
    for (const name of roots) {
      for (let k = from; k <= Math.min(to, v.masked.length - 1); k += 1) {
        if (k !== v.idx && bindsName(v.masked[k], name) && !carried(p, v, k)) return false;
      }
      // A frame header (a parameter, a loop variable) that this change wrote binds the name over the added line.
      for (let f = s; f < stack.length; f += 1) if (bindsName(stack[f].header, name) && !carried(p, v, stack[f].line)) return false;
    }
    return true;
  };
  const provenPy = (p, at, replacing = false) => {
    const v = viewOf(p, at);
    if (v.idx < 0) return false;
    const L = v.masked;
    const ind = (k) => (/^[ \t]*/.exec(L[k])[0].length);
    const blank = (k) => !L[k].trim();
    const chain = [];
    let cur = ind(v.idx);
    for (let k = v.idx - 1; k >= 0 && cur > 0; k -= 1) {
      if (blank(k) || ind(k) >= cur) continue;
      chain.unshift(k);
      cur = ind(k);
    }
    // A decorator or statement that skips the test, or a block that never runs, ahead of the line.
    const pyDeadAhead = () => {
      for (let c = 0; c < chain.length; c += 1) {
        for (let j = chain[c] - 1; j >= 0 && /^\s*@/.test(L[j]) && ind(j) === ind(chain[c]); j -= 1) if (PY_SKIP_DECORATOR_RE.test(L[j])) return true;
        const stop = c + 1 < chain.length ? chain[c + 1] : v.idx;
        const first = [...Array(Math.max(0, stop - chain[c] - 1)).keys()].map((o) => chain[c] + 1 + o).find((k) => !blank(k));
        if (first === undefined) continue;
        for (let k = first; k < stop; k += 1) if (!blank(k) && ind(k) === ind(first) && PY_DEAD_RE.test(L[k])) return true;
      }
      return false;
    };
    if (!v.full && !v.top) {
      // From the hunk alone what encloses the line is unknown: only what the visible lines prove dead fires.
      if (pyDeadAhead() || chain.some((k) => /^if\s+(?:False|None|0)\s*:$|^for\s.*\bin\s*\[\s*\]\s*:$/.test(L[k].trim()))) return false;
      // A def nested in another def that nothing visible calls never runs.
      const defs = chain.map((k) => /^(?:async\s+)?def\s+(\w+)/.exec(L[k].trim())).filter(Boolean);
      for (const d of defs.slice(1)) if (!L.some((l, k) => k !== chain.find((c) => new RegExp(`def\\s+${d[1]}\\b`).test(L[c])) && new RegExp(`(?<![\\w.])${d[1]}\\s*\\(`).test(l))) return false;
      return true;
    }
    if (cur > 0 || !chain.length) return false;
    const heads = chain.map((k) => L[k].trim());
    const defAt = heads.findIndex((h) => /^(?:async\s+)?def\s+/.test(h));
    if (defAt < 0 || !/^(?:async\s+)?def\s+test_\w*\s*\(/.test(heads[defAt])) return false;
    if (heads.slice(0, defAt).some((h) => !/^class\s/.test(h))) return false;
    for (const h of heads.slice(defAt + 1)) {
      const ifm = /^if\s+([A-Za-z_]\w*(?:\.\w+)*)\s*:$/.exec(h);
      if (!(/^for\s.*:$/.test(h) || /^with\s.*:$/.test(h) || (ifm && !['True', 'False', 'None'].includes(ifm[1])))) return false;
    }
    if (pyDeadAhead()) return false;
    const roots = replacing ? new Set() : new Set([...L[v.idx].matchAll(/(?<![\w.])([A-Za-z_]\w*)/g)].map((m) => m[1]));
    for (const name of roots) {
      const re = new RegExp(`^\\s*${name}\\s*(?:[-+*/]?=(?!=)|:=)|\\bfor\\s+${name}\\b|\\bas\\s+${name}\\b|\\bdef\\s+\\w+\\([^)]*\\b${name}\\b`);
      for (let k = chain[defAt] + 1; k < L.length && k <= v.idx; k += 1) if (k !== v.idx && re.test(L[k]) && !carried(p, v, k)) return false;
    }
    return true;
  };
  // A call to a helper this change adds: it counts only from a position proven live, and where nothing in the body rebinds the name.
  const proveCall = (p, k, name, col = 0) => {
    if (p.lang !== 'js' && p.lang !== 'py') return null;
    if (p.lang === 'py') return provenPy(p, k);
    const v = viewOf(p, k);
    if (v.idx < 0) return false;
    // Read the frames at the call itself, not at the start of its line: `setTimeout(() => check(), 0)` opens an arrow before the call.
    const site = { ...v, partial: true, masked: v.masked.map((l, j) => (j === v.idx ? l.slice(0, col) : l)) };
    if (!v.full && !v.top) return !partialDeadJs(p, site, null, true, col, name);
    const proof = frameProof(p, site, v.idx + 1, 2);
    if (!proof) return false;
    return !shadowed(site, proof, name, v.idx);
  };
  // An in-place replacement sits where the removed line sat, so it inherits that line's enclosing frames. Only what the ADDED
  // lines open between the change run's start and the assertion can make it dead: a deferred callback, a new function, an `if` on a
  // constant, a skip, `expect` redefined. Dead fires; live or unknown (no new frame, or one this cannot classify) inherits.
  const replacementDead = (p, k, col = 0) => {
    const [start] = changeRun(p, k);
    const added = [];
    for (let j = start; j < k; j += 1) if (p.sign[j] === '+') added.push(j);
    if (p.lang === 'py') return pyReplacementDead(p, k, added);
    if (p.lang !== 'js') return false;
    const lines = [...added.map((j) => p.code[j]), col > 0 ? p.code[k].slice(0, col) : p.code[k]];
    const whole = viewOf(p, k);
    const context = whole.masked;
    const idxs = [...added, k];
    const { stack, tail } = scanFrames(lines, lines.length, true);
    if (stack.some((fr) => fr.done.some((st) => DEAD_STATEMENT_RE.test(st)))) return true;
    // `false && expect(..)`, `false ? expect(..) : x`, `true || expect(..)` on the assertion's own line.
    if (/(?:^|[^\w$.])(?:false|0|null|undefined|NaN)\s*(?:&&|\?)\s*$|(?:^|[^\w$.])true\s*\|\|\s*$/.test(tail)) return true;
    const heads = stack.slice(1).map((fr) => fr.header.replace(/\s+/g, ' ').trim());
    const inPromise = heads.some((h) => /new\s+Promise\s*\(/.test(h));
    const called = (name) => context.some((l) => [...l.matchAll(new RegExp(`(?<![\\w$.])${name.replace(/\$/g, '\\$')}\\s*\\(`, 'g'))].some((m) => !/\bfunction\s*\*?\s*$/.test(l.slice(0, m.index))));
    for (const fr of stack.slice(1)) {
      const c = classify(fr.header, context);
      const timersOk = timersLive(context, whole.at(idxs[fr.line]), fr.expr);
      if (c.kind === 'func' ? !called(c.name) : deadByName(fr.header.replace(/\s+/g, ' ').trim(), context, inPromise, timersOk)) return true;
    }
    const word = /(?<![\w$.])assert\b/.test(p.code[k]) ? 'assert' : 'expect';
    return runnerRedefined(lines, word);
  };
  const pyReplacementDead = (p, k, added) => {
    const ind = (t) => (/^[ \t]*/.exec(t)[0].length);
    for (const j of added) {
      const t = p.code[j];
      if (PY_SKIP_DECORATOR_RE.test(t)) return true;
      if (ind(p.raw[j]) <= ind(p.raw[k]) && PY_DEAD_RE.test(t)) return true;
      if (ind(p.raw[j]) >= ind(p.raw[k]) || !t.trim().endsWith(':')) continue;
      const h = t.trim();
      const def = /^(?:async\s+)?def\s+(\w+)/.exec(h);
      if (def ? !def[1].startsWith('test') : /^if\s+(?:False|None|0)\s*:$|^for\s.*\bin\s*\[\s*\]\s*:$/.test(h)) return true;
    }
    return false;
  };
  return {
    replacementDead,
    proveCall,
    prove(p, at, shape, replacing = false, col = 0) {
      if (p.lang === 'js') return (replacing || Boolean(shape)) && provenJs(p, at, shape, replacing, col);
      if (p.lang === 'py') return provenPy(p, at, replacing);
      return null;
    },
  };
}

module.exports = { createLive, classify, scanFrames, bindsName, beforeDot, constantCond, deadByName };
