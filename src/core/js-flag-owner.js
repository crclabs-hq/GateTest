'use strict';
/**
 * Who owns a debug/verbose flag, and the block structure it is read from:
 * the half of src/core/console-intent.js that answers "is this flag the
 * CALLER's (or the environment's) switch, and does nothing in the file turn
 * it on?" (review of #6980, finding 2), plus the one-pass block index both
 * halves walk. Split out of console-intent.js to keep each file under the
 * pr-size ceiling; no behaviour of its own.
 */

const { matchForward, matchBackward, skipWsBack } = require('./js-functions');

/**
 * Every `{` of the file with its matching `}` and its parent block, from one
 * forward pass — so asking "which blocks enclose this call?" is a binary
 * search plus a walk up the parents, not a scan back to the top of the file
 * for every console call (3 000 calls in a 286 KB file: quadratic before).
 */
function blockIndex(code) {
  const opens = [];
  const close = [];
  const parent = [];
  const stack = [];
  for (let i = 0; i < code.length; i++) {
    if (code[i] === '{') {
      parent.push(stack.length ? stack[stack.length - 1] : -1);
      close.push(-1);
      stack.push(opens.length);
      opens.push(i);
    } else if (code[i] === '}' && stack.length) close[stack.pop()] = i;
  }
  return { opens, close, parent };
}

/** Openers `{` of every block enclosing `pos`, innermost first. */
function enclosingBlocks(idx, pos) {
  let lo = 0;
  let hi = idx.opens.length - 1;
  let k = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (idx.opens[mid] < pos) { k = mid; lo = mid + 1; } else hi = mid - 1;
  }
  const out = [];
  for (; k >= 0; k = idx.parent[k]) {
    if (idx.close[k] === -1 || idx.close[k] > pos) out.push(idx.opens[k]);
  }
  return out;
}

/** The `}` closing the block opened at `open` (from the block index), or -1. */
function blockClose(state, open) {
  const idx = state.blocks;
  let lo = 0;
  let hi = idx.opens.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (idx.opens[mid] === open) return idx.close[mid];
    if (idx.opens[mid] < open) lo = mid + 1; else hi = mid - 1;
  }
  return -1;
}

const FALSY_LITERAL_RE = /^(?:false|0|null|undefined|''|""|``|void\s+0)$/;
const ASSIGN_OP = String.raw`(?:\*\*|\?\?|\|\||&&|<<|>>>?|[-+*/%&|^])?=(?!=)`;
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The value text written at `at` in the raw file: up to the next `,` `;` `}` `)` or newline at depth 0. */
function valueAt(raw, at) {
  let depth = 0;
  let k = at;
  for (; k < raw.length && k < at + 400; k++) {
    const ch = raw[k];
    if ('([{'.includes(ch)) depth++;
    else if (')]}'.includes(ch)) { if (depth === 0) break; depth--; } else if ((ch === ',' || ch === ';' || ch === '\n') && depth === 0) break;
  }
  return raw.slice(at, k).trim();
}

/**
 * Does any write anywhere in the file turn the flag ON, or replace the
 * object it hangs from? Every write form of the last segment `seg` — `.seg =`
 * (and compound forms), `['seg'] =`, `seg:` / `'seg':` in an object literal —
 * must write a falsy LITERAL (false, 0, null, undefined, ''); any write of
 * the root binding, and `Object.assign(root, …)`, answers yes. A TypeScript
 * `seg?: boolean` / `seg: boolean` is a type, not a write. An over-match
 * (a ternary, a label) only keeps the error. Cached per file and flag.
 */
function flagWrittenOn(state, root, seg) {
  const key = `${root}\0${seg}`;
  if (state.writes.has(key)) return state.writes.get(key);
  const { code, raw } = state;
  const s = esc(seg);
  const r = esc(root);
  // A `const`/`let` declaration of the same name is another binding (a
  // shadowing `let` of a parameter in its own scope is a SyntaxError); `var`
  // and every bare assignment count as writes.
  let on = new RegExp(`(?<![\\w$.])(?<!\\b(?:const|let)\\s+)${r}\\s*${ASSIGN_OP}`).test(code) || new RegExp(`\\bObject\\s*\\.\\s*assign\\s*\\(\\s*${r}\\b`).test(code);
  const sites = [
    new RegExp(`\\.\\s*${s}\\s*${ASSIGN_OP}`, 'g'), // .seg = v, .seg ||= v
    new RegExp(`(?<![\\w$.?])${s}\\s*:(?!:)`, 'g'), // { seg: v }
  ];
  for (const re of on ? [] : sites) {
    let m;
    while (!on && (m = re.exec(code)) !== null) {
      const v = valueAt(raw, m.index + m[0].length);
      if (!FALSY_LITERAL_RE.test(v) && v !== 'boolean') on = true;
    }
  }
  // The string-keyed forms live inside quotes, so they are read on the raw text.
  const quoted = new RegExp(`\\[\\s*(['"\`])${s}\\1\\s*\\]\\s*${ASSIGN_OP}|(['"\`])${s}\\2\\s*:`, 'g');
  let m;
  while (!on && (m = quoted.exec(raw)) !== null) {
    if (!FALSY_LITERAL_RE.test(valueAt(raw, m.index + m[0].length))) on = true;
  }
  state.writes.set(key, on);
  return on;
}

