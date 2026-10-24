'use strict';
/**
 * Is this `console.log/debug/info(...)` call DELIBERATE output — something
 * the author meant a user to see — rather than debugging left behind? The
 * one question codeQuality's console rule asks before it calls a library's
 * console write a blocking error (src/modules/code-quality.js
 * `_isDeliberateLogging`). A deliberate write is still reported, as a
 * warning: it is console output in a library, it is not a leftover.
 *
 * Three shapes, each read from the code's structure on the masked text
 * (strings, template literals and comments blanked, offsets kept), never
 * from a name or a path (real-world corpus, verdicts on main a4056b18,
 * 2026-10-24):
 *
 *   flag-guarded   the call runs only when a debug/verbose FLAG is on:
 *                  inside the consequent of `if (<flag>)` (or of
 *                  `if (<flag> && …)`), as `<flag> && console.log(…)`, or
 *                  after an `if (!<flag>) return` at the top level of an
 *                  enclosing block — and the flag is the CALLER's switch: its
 *                  root is a parameter of an enclosing function (or
 *                  destructured from one) or `process.env`, and no write in
 *                  the file turns it on (review of #6980). hono
 *                  src/middleware/language/language.ts:247-248
 *                  `if (options.debug) { console.log(…) }`, and
 *                  src/helper/dev/index.ts:66-71 `if (!opts?.verbose) {
 *                  return }` before the verbose route listing.
 *   default        the call is the `else` of `if (X) { X(args) }`: the
 *   reporter       default implementation of a reporter the caller can
 *                  replace, given the same arguments. hono
 *                  src/middleware/cache/index.ts:86-92.
 *   deprecation    the call's ONLY argument is one fixed string that opens
 *   notice         with a deprecation marker (`DEPRECATION:`,
 *                  `[DEPRECATED]`, `Deprecated -`). rails
 *                  actioncable/app/javascript/action_cable/
 *                  index_with_name_deprecation.js:2 and its rollup output
 *                  app/assets/javascripts/action_cable.js:495.
 *
 * Everything else answers null and the rule keeps its severity: a flag the
 * file itself switches on (`const DEBUG = true`, `{ verbose: true }`,
 * `debug ?? true` — debugging left on), a negated
 * flag, an `||`/`??`/ternary condition, a flag that is not named
 * debug/verbose, an else of a debug guard, a guard whose consequent does
 * more than `return`, a reporter branch that passes different arguments, a
 * deprecation string with a second argument or a template hole.
 */

const { matchForward, matchBackward, skipWs, skipWsBack } = require('./js-functions');

/** A debug/verbose flag: an identifier or member chain whose last segment names one. */
const FLAG_RE = /^(?:[A-Za-z_$][\w$]*\??\.)*(?:is)?(?:debug|verbose)(?:Mode|Logging|Enabled)?$/i;
// No two `\s*` meet across an optional token: that shape backtracks
// quadratically on a long run of spaces (review of #6980).
const DEPRECATION_RE = /^\s*(?:\[\s*)?deprecat(?:ion|ed)(?:\s+warning)?\s*(?:\]|:|-|–|—)/i;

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
  let on = new RegExp(`(?<![\\w$.])${r}\\s*${ASSIGN_OP}`).test(code) || new RegExp(`\\bObject\\s*\\.\\s*assign\\s*\\(\\s*${r}\\b`).test(code);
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
  const out = new Set();
  const pattern = (text) => {
    let t = text.trim().replace(/^\.\.\./, '').trim();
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
          const kv = /^\s*(?:\.\.\.)?\s*([A-Za-z_$][\w$]*)\s*(\??\s*:)?/.exec(part);
          if (!kv) continue;
          if (kv[2] && !kv[2].includes('?')) pattern(part.slice(kv[0].length));
          else out.add(kv[1]);
        } else pattern(part);
      }
      return;
    }
    const id = /^([A-Za-z_$][\w$]*)/.exec(t);
    if (id) out.add(id[1]);
  };
  for (const p of splitDepth0(list)) pattern(p);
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
      if (names.has(m[2])) for (const n of boundNames(`{${m[1]}}`)) names.add(n);
    }
  }
  state.params.set(open, names);
  return names;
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
  if (!env && !blocks.some((open) => { const n = functionParams(state, open); return n && n.has(root); })) return false;
  return !flagWrittenOn(state, env ? 'process.env' : root, seg);
}

