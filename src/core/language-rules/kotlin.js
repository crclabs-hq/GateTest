'use strict';
/** Kotlin line rules (matched on literal-mask.js masked lines). */

const { splitTopLevel } = require('../source-strip');
const idioms = require('../language-idioms');

const TODO_CALL_RE = /(?<![.@\w])(?:kotlin\.)?TODO\s*\(/g;
const DECL_BEFORE_RE = /\b(?:class|interface|object|fun|annotation)\s+$/;
const UNSUPPORTED_MSG_RE = /^TODO\s*\(\s*"((?:[^"\\]|\\.)+)"\s*\)$/;

function closeParen(text, open) {
  let depth = 0;
  for (let k = open; k < text.length; k += 1) {
    if (text[k] === '(') depth += 1;
    else if (text[k] === ')' && --depth === 0) return k;
  }
  return -1;
}

/** Bare Kotlin unimplemented-stub calls, excluding member calls, declarations, >1-arg enum entries, and unsupported-feature throws. */
function detectTodoCall(ctx) {
  TODO_CALL_RE.lastIndex = 0;
  let m;
  while ((m = TODO_CALL_RE.exec(ctx.masked)) !== null) {
    const start = m.index;
    if (DECL_BEFORE_RE.test(ctx.masked.slice(Math.max(0, start - 32), start))) continue;
    const open = start + m[0].length - 1;
    const close = closeParen(ctx.masked, open);
    let rawCall;
    if (close !== -1) {
      const inner = ctx.masked.slice(open + 1, close).trim();
      if (inner && splitTopLevel(inner, ',').filter((s) => s.trim().length > 0).length > 1) continue;
      rawCall = ctx.raw.slice(start, close + 1).replace(/^kotlin\./, '');
    } else {
      const mClose = closeParen(ctx.maskedLines.slice(ctx.index, ctx.index + 8).join('\n'), open);
      const joinedRaw = ctx.rawLines.slice(ctx.index, ctx.index + 8).join('\n');
      const slice = (mClose !== -1 ? joinedRaw.slice(start, mClose + 1) : ctx.raw.slice(start)).replace(/^kotlin\./, '');
      const tq = /^[A-Z]+\s*\(\s*"""([\s\S]*?)"""\s*\)$/.exec(slice);
      rawCall = tq ? `${slice.slice(0, slice.indexOf('('))}("${tq[1].replace(/["\r\n]+/g, ' ').trim()}")` : slice;
    }
    const fakeMatch = Object.assign([rawCall], { index: start });
    const exempt = UNSUPPORTED_MSG_RE.test(rawCall)
      && Boolean(idioms.isUnsupportedFeatureTodo(ctx.raw, ctx.rawLines, ctx.index, fakeMatch, '', ctx.relPath, ctx.repo));
    if (!exempt) return true;
  }
  return false;
}

const KOTLIN_SPEC = {
  name: 'kotlin',
  displayName: 'Kotlin',
  extensions: ['.kt', '.kts'],
  testFilePattern: /(?:Tests?|Spec)\.kts?$|(^|\/)(?:tests?|[a-z][a-zA-Z0-9]*Test|test[A-Z][a-zA-Z0-9]*)\//,
  patterns: [
    { name: 'not-null-assert', pattern: /!!(?![!=])/, severity: 'warning',
      message: '!! (not-null assertion) throws NullPointerException — defeats Kotlin null safety',
      suggestion: 'Use ?.let { }, ?: (Elvis), or handle null explicitly.' },
    { name: 'println-in-lib', pattern: /^\s*println\s*\(/, severity: 'info',
      message: 'println in source — use a logger',
      suggestion: 'Use SLF4J or a Kotlin logging library.' },
    { name: 'todo-call', detect: detectTodoCall, severity: 'error',
      message: 'Kotlin unimplemented-stub call left in code — throws NotImplementedError at runtime',
      suggestion: 'Replace with real implementation before merge.' },
  ],
};

module.exports = { KOTLIN_SPEC, detectTodoCall };