/**
 * Names a parameter list binds: plain parameters, rest, and every name a
 * destructuring pattern binds (`{ debug }`, `{ debug = false }`,
 * `{ opts: { debug } }`, `[a, b]`). Defaults and TypeScript annotations are
 * not bindings.
 */
function boundNames(list) {
  const out = new Map();
  const pattern = (text, index, path) => {
    let t = text.trim();
    if (t.startsWith('...')) { t = t.slice(3).trim(); path = null; }
    if (!t) return;
    // Strip a default value at depth 0.
    let depth = 0;
    for (let i = 0; i < t.length; i++) {
      const ch = t[i];
      if ('([{'.includes(ch)) depth++;
      else if (')]}'.includes(ch)) depth--;
      else if (ch === '=' && depth === 0 && t[i + 1] !== '>' && t[i + 1] !== '=') { t = t.slice(0, i).trim(); break; }
    }
    if (t.startsWith('{') || t.startsWith('[')) {
      const close = matchForward(t, 0);
      if (close < 0) return;
      for (const part of splitDepth0(t.slice(1, close))) {
        if (t[0] === '{') {
          const kv = /^\s*(\.\.\.)?\s*([A-Za-z_$][\w$]*)\s*(\??\s*:)?/.exec(part);
          if (!kv) continue;
          const sub = path && !kv[1] ? path.concat(kv[2]) : null;
          if (kv[3] && !kv[3].includes('?')) pattern(part.slice(kv[0].length), index, sub);
          else out.set(kv[2], { index, path: sub });
        } else pattern(part, index, null); // an array element: no key path
      }
      return;
    }
    const id = /^([A-Za-z_$][\w$]*)/.exec(t);
    if (id) out.set(id[1], { index, path });
  };
  splitDepth0(list).forEach((p, i) => pattern(p, i, []));
  return out;
}

function splitDepth0(text) {
  const parts = [];
  let depth = 0;
  let from = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if ('([{<'.includes(ch)) depth++;
    else if (')]}>'.includes(ch)) depth = Math.max(0, depth - 1);
    else if (ch === ',' && depth === 0) { parts.push(text.slice(from, i)); from = i + 1; }
  }
  parts.push(text.slice(from));
  return parts;
}

const NOT_A_FUNCTION = new Set(['if', 'for', 'while', 'switch', 'catch', 'with', 'return', 'typeof', 'await', 'yield', 'new', 'in', 'of']);

/**
 * The names bound as parameters of the function whose body opens at
 * `open` — plus names destructured from one of them in the first 4 KB of the
 * body (`const { debug } = opts`) — or null when the block is not a function
 * body. Cached per block.
 */
function functionParams(state, open) {
  if (state.params.has(open)) return state.params.get(open);
  const { code } = state;
  let names = null;
  let at = skipWsBack(code, open - 1);
  let list = null;
  // A TypeScript return type sits between the `)` and the `{` / `=>`:
  // `(c, options): string => {`, `function f(a): Promise<void> {`.
  const returnType = (end) => {
    const m = /\)\s*:\s*[\w$.<>[\]|&,\s'"?]*$/.exec(code.slice(Math.max(0, end - 300), end + 1));
    return m ? end - (m[0].length - 1) : -1;
  };
  if (at >= 1 && code[at] === '>' && code[at - 1] === '=') {
    let before = skipWsBack(code, at - 2);
    if (code[before] !== ')') { const rt = returnType(before); if (rt >= 0) before = rt; }
    if (code[before] === ')') {
      const p = matchBackward(code, before);
      if (p >= 0) list = code.slice(p + 1, before);
    } else {
      const id = /([A-Za-z_$][\w$]*)$/.exec(code.slice(Math.max(0, before - 80), before + 1));
      if (id) list = id[1];
    }
  } else {
    if (at >= 0 && code[at] !== ')') { const rt = returnType(at); if (rt >= 0) at = rt; }
    if (at >= 0 && code[at] === ')') {
      const p = matchBackward(code, at);
      const word = p < 0 ? null : /([A-Za-z_$][\w$]*)\s*\*?\s*$/.exec(code.slice(Math.max(0, p - 80), p));
      const isCase = p >= 0 && /\bcase\s+[\w$.\s]*$/.test(code.slice(Math.max(0, p - 80), p));
      if (p >= 0 && !isCase && (!word || !NOT_A_FUNCTION.has(word[1]))) list = code.slice(p + 1, at);
    }
  }
  let info = null;
  if (list !== null) {
    names = boundNames(list);
    // Only the top of the body (its first 4 KB) is read for `const { x } =
    // param`: reading every enclosing body whole would be quadratic in the
    // nesting depth, and a destructure further down is simply not proven.
    const close = blockClose(state, open);
    const body = code.slice(open + 1, Math.min(open + 1 + 4096, close < 0 ? code.length : close));
    const destructure = /(?:^|[;{}\n])[^\S\n]*(?:const|let|var)\s*\{([^{}]*)\}\s*=\s*([A-Za-z_$][\w$]*)\s*(?:[;\n]|$)/g;
    let m;
    while ((m = destructure.exec(body)) !== null) {
      const from = names.get(m[2]);
      if (!from) continue;
      for (const [n, e] of boundNames(`{${m[1]}}`)) names.set(n, { index: from.index, path: from.path && e.path ? from.path.concat(e.path) : null });
    }
    info = { names, open, ...functionBinding(code, list, open) };
  }
  state.params.set(open, info);
  return info;
}

