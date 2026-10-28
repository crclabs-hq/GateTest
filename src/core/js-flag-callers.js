'use strict';
/**
 * Do a function's CALLERS leave a flag parameter off? The second half of
 * the opt-in proof in src/core/js-flag-owner.js (review of #6980 round 2):
 *
 *     function charge(card, debug) { if (debug) console.log(card.cvv) }
 *     module.exports = function pay(card) { return charge(card, true) }
 *
 * `debug` is a parameter, but the file's only caller switches it on — the
 * "debugging left on" defect one call away.
 *
 * Decision (review of #6980 round 4): a parameter counts as "off unless the
 * caller turns it on" ONLY for a function whose every caller is in this
 * file and is a direct call by name. An EXPORTED function's real callers
 * are outside the repo, and the in-repo ways to call it are open-ended —
 * rounds 2–4 found a new one each time: another file, an inline <script>,
 * an onclick attribute, `lib.charge(…)` through a namespace import or a
 * require object, `window.lib.charge(…)`, `import { charge as pay }`. So it
 * is never proven. Concretely, proven only when:
 *
 *   - the function has a name (`function f`, `const f = (…) =>` /
 *     `const f = function`) and is not exported: no `export`, `export { f }`,
 *     `export default f`, `module.exports = f` / `{ f }`, `exports.x = f`;
 *   - every other mention of the name in the file is a direct call
 *     `f(…)` (or another function's own name, `function f(`). Being
 *     assigned onto an object (`lib.f = f`, `window.f = f`,
 *     `globalThis.f = f`), put in an object literal, or passed by
 *     reference (`map(f)`) is not proven;
 *   - a top-level function is in a MODULE (the file has an `import` /
 *     `export` statement or uses `require` / `module.exports` / `exports.`).
 *     A classic script's top-level functions are globals that any page or
 *     script can call;
 *   - at each call, the argument for the parameter — walked down the flag's
 *     key path (`opts.debug` → the `debug` key of argument `opts`) — is
 *     missing, a falsy literal, an object literal whose key is absent or
 *     falsy (each `...spread` judged the same way), a parameter of the
 *     calling function (which then needs the same proof from ITS callers),
 *     or a `const` bound once to such a value. An object const must not be
 *     exported and must not be handed bare to any other call (whatever
 *     receives it can switch the key on).
 * No other file is read. Recursion stops at depth 24 (not proven): each hop
 * (a value, a name, a caller) is one level.
 *
 * The caller scan reads calls written as code. A file that can call the
 * function some other way proves nothing (review of #6980 round 5, c33/c34):
 * code built from a string — the eval forms this file matches (direct, aliased,
 * `(0, eval)`, `globalThis.eval`; and, since GT-F.18, the same names reached
 * through a COMPUTED key — `globalThis["ev" + "al"]`, `window[key]` with
 * `key` bound to a constant — which src/core/js-computed-calls.js folds), the
 * Function constructor (called or constructed), a string handed to
 * `setTimeout` / `setInterval` / `setImmediate` — names the function inside a
 * literal the mask blanks; `arguments.callee` (or `arguments["callee"]`)
 * calls the running function with no name at all; `with (…)` resolves names
 * through an object. Each is matched on the masked text, so the words inside
 * a string or comment do not count.
 */

const { matchForward } = require('./js-functions');
const { functionParams, flagWrittenOn, enclosingBlocks, FALSY_LITERAL_RE, esc } = require('./js-flag-owner');
const { computedHiddenReason } = require('./js-computed-calls');

