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
 *                  `if (<flag> && …)`), or after an `if (!<flag>) return`
 *                  at the top level of an enclosing block. hono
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

const { matchForward, matchBackward, skipWsBack } = require('./js-functions');

/** A debug/verbose flag: an identifier or member chain whose last segment names one. */
const FLAG_RE = /^(?:[A-Za-z_$][\w$]*\??\.)*(?:is)?(?:debug|verbose)(?:Mode|Logging|Enabled)?$/i;
const DEPRECATION_RE = /^\s*\[?\s*deprecat(?:ion|ed)\s*(?:warning\s*)?(?:\]|:|-|–|—)/i;

/**
 * Is `flag` a real switch in this file — one the file never turns ON by
 * itself? `const DEBUG = true`, `this.verbose = true`, `{ debug: true }`,
 * `debug ?? true`, `process.env.DEBUG = '1'` make the "guarded" output
 * unconditional: that is debugging left on, the rule's own defect. Judged on
 * the masked file by the flag's last segment, so any such write anywhere
 * withholds the answer (an over-match only keeps the error).
 */
function flagIsOffUnlessSet(code, flag) {
  const seg = flag.replace(/\?\./g, '.').split('.').pop();
  const id = seg.replace(/[$]/g, '\\$');
  const on = new RegExp(`(?<![\\w$])${id}\\s*(?:=(?!=)|:)\\s*(?:true\\b|!0\\b|[1-9]|['"\`])|(?<![\\w$])${id}\\b[^;\\n]*(?:\\?\\?|\\|\\|)\\s*(?:true\\b|!0\\b)`);
  return !on.test(code);
}

/** True when `cond` (masked text of an if condition) holds only if a debug/verbose flag is on. */
function conditionRequiresFlag(cond, code) {
  const flat = flattenParens(cond).replace(/\?\./g, '.');
  if (/\|\||\?\?|\?|,|!|=/.test(flat.replace(/&&/g, ''))) return false;
  return flat.split('&&').some((part) => {
    const p = part.replace(/\s+/g, '');
    return FLAG_RE.test(p) && flagIsOffUnlessSet(code, p);
  });
}