/** True when `cond` (masked text of an if condition) holds only if an opt-in debug/verbose flag is on. */
function conditionRequiresFlag(cond, state, pos, blocks) {
  const flat = flattenParens(cond).replace(/\?\./g, '.');
  if (/\|\||\?\?|\?|,|!|=/.test(flat.replace(/&&/g, ''))) return false;
  return flat.split('&&').some((part) => {
    const p = part.replace(/\s+/g, '');
    return FLAG_RE.test(p) && flagIsOptIn(state, pos, blocks, p);
  });
}

/** The flag of a `!<flag>` condition (the early-return guard), or null. */
function negatedFlag(cond) {
  const c = cond.replace(/\s+/g, '');
  const m = /^!\(?([^()]*)\)?$/.exec(c);
  return m && FLAG_RE.test(m[1]) ? m[1] : null;
}

/** `text` with everything inside nested parens blanked (one level of the condition is what counts). */
function flattenParens(text) {
  let depth = 0;
  let out = '';
  for (const ch of text) {
    if (ch === '(') { depth += 1; out += ' '; } else if (ch === ')') { depth = Math.max(0, depth - 1); out += ' '; } else out += depth > 0 ? ' ' : ch;
  }
  return out;
}

/**
 * If the text just before `at` (exclusive) ends with `if (<cond>)` — the
 * header of a statement whose body starts at `at` — return { cond, ifAt,
 * elseBefore } where `elseBefore` says the `if` is itself an `else if`.
 * Null otherwise.
 */
function ifHeaderBefore(code, at) {
  const close = skipWsBack(code, at - 1);
  if (close < 0 || code[close] !== ')') return null;
  const open = matchBackward(code, close);
  if (open < 0) return null;
  const kw = skipWsBack(code, open - 1);
  if (kw < 1 || code.slice(kw - 1, kw + 1) !== 'if' || /[\w$]/.test(code[kw - 2] || '')) return null;
  const before = skipWsBack(code, kw - 2);
  const elseBefore = before >= 3 && code.slice(before - 3, before + 1) === 'else' && !/[\w$]/.test(code[before - 4] || '');
  return { cond: code.slice(open + 1, close), ifAt: kw - 1, elseBefore };
}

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

/**
 * Every `if (!<flag>) return` / `if (!<flag>) { return … }` that is a
 * TOP-LEVEL statement of the block opened at `open`: `{ flag, end }`.
 * One linear pass over the block's own top level — nested blocks are jumped
 * through the block index, never re-read — cached per block, so a file is
 * read about once however deep its nesting or however many calls it holds
 * (review of #6980: the first version re-scanned blanked nested text with a
 * backtracking regex, 455 ms → 16.3 s on a 602 KB file).
 */
function earlyReturnGuards(state, open) {
  if (state.guards.has(open)) return state.guards.get(open);
  const { code } = state;
  const closeAt = blockClose(state, open);
  const limit = closeAt < 0 ? code.length : closeAt;
  const guards = [];
  let depth = 0;
  let atStart = true;
  for (let i = open + 1; i < limit; i++) {
    const ch = code[i];
    if (ch === '{') {
      const c = blockClose(state, i);
      if (c < 0 || c >= limit) break;
      i = c;
      atStart = depth === 0;
      continue;
    }
    if (ch === '(' || ch === '[') { depth++; atStart = false; continue; }
    if (ch === ')' || ch === ']') { depth = Math.max(0, depth - 1); continue; }
    if (depth > 0) continue;
    if (ch === ';' || ch === '\n' || ch === '}') { atStart = true; continue; }
    if (ch === ' ' || ch === '\t' || ch === '\r') continue;
    if (atStart && ch === 'i' && code[i + 1] === 'f' && !/[\w$]/.test(code[i + 2] || '')) {
      const paren = skipWs(code, i + 2);
      if (code[paren] === '(') {
        const close = matchForward(code, paren);
        const flag = close > 0 && close < limit ? negatedFlag(code.slice(paren + 1, close)) : null;
        if (flag) {
          const bodyAt = skipWs(code, close + 1);
          if (code[bodyAt] === '{') {
            const bodyEnd = blockClose(state, bodyAt);
            if (bodyEnd > 0 && bodyEnd < limit && /^\s*return\b[^;{}]*;?\s*$/.test(code.slice(bodyAt + 1, bodyEnd))) guards.push({ flag, end: bodyEnd });
          } else {
            const ret = /^return\b[^;{}\n]*(?:;|\n)/.exec(code.slice(bodyAt, bodyAt + 4096));
            if (ret) guards.push({ flag, end: bodyAt + ret[0].length });
          }
        }
      }
    }
    atStart = false;
  }
  state.guards.set(open, guards);
  return guards;
}