const MAX_DEPTH = 24;
// A file that is a module: its top-level functions are not globals.
const MODULE_RE = /^[^\S\n]*(?:import\b[^\n(]|export\b)|\brequire\s*\(|\bmodule\s*\.\s*exports\b|\bexports\s*\.\s*[\w$]+\s*=/m;
// A call the caller scan cannot see: code from a string, a nameless self-call,
// or name resolution through an object (masked text; see the file comment).
const HIDDEN_CALL_RE = /(?<![\w$])(?:eval|Function)(?![\w$])|\barguments\s*(?:\.\s*callee\b|\[\s*['"`])|(?<![\w$.])with\s*\(|(?<![\w$])set(?:Timeout|Interval|Immediate)\s*\(\s*['"`]/;

/** Split an argument / entry list at top-level commas (no angle-bracket counting). */
function splitTop(text) {
  const parts = [];
  let depth = 0;
  let from = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if ('([{'.includes(ch)) depth++;
    else if (')]}'.includes(ch)) depth--;
    else if (ch === ',' && depth === 0) { parts.push(text.slice(from, i)); from = i + 1; }
  }
  parts.push(text.slice(from));
  return parts.map((p) => p.trim()).filter((p, i, a) => p !== '' || i < a.length - 1);
}

/** Masked text of an argument `expr` at absolute offset `at` → raw text. */
const rawAt = (state, at, len) => state.raw.slice(at, at + len);

/**
 * Is the value of `expr` (masked text at offset `at`), walked down `keys`,
 * falsy for every way this file lets it be built?
 */
function valueLeavesOff(state, expr, at, keys, depth, seen) {
  if (depth > MAX_DEPTH) return false;
  const lead = expr.length - expr.trimStart().length;
  const e = expr.trim();
  const eAt = at + lead;
  const raw = rawAt(state, eAt, e.length).trim();
  if (e === '' || FALSY_LITERAL_RE.test(raw)) return true;
  if (e.startsWith('{') && matchForward(e, 0) === e.length - 1) {
    if (keys.length === 0) return false; // an object is truthy
    const [k, ...rest] = keys;
    let off = 1;
    for (const entry of splitTop(e.slice(1, -1))) {
      const entryAt = e.indexOf(entry, off);
      off = entryAt + entry.length;
      if (entry.startsWith('...')) {
        if (!valueLeavesOff(state, entry.slice(3), eAt + entryAt + 3, keys, depth + 1, seen)) return false;
        continue;
      }
      if (entry.startsWith('[')) return false; // a computed key may be `k`
      const rawEntry = rawAt(state, eAt + entryAt, entry.length);
      const kv = /^(?:(['"`])([^'"`]*)\1|([A-Za-z_$][\w$]*))\s*(:)?/.exec(rawEntry);
      if (!kv) return false;
      const key = kv[2] !== undefined ? kv[2] : kv[3];
      if (key !== k) continue;
      if (!kv[4]) { // shorthand `{ k }`
        if (!identifierLeavesOff(state, k, eAt + entryAt, rest, depth + 1, seen)) return false;
        continue;
      }
      if (!valueLeavesOff(state, entry.slice(kv[0].length), eAt + entryAt + kv[0].length, rest, depth + 1, seen)) return false;
    }
    return true;
  }
  if (/^[A-Za-z_$][\w$]*$/.test(e)) return identifierLeavesOff(state, e, eAt, keys, depth + 1, seen);
  return false;
}

/** An identifier used at `at`: a parameter of an enclosing function (its callers decide), or a `const` bound once. */
function identifierLeavesOff(state, name, at, keys, depth, seen) {
  for (const open of enclosingBlocks(state.blocks, at)) {
    const info = functionParams(state, open);
    const entry = info && info.names.get(name);
    if (!entry) continue;
    if (!entry.path || flagWrittenOn(state, name, keys[keys.length - 1] || name)) return false;
    return callersLeaveOff(state, info, entry.index, entry.path.concat(keys), depth + 1, seen);
  }
  if (!state.declsOf) state.declsOf = new Map();
  if (!state.declsOf.has(name)) state.declsOf.set(name, [...state.code.matchAll(new RegExp(`\\b(const|let|var)\\s+${esc(name)}\\s*(?::[^=;]{0,160})?=(?!=)\\s*`, 'g'))]);
  const decls = state.declsOf.get(name);
  if (decls.length !== 1 || decls[0][1] !== 'const') return false;
  if (keys.length && flagWrittenOn(state, name, keys[keys.length - 1])) return false;
  const initAt = decls[0].index + decls[0][0].length;
  const init = state.code[initAt] === '{' ? state.code.slice(initAt, matchForward(state.code, initAt) + 1) : state.code.slice(initAt, initAt + 200).split(/[;\n]/)[0];
  if (keys.length) {
    // An object const another module can import, or that any other call
    // receives bare, can have the key switched on where this file cannot see.
    if (/\bexport\s+$/.test(state.code.slice(Math.max(0, decls[0].index - 20), decls[0].index))) return false;
    for (const m of mentions(state.code, name, decls[0].index + decls[0][0].indexOf(name, decls[0][1].length))) {
      if (m.kind === 'export' || m.kind === 'import') return false;
      if (m.at !== at && /[(,]\s*$/.test(state.code.slice(Math.max(0, m.at - 40), m.at)) && /^\s*[,)]/.test(state.code.slice(m.at + name.length, m.at + name.length + 40))) return false;
    }
  }
  return valueLeavesOff(state, init, initAt, keys, depth + 1, seen);
}

/** Every mention of `name` in masked `code`: { at, kind: 'call'|'export'|'import'|'other', args, argsAt }. */
function mentions(code, name, nameAt) {
  const out = [];
  const re = new RegExp(`(?<![\\w$.])${esc(name)}(?![\\w$])`, 'g');
  let m;
  while ((m = re.exec(code)) !== null) {
    if (m.index === nameAt) continue;
    const lineStart = code.lastIndexOf('\n', m.index) + 1;
    const line = code.slice(lineStart, code.indexOf('\n', m.index) === -1 ? code.length : code.indexOf('\n', m.index));
    const after = /^\s*\(/.exec(code.slice(m.index + name.length, m.index + name.length + 40));
    // `function name(` elsewhere is another function's own name (a named
    // function expression or a nested declaration), not a call: its own
    // scope is judged when ITS parameters are asked about.
    if (after && /\bfunction\s*\*?\s*$/.test(code.slice(Math.max(0, m.index - 20), m.index))) {
      out.push({ at: m.index, kind: 'shadow' });
      continue;
    }
    if (after) {
      const open = m.index + name.length + after[0].length - 1;
      const close = matchForward(code, open);
      out.push(close < 0 ? { at: m.index, kind: 'other' } : { at: m.index, kind: 'call', args: code.slice(open + 1, close), argsAt: open + 1 });
      continue;
    }
    const before = code.slice(Math.max(0, m.index - 200), m.index);
    if (/^\s*(?:import\b|export\b[^\n]*\bfrom\b)/.test(line) || /\brequire\s*\(/.test(line)) out.push({ at: m.index, kind: 'import' });
    else if (/\bexport\s+default\s+$|\bmodule\s*\.\s*exports\s*(?:\.\s*[\w$]+\s*)?=\s*$|\bexports\s*\.\s*[\w$]+\s*=\s*$/.test(before)) out.push({ at: m.index, kind: 'export' });
    else if (/\bexport\s*\{[^}]*$/.test(before) || /\bmodule\s*\.\s*exports\s*=\s*\{[^}]*$/.test(before)) out.push({ at: m.index, kind: 'export' });
    else out.push({ at: m.index, kind: 'other' });
  }
  return out;
}

/** The argument text (and its offset) a call passes at `index`, '' when it passes none, null when a spread hides it. */
function argumentAt(call, index) {
  const parts = splitTop(call.args);
  let off = 0;
  for (let i = 0; i < parts.length; i++) {
    const at = call.args.indexOf(parts[i], off);
    off = at + parts[i].length;
    if (parts[i].startsWith('...')) return null;
    if (i === index) return { text: parts[i], at: call.argsAt + at };
  }
  return { text: '', at: call.argsAt };
}

/**
 * Does every caller this file shows leave parameter `index` of the
 * function described by `info` off, along `keys`? See the file comment.
 */
function callersLeaveOff(state, info, index, keys, depth, seen) {
  const answer = callersLeaveOffCached(state, info, index, keys, depth, seen);
  // Said once per refusal, for whoever reports the finding (console-intent.js
  // reads `state.voidedWhy` after the proof; cache hits and nested proofs too).
  if (!answer) {
    const why = voidReason(state, info);
    if (why) state.voidedWhy = why;
  }
  return answer;
}

function callersLeaveOffCached(state, info, index, keys, depth, seen) {
  if (!info.fnName || depth > MAX_DEPTH) return false;
  const key = `${info.open}:${index}:${keys.join('.')}`;
  if (seen.has(key)) return true; // a cycle adds no new caller
  // One answer per function, parameter and key path per file: a file with
  // thousands of guarded calls reads its callers once.
  if (!state.callerAnswers) state.callerAnswers = new Map();
  if (state.callerAnswers.has(key)) return state.callerAnswers.get(key);
  seen.add(key);
  const answer = callersLeaveOffOnce(state, info, index, keys, depth, seen);
  state.callerAnswers.set(key, answer);
  return answer;
}

/**
 * `state.hiddenWhy` when THIS proof was refused because a computed global
 * access voided it, else null. A non-exported function's answer is "no" for
 * that reason alone when `state.hiddenCall` is set (callersLeaveOffOnce reads
 * it before any caller), so the reason is the cause of this answer, not just
 * a fact about the file. An exported function is refused before the file is
 * read for hidden calls and reports nothing.
 */
function voidReason(state, info) {
  return !info.exported && state.hiddenCall && state.hiddenWhy ? state.hiddenWhy : null;
}

function callersLeaveOffOnce(state, info, index, keys, depth, seen) {
  if (info.exported) return false;
  if (state.hiddenCall === undefined) {
    state.hiddenCall = HIDDEN_CALL_RE.test(state.code);
    // Why the proof is void when it is a COMPUTED name: `{ kind, line, why }` on
    // `state.hiddenWhy`, for whoever reports the finding to say (`window[fnName]`:
    // "computed global access — cannot prove it isn't eval").
    state.hiddenWhy = state.hiddenCall ? null : computedHiddenReason(state);
    if (state.hiddenWhy) state.hiddenCall = true;
  }
  if (state.hiddenCall) return false;
  if (enclosingBlocks(state.blocks, info.nameAt).length === 0 && !MODULE_RE.test(state.code)) return false;
  for (const m of mentions(state.code, info.fnName, info.nameAt)) {
    if (m.kind === 'shadow') continue;
    if (m.kind !== 'call') return false; // exported, imported, assigned, or handed on by reference
    const arg = argumentAt(m, index);
    if (!arg || !valueLeavesOff(state, arg.text, arg.at, keys, depth + 1, seen)) return false;
  }
  return true;
}

module.exports = { callersLeaveOff };
