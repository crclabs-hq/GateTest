'use strict';
/**
 * Code built from a string, reached through a COMPUTED name (GT-F.18; the
 * backlog note on PR 6991 behind review of #6980 round 5, c33/c34).
 *
 * src/core/js-flag-callers.js proves a flag parameter "off" only when every
 * caller of its function is a call written as code. Code built from a string
 * can call the function with no visible call, so a file that has any such
 * form proves nothing. Its test (HIDDEN_CALL_RE) reads the masked text, where
 * a name written as a plain word is visible: the direct form, an alias, the
 * comma-expression form, `globalThis.<name>`. A name that is COMPUTED is a
 * string in the source, and the mask blanks strings:
 *
 *     globalThis["<name>"](src)                    a literal key
 *     globalThis["ev" + "al"](src)                 a concatenation
 *     const key = "ev" + "al";  window[key](src)   a constant bound once
 *     self[["ev", "al"].join("")](src)             an array joined
 *     global[String.fromCharCode(101, 118, 97, 108)](src)
 *     const { ["ev" + "al"]: run } = globalThis    a computed key in a pattern
 *                                                  (in an object literal that holds data it is not judged)
 *     Reflect.get(globalThis, "ev" + "al")         the same read, as a call
 *
 * The key is read from the RAW text and folded to a constant (string
 * literals with escapes, `+`, template literals, a `const` bound once, an
 * array of strings with `.join` / `.reverse` / `.split` / `.concat`,
 * `String.fromCharCode`, `atob`, `.toLowerCase` and the like). Judged:
 *
 *   - a key that folds to the eval name or the Function constructor name:
 *     code from a string, on any receiver;
 *   - a key that folds to a timer name (`setTimeout` / `setInterval` /
 *     `setImmediate`) or to `constructor`, called with a string first
 *     argument: the same, written as a string handed over;
 *   - a key that does NOT fold, read from the global object (`globalThis`,
 *     `window`, `self`, `global`, not redeclared in the file, or a name
 *     bound once to one of them): not proven. Any name could be in it, this
 *     file cannot say which, and the answer is "not proven", never "clean".
 *     A WRITE (`globalThis[key] = v`) reads nothing and is not judged.
 *
 * A key that folds to anything else (`window[name]` with `name` bound to
 * `"innerWidth"`), and an unfolded key on any other receiver (`obj[key]()`,
 * `this[method]()`, `handlers[type](x)`), stay quiet: that is what a lookup
 * table is. Not matched, listed so nothing is silently dropped: the
 * constructor reached with a dot (`(() => {}).constructor("...")`), a key
 * built by a call this file does not model (`decode(blob)`, `fn()`), a key
 * from a parameter on a non-global receiver.
 *
 * Pure: the per-file state js-flag-callers already holds (`code` the masked
 * text, `raw` the same text with strings and comments kept, same offsets).
 */

const { matchForward } = require('./js-functions');
const { esc } = require('./js-flag-owner');