/**
 * The name a function's callers use, and whether it leaves the module:
 * `function NAME(`, `const NAME = (…) =>` / `const NAME = function (`,
 * optionally `export`ed. `let`/`var`-bound and anonymous functions (a
 * callback, a method) have no callers this file can enumerate: name null.
 */
function functionBinding(code, list, open) {
  const listAt = code.lastIndexOf(list, open);
  const before = code.slice(Math.max(0, listAt - 260), Math.max(0, listAt - 1));
  const decl = /\bfunction\s*\*?\s*([A-Za-z_$][\w$]*)\s*(?:<[^()]*>\s*)?$/d.exec(before);
  const arrow = /\bconst\s+([A-Za-z_$][\w$]*)\s*(?::[^=;]{0,160})?=\s*(?:async\s*)?(?:function\s*\*?\s*(?:[A-Za-z_$][\w$]*)?\s*)?(?:<[^()]*>\s*)?$/d.exec(before);
  const m = decl || arrow;
  if (!m) return { fnName: null, nameAt: -1, exported: false };
  const startAt = before.length - m[0].length;
  const prefix = before.slice(Math.max(0, startAt - 40), startAt);
  // A named function EXPRESSION (`x = function name(){}`) is not callable by its name outside itself.
  if (decl && !/(?:^|[;{}\n]|\bexport\s+(?:default\s+)?|\basync\s+)\s*$/.test(prefix)) return { fnName: null, nameAt: -1, exported: false };
  const exported = /\bexport\s+(?:default\s+)?(?:async\s+)?$/.test(prefix);
  return { fnName: m[1], nameAt: Math.max(0, listAt - 1) - before.length + m.indices[1][0], exported };
}

/**
 * Is `flag` an opt-in switch for the console call at `pos`? Proven only
 * when its ROOT is a parameter of a function enclosing the call (or a name
 * destructured from one), or it is `process.env.X` — something the caller
 * or the environment turns on — and no write anywhere in the file turns it
 * on (flagWrittenOn). An imported, required, module-level or undeclared root
 * answers no: `import { DEBUG } from './config'` may well be `true` there.
 */
function flagIsOptIn(state, pos, blocks, flag) {
  const parts = flag.replace(/\?\./g, '.').split('.');
  const root = parts[0];
  const seg = parts[parts.length - 1];
  const env = parts.length === 3 && root === 'process' && parts[1] === 'env';
  if (env) return !flagWrittenOn(state, 'process.env', seg) && !envFileSetsOn(state, seg);
  // The innermost function that binds the root is the one whose callers
  // decide it (review of #6980 round 2: `charge(card, true)` in the same file).
  for (const open of blocks) {
    const info = functionParams(state, open);
    const entry = info && info.names.get(root);
    if (!entry) continue;
    if (!entry.path || flagWrittenOn(state, root, seg)) return false;
    // Required here, not at the top: js-flag-callers reads this module's exports.
    return require('./js-flag-callers').callersLeaveOff(state, info, entry.index, entry.path.concat(parts.slice(1)), 0, new Set());
  }
  return false;
}

/**
 * Does a committed environment file (`.env`, `.env.local`, `.env.example`,
 * …) anywhere in the repo set the variable to anything but an empty or
 * falsy value (`DEBUG=1` in a checked-in `.env` turns the "opt-in" on for
 * everyone who runs it)? No repo view → yes (not proven).
 */
function envFileSetsOn(state, name) {
  if (!state.repo || typeof state.repo.texts !== 'function') return true;
  const { sources, blind } = state.repo.texts();
  if (blind) return true;
  const re = new RegExp(`^[^\\S\\n]*(?:export[^\\S\\n]+)?${esc(name)}[^\\S\\n]*=[^\\S\\n]*(.*)$`, 'm');
  return sources.some((src) => {
    if (!/(?:^|\/)\.env(?:\.[^/]*)?$/.test(src.rel)) return false;
    const m = re.exec(src.text);
    return Boolean(m) && !/^(?:|''|""|0|false|no|off)\s*(?:#.*)?$/i.test(m[1].trim());
  });
}

module.exports = { flagIsOptIn, blockIndex, enclosingBlocks, blockClose, functionParams, flagWrittenOn, valueAt, FALSY_LITERAL_RE, ASSIGN_OP, esc };
