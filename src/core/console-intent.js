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
const { flagIsOptIn, blockIndex, enclosingBlocks, blockClose } = require('./js-flag-owner');

/** A debug/verbose flag: an identifier or member chain whose last segment names one. */
const FLAG_RE = /^(?:[A-Za-z_$][\w$]*\??\.)*(?:is)?(?:debug|verbose)(?:Mode|Logging|Enabled)?$/i;
const ENV_DEBUG_FLAG_RE = /^process\??\.env\??\.(?:[A-Z0-9_]+_(?:DEBUG|VERBOSE)|(?:DEBUG|VERBOSE)_[A-Z0-9_]+|DEBUG|VERBOSE)$/i;
const TRUTHY_FLAG_LIT_RE = /^(?:true|['"`](?:1|true|yes|on)['"`])$/i;
// No two `\s*` meet across an optional token: that shape backtracks
// quadratically on a long run of spaces (review of #6980).
const DEPRECATION_RE = /^\s*(?:\[\s*)?deprecat(?:ion|ed)(?:\s+warning)?\s*(?:\]|:|-|–|—)/i;

const isDebugFlagName = (name) => FLAG_RE.test(name) || ENV_DEBUG_FLAG_RE.test(name);

/** Extract opt-in flag name from a single `&&` clause: bare `flag` or `flag === true/'1'/'true'/'yes'/'on'`. */
function flagInClause(maskedClause, rawClause) {
  const m = maskedClause.replace(/\s+/g, '');
  if (!/[|=!?,]/.test(m)) return isDebugFlagName(m) ? m : null;
  const eq = /^([^=!<>|&?,]+)==={0,1}([^=!<>|&?,]*)$/.exec(m);
  if (!eq || !isDebugFlagName(eq[1])) return null;
  const rawEq = /^[^=]+===?\s*([\s\S]+?)\s*$/.exec((rawClause || '').trim());
  return rawEq && TRUTHY_FLAG_LIT_RE.test(rawEq[1].trim()) ? eq[1] : null;
}

/** True when `cond` (masked text of an if condition) holds only if an opt-in debug/verbose flag is on. */
function conditionRequiresFlag(cond, state, pos, blocks, rawCond = null) {
  const flat = flattenParens(cond).replace(/\?\./g, '.');
  if (/\|\||\?\?|\?|,|!/.test(flat.replace(/&&/g, ''))) return false;
  const maskedParts = flat.split('&&');
  const rawParts = rawCond ? flattenParens(rawCond).replace(/\?\./g, '.').split('&&') : [];
  return maskedParts.some((part, i) => {
    const flag = flagInClause(part, rawParts[i] || part);
    return Boolean(flag && flagIsOptIn(state, pos, blocks, flag));
  });
}

/** The flag of a `!<flag>` condition (the early-return guard), or null. */
function negatedFlag(cond) {
  const c = cond.replace(/\s+/g, '');
  const m = /^!\(?([^()]*)\)?$/.exec(c);
  return m && isDebugFlagName(m[1]) ? m[1] : null;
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
function ifHeaderBefore(code, at, raw = null) {
  const close = skipWsBack(code, at - 1);
  if (close < 0 || code[close] !== ')') return null;
  const open = matchBackward(code, close);
  if (open < 0) return null;
  const kw = skipWsBack(code, open - 1);
  if (kw < 1 || code.slice(kw - 1, kw + 1) !== 'if' || /[\w$]/.test(code[kw - 2] || '')) return null;
  const before = skipWsBack(code, kw - 2);
  const elseBefore = before >= 3 && code.slice(before - 3, before + 1) === 'else' && !/[\w$]/.test(code[before - 4] || '');
  return { cond: code.slice(open + 1, close), rawCond: raw ? raw.slice(open + 1, close) : null, ifAt: kw - 1, elseBefore };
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
 * @param {{repo?: {texts: Function}, file?: string, out?: object}} [ctx]  the repo view and
 *   this file's path; without a repo view, a flag whose proof needs other
 *   files (an exported function, process.env) is not proven. `out`, when
 *   given, gets `out.notProven`: `{ kind, line, why }` when the call is NOT
 *   deliberate and its flag proof was refused because a computed global
 *   access (`window[fnName]`) voided it, else null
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

function deliberateConsoleReason(rawLines, maskedLines, index, col, { repo = null, file = null, out = null } = {}) {
  const reason = deliberateReason(rawLines, maskedLines, index, col, repo, file);
  // Not deliberate, and the flag proof was refused because a computed global
  // access voided it: hand the reason on (`{ kind, line, why }`, from
  // js-computed-calls.js) so the finding says why the flag is not proven off.
  // Nothing is added when the proof was never consulted or failed for another reason.
  if (out) out.notProven = reason === null ? fileText(rawLines, maskedLines).voidedWhy : null;
  return reason;
}

function deliberateReason(rawLines, maskedLines, index, col, repo, file) {
  const state = fileText(rawLines, maskedLines);
  state.voidedWhy = null;
  // The run's repo view (every non-test text file) and this file's absolute
  // path: the flag proof reads callers and committed .env files with them.
  state.repo = repo;
  state.file = file ? require('path').resolve(file) : null;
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
  const bare = ifHeaderBefore(code, pos, raw);
  if (bare && conditionRequiresFlag(bare.cond, state, pos, blocks, bare.rawCond)) return `runs only when \`${bare.cond.trim()}\` is on (opt-in diagnostics)`;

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
    const head = ifHeaderBefore(code, open, raw);
    if (head && conditionRequiresFlag(head.cond, state, pos, blocks, head.rawCond)) return `runs only when \`${head.cond.trim()}\` is on (opt-in diagnostics)`;
    if (!hoisted && earlyReturnGuardBefore(state, open, pos, blocks)) return 'runs only after a debug/verbose early-return guard (opt-in diagnostics)';
    if (isFunctionDeclarationBody(code, open)) hoisted = true;
  }
  return null;
}

module.exports = { deliberateConsoleReason };