/** True when `cond` is `!<flag>` exactly (the early-return guard). */
function conditionIsNegatedFlag(cond, code) {
  const c = cond.replace(/\s+/g, '');
  const m = /^!\(?([^()]*)\)?$/.exec(c);
  return Boolean(m) && FLAG_RE.test(m[1]) && flagIsOffUnlessSet(code, m[1]);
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

/** Top-level statements' text of the block opened at `open`, up to `limit`. */
function topLevelPrefix(code, open, limit) {
  let depth = 0;
  let out = '';
  for (let i = open + 1; i < limit; i++) {
    const ch = code[i];
    if ('({['.includes(ch)) { depth++; out += depth === 1 ? ch : ' '; continue; }
    if (')}]'.includes(ch)) { depth--; out += depth === 0 ? ch : ' '; continue; }
    out += depth === 0 ? ch : (ch === '\n' ? '\n' : ' ');
  }
  return out;
}

/**
 * Where each `if (!<flag>) return` / `if (!<flag>) { return … }` that is a
 * TOP-LEVEL statement of the block opened at `open` ends. Read once per
 * block and cached for the file, so a block holding thousands of console
 * calls is scanned once, not once per call.
 */
function earlyReturnGuards(code, open, cache) {
  if (cache.has(open)) return cache.get(open);
  const closeAt = matchForward(code, open);
  const limit = closeAt < 0 ? code.length : closeAt;
  const re = /(?:^|[;{}\n])\s*if\s*\(/g;
  const top = topLevelPrefix(code, open, limit);
  const ends = [];
  let m;
  while ((m = re.exec(top)) !== null) {
    const parenAt = open + 1 + m.index + m[0].length - 1;
    const close = matchForward(code, parenAt);
    if (close < 0 || close >= limit) continue;
    if (!conditionIsNegatedFlag(code.slice(parenAt + 1, close), code)) continue;
    const brace = /^\s*\{/.exec(code.slice(close + 1, close + 1 + 4096));
    if (brace) {
      const bodyEnd = matchForward(code, close + brace[0].length);
      if (bodyEnd < 0 || bodyEnd >= limit) continue;
      if (/^\s*return\b[^;{}]*;?\s*$/.test(code.slice(close + brace[0].length + 1, bodyEnd))) ends.push(bodyEnd);
    } else {
      const ret = /^\s*return\b[^;{}\n]*(?:;|\n)/.exec(code.slice(close + 1, close + 1 + 4096));
      if (ret) ends.push(close + ret[0].length);
    }
  }
  cache.set(open, ends);
  return ends;
}

/** Does an early-return guard at the top level of the block opened at `open` end before `pos`? */
function earlyReturnGuardBefore(code, open, pos, cache) {
  return earlyReturnGuards(code, open, cache).some((end) => end < pos);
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
function isDefaultReporter(code, raw, blockOpen, consoleArgs, consoleClose) {
  const elseKw = skipWsBack(code, blockOpen - 1);
  if (code.slice(elseKw - 3, elseKw + 1) !== 'else' || /[\w$]/.test(code[elseKw - 4] || '')) return false;
  const blockClose = matchForward(code, blockOpen);
  if (blockClose < 0 || code.slice(consoleClose + 1, blockClose).replace(/[\s;]/g, '') !== '') return false;
  if (code.slice(blockOpen + 1, consoleClose).replace(/\s/g, '').replace(/^console\.(?:log|debug|info)\(.*$/, '') !== '') return false;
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
let joined = { masked: null, code: '', raw: '', starts: [], blocks: null, guards: null };
/** The file as one string (masked and raw) and each line's offset — built once per file. */
function fileText(rawLines, maskedLines) {
  if (joined.masked !== maskedLines) {
    const starts = [];
    let at = 0;
    for (const l of maskedLines) { starts.push(at); at += l.length + 1; }
    const code = maskedLines.join('\n');
    joined = { masked: maskedLines, code, raw: rawLines.join('\n'), starts, blocks: blockIndex(code), guards: new Map() };
  }
  return joined;
}

function deliberateConsoleReason(rawLines, maskedLines, index, col) {
  const { code, raw, starts, blocks: idx, guards } = fileText(rawLines, maskedLines);
  if (code.length !== raw.length || index >= starts.length) return null;
  const pos = starts[index] + col;
  const call = /^console\s*\.\s*(?:log|debug|info)\s*\(/.exec(code.slice(pos));
  if (!call) return null;
  const args = callArgs(code, raw, pos + call[0].length - 1);
  if (!args) return null;

  const lit = /^\s*(['"`])([\s\S]*)\1\s*$/.exec(args.raw);
  if (lit && args.masked.replace(/\s/g, '').length === 2 && !(lit[1] === '`' && lit[2].includes('${'))
    && DEPRECATION_RE.test(lit[2])) {
    return 'a deprecation notice: one fixed string, the output the shim exists to print';
  }

  // Braceless consequent: `if (debug) console.log(…)`.
  const bare = ifHeaderBefore(code, pos);
  if (bare && conditionRequiresFlag(bare.cond, code)) return `runs only when \`${bare.cond.trim()}\` is on (opt-in diagnostics)`;

  const blocks = enclosingBlocks(idx, pos);
  if (blocks.length && isDefaultReporter(code, raw, blocks[0], args, args.close)) {
    return 'the default branch of a reporter the caller can replace (`if (fn) fn(x) else console…(x)`)';
  }
  // A function DECLARATION is hoisted to the top of its enclosing block, so
  // code before an early-return guard can call it: once the walk leaves one,
  // outer early-return guards prove nothing. (An `if` consequent still does:
  // a declaration inside it is only bound when the block runs.)
  let hoisted = false;
  for (const open of blocks) {
    const head = ifHeaderBefore(code, open);
    if (head && conditionRequiresFlag(head.cond, code)) return `runs only when \`${head.cond.trim()}\` is on (opt-in diagnostics)`;
    if (!hoisted && earlyReturnGuardBefore(code, open, pos, guards)) return 'runs only after a debug/verbose early-return guard (opt-in diagnostics)';
    if (isFunctionDeclarationBody(code, open)) hoisted = true;
  }
  return null;
}

module.exports = { deliberateConsoleReason };