const GLOBAL_OBJECTS = new Set(['globalThis', 'window', 'self', 'global']);
// More distinct names than this in one file are read as "cannot fold" (a minified bundle): each costs one pass over the file.
const MAX_CONST_LOOKUPS = 400;
const CODE_FROM_STRING = new Set(['eval', 'Function']);
// Names that run a string only when the first argument IS a string.
const STRING_RUNNERS = new Set(['setTimeout', 'setInterval', 'setImmediate', 'constructor']);
// Words after which a `[` opens an array literal, not a member access.
const LITERAL_BEFORE = new Set(['return', 'typeof', 'in', 'of', 'case', 'throw', 'new', 'await', 'yield', 'void', 'delete', 'else', 'do', 'instanceof', 'export', 'default']);
const MAX_DEPTH = 8;
const ESCAPES = { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f', v: '\v', 0: '\0' };

/** Index just past the string literal that opens at `i` in `s`, or -1. */
function endOfString(s, i) {
  const q = s[i];
  for (let k = i + 1; k < s.length; k++) {
    if (s[k] === '\\') k++;
    else if (s[k] === q) return k + 1;
    else if (q === '`' && s[k] === '$' && s[k + 1] === '{') { k = endOfHole(s, k + 1); if (k < 0) return -1; }
  }
  return -1;
}

/** Index of the `}` closing the template hole that opens at `i` (a `{`), or -1. */
function endOfHole(s, i) {
  let depth = 0;
  for (let k = i; k < s.length; k++) {
    if (s[k] === '"' || s[k] === "'" || s[k] === '`') { k = endOfString(s, k) - 1; if (k < 0) return -1; } else if (s[k] === '{') depth++;
    else if (s[k] === '}' && --depth === 0) return k;
  }
  return -1;
}

/** `s` split at top-level commas (strings and brackets respected). */
function splitArgs(s) {
  const out = [];
  let depth = 0;
  let from = 0;
  for (let k = 0; k < s.length; k++) {
    const c = s[k];
    if (c === '"' || c === "'" || c === '`') { k = endOfString(s, k) - 1; if (k < 0) return null; } else if ('([{'.includes(c)) depth++;
    else if (')]}'.includes(c)) depth--;
    else if (c === ',' && depth === 0) { out.push(s.slice(from, k)); from = k + 1; }
  }
  const last = s.slice(from);
  if (last.trim() !== '' || out.length) out.push(last);
  return out;
}

/** The text of the string literal `lit` (quotes included) with escapes decoded; null for a template with a hole it cannot fold. */
function decode(lit, fold) {
  const body = lit.slice(1, -1);
  let out = '';
  for (let k = 0; k < body.length; k++) {
    const c = body[k];
    if (c === '$' && lit[0] === '`' && body[k + 1] === '{') {
      const end = endOfHole(body, k + 1);
      const v = end < 0 ? null : fold(body.slice(k + 2, end));
      if (typeof v !== 'string') return null;
      out += v;
      k = end;
    } else if (c !== '\\') out += c;
    else {
      const n = body[++k];
      const hex = n === 'x' ? /^[0-9a-fA-F]{2}/.exec(body.slice(k + 1)) : n === 'u' ? /^(?:[0-9a-fA-F]{4}|\{[0-9a-fA-F]+\})/.exec(body.slice(k + 1)) : null;
      if (hex) { out += String.fromCodePoint(parseInt(hex[0].replace(/[{}]/g, ''), 16)); k += hex[0].length; } else out += n in ESCAPES ? ESCAPES[n] : n;
    }
  }
  return out;
}

/** End offset of the initialiser expression that starts at `at` in masked `code`. */
function exprEnd(code, at) {
  let depth = 0;
  for (let i = at; i < code.length; i++) {
    const c = code[i];
    if ('([{'.includes(c)) depth++;
    else if (')]}'.includes(c)) { if (depth === 0) return i; depth--; } else if (depth === 0 && (c === ';' || c === ',')) return i;
    else if (depth === 0 && c === '\n') {
      const prev = code.slice(at, i).trimEnd().slice(-1);
      const next = /\S/.exec(code.slice(i));
      if (!(prev && '+.'.includes(prev)) && !(next && '+.'.includes(next[0]))) return i;
    }
  }
  return code.length;
}

/** What a `const` bound once to this name holds: the raw initialiser text, or null. */
function constInit(state, name) {
  if (!state.computedInits) state.computedInits = new Map();
  if (state.computedInits.has(name)) return state.computedInits.get(name);
  if (state.computedInits.size >= MAX_CONST_LOOKUPS) return null;
  const decls = [...state.code.matchAll(new RegExp(`(?<![\\w$.])(const|let|var)\\s+${esc(name)}\\s*(?::[^=;]{0,160})?=(?!=)\\s*`, 'g'))];
  let init = null;
  if (decls.length === 1 && decls[0][1] === 'const') {
    const at = decls[0].index + decls[0][0].length;
    init = state.raw.slice(at, exprEnd(state.code, at));
  }
  state.computedInits.set(name, init);
  return init;
}

/** `value` → the string or string[] it folds to, or null. `s` is raw text. */
function foldValue(s, state, depth, seen) {
  if (depth > MAX_DEPTH) return null;
  const t = s.trim();
  const fold = (x) => foldValue(x, state, depth + 1, seen);
  const parts = [];
  // A top-level `+` chain.
  let from = 0;
  let level = 0;
  for (let k = 0; k < t.length; k++) {
    const c = t[k];
    if (c === '"' || c === "'" || c === '`') { k = endOfString(t, k) - 1; if (k < 0) return null; } else if ('([{'.includes(c)) level++;
    else if (')]}'.includes(c)) level--;
    else if (c === '+' && level === 0 && k > 0) { parts.push(t.slice(from, k)); from = k + 1; }
  }
  if (parts.length) {
    parts.push(t.slice(from));
    const vals = parts.map(fold);
    return vals.every((v) => typeof v === 'string') ? vals.join('') : null;
  }
  const lit = /^(["'`])/.exec(t);
  if (lit) { const e = endOfString(t, 0); return e === t.length ? decode(t, fold) : foldPostfix(t, e, decode(t.slice(0, e), fold), fold); }
  if (t[0] === '(') { const e = matchForward(t, 0); return e < 0 ? null : foldPostfix(t, e + 1, fold(t.slice(1, e)), fold); }
  if (t[0] === '[') {
    const e = matchForward(t, 0);
    const items = e < 0 ? null : (splitArgs(t.slice(1, e)) || []).map(fold);
    return items && items.every((v) => typeof v === 'string') ? foldPostfix(t, e + 1, items, fold) : null;
  }
  const call = /^(String\s*\.\s*fromC(?:har|ode)(?:Code|Point)|atob)\s*\(/.exec(t);
  if (call) {
    const e = matchForward(t, call[0].length - 1);
    if (e < 0) return null;
    const args = splitArgs(t.slice(call[0].length, e)) || [];
    if (call[1] === 'atob') { const v = fold(args[0] || ''); return typeof v === 'string' ? foldPostfix(t, e + 1, Buffer.from(v, 'base64').toString('latin1'), fold) : null; }
    const codes = args.map((a) => Number(a.trim()));
    return codes.every(Number.isInteger) ? foldPostfix(t, e + 1, String.fromCodePoint(...codes), fold) : null;
  }
  const id = /^[A-Za-z_$][\w$]*/.exec(t);
  if (id && id[0] === t && !seen.has(t)) {
    const init = constInit(state, t);
    return init === null ? null : foldValue(init, state, depth + 1, new Set(seen).add(t));
  }
  return null;
}

/** Apply the `.method(args)` chain that follows `value` in `t` from offset `at`. */
function foldPostfix(t, at, value, fold) {
  let v = value;
  let i = at;
  while (v !== null && i < t.length) {
    const m = /^\s*\.\s*(join|reverse|split|concat|toString|toLowerCase|toUpperCase|trim|slice|substring)\s*\(/.exec(t.slice(i));
    if (!m) return null;
    const open = i + m[0].length - 1;
    const e = matchForward(t, open);
    if (e < 0) return null;
    const args = (splitArgs(t.slice(open + 1, e)) || []).map((a) => (a.trim() === '' ? undefined : /^\s*\d+\s*$/.test(a) ? a.trim() : fold(a)));
    const str = typeof v === 'string';
    const num = (a) => (typeof a === 'string' && a !== '' && Number.isInteger(Number(a)) ? Number(a) : undefined);
    switch (m[1]) {
      case 'join': v = str || (args[0] !== undefined && typeof args[0] !== 'string') ? null : v.join(args[0] === undefined ? ',' : args[0]); break;
      case 'reverse': v = str ? null : [...v].reverse(); break;
      case 'split': v = str && typeof args[0] === 'string' ? v.split(args[0]) : null; break;
      case 'concat': v = str && args.every((a) => typeof a === 'string') ? v + args.join('') : null; break;
      case 'toString': case 'trim': v = str ? (m[1] === 'trim' ? v.trim() : v) : null; break;
      case 'toLowerCase': v = str ? v.toLowerCase() : null; break;
      case 'toUpperCase': v = str ? v.toUpperCase() : null; break;
      default: v = str && args.every((a) => a === undefined || num(a) !== undefined) ? v.slice(num(args[0]) ?? 0, num(args[1])) : null;
    }
    i = e + 1;
  }
  return i >= t.length ? v : null;
}

/** Is the name read before the `[` at `open` the global object (or a name bound once to it)? */
function readsGlobalObject(state, open) {
  const m = /(?<![\w$.])([A-Za-z_$][\w$]*)\s*(?:\?\.)?\s*$/.exec(state.code.slice(Math.max(0, open - 80), open));
  if (!m) return false;
  const init = constInit(state, m[1]);
  if (init !== null && GLOBAL_OBJECTS.has(init.trim())) return true;
  // `var self = this` is a local, not the global object.
  return GLOBAL_OBJECTS.has(m[1]) && !new RegExp(`(?<![\\w$.])(?:const|let|var)\\s+${esc(m[1])}(?![\\w$])`).test(state.code);
}

/** What precedes the `[` at `open`: 'member' (a computed access), 'key' (maybe a computed key in a pattern or literal) or null (an array literal). */
function bracketKind(code, open) {
  const before = code.slice(Math.max(0, open - 40), open).trimEnd();
  const last = before.slice(-1);
  if (/[\w$)\]'"`]/.test(last)) {
    const word = /[A-Za-z_$][\w$]*$/.exec(before);
    return word && LITERAL_BEFORE.has(word[0]) ? null : 'member';
  }
  if (before.endsWith('?.')) return 'member';
  return last === '{' || last === ',' ? 'key' : null;
}

/** Is the computed key at `at` inside an object PATTERN — the `{ … }` it sits in is assigned to (`= value`), not a literal that holds data? */
function inPattern(code, at) {
  let depth = 0;
  for (let i = at - 1; i >= 0; i--) {
    if (code[i] === '}') depth++;
    else if (code[i] === '{') {
      if (depth > 0) { depth--; continue; }
      const close = matchForward(code, i);
      return close > 0 && /^\s*=(?!=)/.test(code.slice(close + 1, close + 8));
    }
  }
  return false;
}

/** Does folded key `val`, read at `[…]` ending at `close`, run code from a string? */
function runsString(val, code, close) {
  if (CODE_FROM_STRING.has(val)) return true;
  return STRING_RUNNERS.has(val) && /^\s*\(\s*['"`]/.test(code.slice(close + 1, close + 40));
}

/** The words a user can act on when a computed global access voided the flag proof. */
const COMPUTED_ACCESS_WHY = 'computed global access — cannot prove it isn\'t eval';

/**
 * Does this file reach code-from-string through a computed name, and which
 * form is it? `null` when it does not; otherwise `{ kind, line, why }`:
 * `kind` is `'code-from-string'` (the key folds to the eval name, the Function
 * constructor or a string-running timer) or `'computed-global-access'` (a key
 * that does not fold, read from the global object: not proven, never clean;
 * see the file comment). `why` is the sentence for a finding, so a user who
 * sees the proof void knows what to change: fold the key to a constant, or
 * stop reading the global object by a computed name.
 * `state.code` is the masked text and `state.raw` the raw one.
 */
function computedHiddenReason(state) {
  const { code, raw } = state;
  const seen = new Set();
  const fold = (x) => foldValue(x, state, 0, seen);
  const found = (kind, at, why) => ({ kind, line: raw.slice(0, at).split('\n').length, why });
  for (let open = code.indexOf('['); open !== -1; open = code.indexOf('[', open + 1)) {
    const kind = bracketKind(code, open);
    if (!kind) continue;
    const close = matchForward(code, open);
    if (close < 0) continue;
    const key = raw.slice(open + 1, close);
    if (key.trim() === '' || /^\s*\d+\s*$/.test(key)) continue;
    if (kind === 'key' && !/^\s*:/.test(code.slice(close + 1, close + 20))) continue;
    const val = fold(key);
    if (typeof val === 'string') {
      if (kind === 'key' ? CODE_FROM_STRING.has(val) && inPattern(code, open) : runsString(val, code, close)) {
        return found('code-from-string', open, `[${key.trim()}] reaches ${val}, code built from a string, through a computed name`);
      }
    } else if (kind === 'member' && !/^\s*=(?!=)/.test(code.slice(close + 1, close + 6)) && readsGlobalObject(state, open)) {
      const receiver = /(?<![\w$.])([A-Za-z_$][\w$]*)\s*(?:\?\.)?\s*$/.exec(code.slice(Math.max(0, open - 80), open));
      return found('computed-global-access', open, `${receiver ? receiver[1] : 'globalThis'}[${key.trim()}]: ${COMPUTED_ACCESS_WHY}`);
    }
  }
  for (const m of code.matchAll(/(?<![\w$.])Reflect\s*\.\s*get\s*\(/g)) {
    const close = matchForward(code, m.index + m[0].length - 1);
    const args = close < 0 ? null : splitArgs(raw.slice(m.index + m[0].length, close));
    const val = args && args[1] !== undefined ? fold(args[1]) : null;
    if (typeof val === 'string' && CODE_FROM_STRING.has(val)) return found('code-from-string', m.index, `Reflect.get reaches ${val}, code built from a string, through a computed name`);
  }
  return null;
}

/** Does this file reach code-from-string through a computed name? See the file comment and `computedHiddenReason`. */
function computedHiddenCall(state) {
  return computedHiddenReason(state) !== null;
}

module.exports = { computedHiddenCall, computedHiddenReason, foldValue, COMPUTED_ACCESS_WHY };