/** Does an opt-in early-return guard at the top level of the block opened at `open` end before `pos`? */
function earlyReturnGuardBefore(state, open, pos, blocks) {
  return earlyReturnGuards(state, open).some((g) => g.end < pos && flagIsOptIn(state, pos, blocks, g.flag));
}

/** Is the block opened at `open` the body of a hoisted `function name(…) {` declaration statement? */
function isFunctionDeclarationBody(code, open) {
  const close = skipWsBack(code, open - 1);
  if (close < 0 || code[close] !== ')') return false;
  const paren = matchBackward(code, close);
  if (paren < 0) return false;
  const head = code.slice(Math.max(0, paren - 200), paren);
  return /(?:^|[;{}\n])\s*(?:export\s+(?:default\s+)?)?(?:async\s+)?function\s*\*?\s*[A-Za-z_$][\w$]*\s*$/.test(head);
}

/** The argument text of the call whose `(` is at `open` (masked and raw), or null. */
function callArgs(code, raw, open) {
  const close = matchForward(code, open);
  return close < 0 ? null : { masked: code.slice(open + 1, close), raw: raw.slice(open + 1, close), close };
}

/** Is the console call the default branch of `if (X) { X(<same args>) } else { console.…(<same args>) }`? */
function isDefaultReporter(state, blockOpen, pos, consoleArgs, consoleClose) {
  const { code, raw } = state;
  const elseKw = skipWsBack(code, blockOpen - 1);
  if (code.slice(elseKw - 3, elseKw + 1) !== 'else' || /[\w$]/.test(code[elseKw - 4] || '')) return false;
  // The console call is the else block's whole body: first token after the
  // `{`, and nothing but `;` and whitespace after it (local reads only).
  if (skipWs(code, blockOpen + 1) !== pos) return false;
  let after = consoleClose + 1;
  while (after < code.length && /[\s;]/.test(code[after])) after++;
  if (after !== blockClose(state, blockOpen)) return false;
  const prevClose = skipWsBack(code, elseKw - 4);
  if (code[prevClose] !== '}') return false;
  const prevOpen = matchBackward(code, prevClose);
  const head = prevOpen < 0 ? null : ifHeaderBefore(code, prevOpen);
  if (!head) return false;
  const reporter = head.cond.replace(/\s+/g, '');
  if (!/^(?:[A-Za-z_$][\w$]*\??\.)*[A-Za-z_$][\w$]*$/.test(reporter)) return false;
  const body = code.slice(prevOpen + 1, prevClose);
  const call = /^\s*([A-Za-z_$][\w$.?]*)\s*\(/.exec(body);
  if (!call || call[1].replace(/\?/g, '') !== reporter.replace(/\?/g, '')) return false;
  const open = prevOpen + 1 + call[0].length - 1;
  const args = callArgs(code, raw, open);
  if (!args || code.slice(args.close + 1, prevClose).replace(/[\s;]/g, '') !== '') return false;
  return args.raw.replace(/\s+/g, '') === consoleArgs.raw.replace(/\s+/g, '') && consoleArgs.raw.trim() !== '';
}

/**
 * Why the console call at (`index`, `col`) is deliberate, or null.
 * @param {string[]} rawLines
 * @param {string[]} maskedLines  same lines, strings/templates/comments blanked
 * @param {number} index          zero-based line of the call
 * @param {number} col            column of `console` on that line
 * @returns {string|null}
 */
let joined = { masked: null };
/** Per-file state — the file as one string (masked and raw), line offsets, the block index and caches — built once per file. */
function fileText(rawLines, maskedLines) {
  if (joined.masked !== maskedLines) {
    const starts = [];
    let at = 0;
    for (const l of maskedLines) { starts.push(at); at += l.length + 1; }
    const code = maskedLines.join('\n');
    joined = { masked: maskedLines, code, raw: rawLines.join('\n'), starts, blocks: blockIndex(code), guards: new Map(), params: new Map(), writes: new Map() };
  }
  return joined;
}

const CONSOLE_CALL_RE = /console\s*\.\s*(?:log|debug|info)\s*\(/y;

function deliberateConsoleReason(rawLines, maskedLines, index, col) {
  const state = fileText(rawLines, maskedLines);
  const { code, raw, starts, blocks: idx } = state;
  if (code.length !== raw.length || index >= starts.length) return null;
  const pos = starts[index] + col;
  CONSOLE_CALL_RE.lastIndex = pos;
  const call = CONSOLE_CALL_RE.exec(code);
  if (!call) return null;
  const args = callArgs(code, raw, pos + call[0].length - 1);
  if (!args) return null;

  const lit = /^\s*(['"`])([\s\S]*)\1\s*$/.exec(args.raw);
  if (lit && args.masked.replace(/\s/g, '').length === 2 && !(lit[1] === '`' && lit[2].includes('${'))
    && DEPRECATION_RE.test(lit[2])) {
    return 'a deprecation notice: one fixed string, the output the shim exists to print';
  }

  const blocks = enclosingBlocks(idx, pos);
  // Braceless consequent: `if (debug) console.log(…)`.
  const bare = ifHeaderBefore(code, pos);
  if (bare && conditionRequiresFlag(bare.cond, state, pos, blocks)) return `runs only when \`${bare.cond.trim()}\` is on (opt-in diagnostics)`;

  // Short-circuit statement: `opts.verbose && console.log(…)`.
  const amp = skipWsBack(code, pos - 1);
  if (amp >= 1 && code[amp] === '&' && code[amp - 1] === '&') {
    const end = skipWsBack(code, amp - 2);
    let start = end;
    while (start >= 0 && /[\w$.?]/.test(code[start])) start--;
    const before = skipWsBack(code, start);
    const flag = code.slice(start + 1, end + 1);
    if (flag && (before < 0 || ';{}\n'.includes(code[before]) || code[before] === undefined) && /^[\s]*$/.test(code.slice(Math.max(0, before + 1), start + 1))
      && conditionRequiresFlag(flag, state, pos, blocks)) return `runs only when \`${flag}\` is on (opt-in diagnostics)`;
  }

  if (blocks.length && isDefaultReporter(state, blocks[0], pos, args, args.close)) {
    return 'the default branch of a reporter the caller can replace (`if (fn) fn(x) else console…(x)`)';
  }
  // A function DECLARATION is hoisted to the top of its enclosing block, so
  // code before an early-return guard can call it: once the walk leaves one,
  // outer early-return guards prove nothing. (An `if` consequent still does:
  // a declaration inside it is only bound when the block runs.)
  let hoisted = false;
  for (const open of blocks) {
    const head = ifHeaderBefore(code, open);
    if (head && conditionRequiresFlag(head.cond, state, pos, blocks)) return `runs only when \`${head.cond.trim()}\` is on (opt-in diagnostics)`;
    if (!hoisted && earlyReturnGuardBefore(state, open, pos, blocks)) return 'runs only after a debug/verbose early-return guard (opt-in diagnostics)';
    if (isFunctionDeclarationBody(code, open)) hoisted = true;
  }
  return null;
}

module.exports = { deliberateConsoleReason };
