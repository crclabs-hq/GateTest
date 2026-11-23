'use strict';
/**
 * `const raw = process.env.X;` (optionally through Number / parseInt / String)
 * whose binding the code tests before anything else can use it.
 *   near  the next five lines test the binding (`!raw`, `raw ||`, `raw ?? d`,
 *         `Number.isFinite(raw)`, `raw > 0`): any test counts.
 *   far   every later mention of the binding (in the file for a module-level
 *         binding, in the enclosing block for a local one) is itself a test or
 *         sits where a test of the binding dominates it. One use that no test
 *         covers (`if (!tok) console.warn(); connect(tok)`) leaves it unguarded.
 */
const { blockAt, UNKNOWN_BLOCK } = require('./file-ctx');
const { dominated } = require('./guards-js');

const BOUND_READ_RE = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::\s*[^=]+)?=\s*(?:(?:Number|parseInt|parseFloat|String)\(\s*)?$/;
const WINDOW_LINES = 5;
const WINDOW_TEXT = 2000;
const MAX_MENTIONS = 64;

const before = (s, at, n) => s.slice(Math.max(0, at - n), at);

// The name a read is bound to, or null.
function boundName(raw, start, end) {
  const bm = BOUND_READ_RE.exec(before(raw, start, 240));
  return bm && /^\s*(?:\)\s*)?(?:;|$)/.test(raw.slice(end, end + 40)) ? bm[1] : null;
}

// Is the identifier at `q` (length `len`) used as a TEST in `t`: `!x`, `x ?? d`,
// `x || d`, `x ? a : b`, `x === y`, `x > 0`, `isFinite(x)`, `if (x)`. `wide` adds
// `x && y` and `Boolean(a || x)`.
function testedAt(t, q, len, wide) {
  const lead = before(t, q, 200);
  const tail = t.slice(q + len, q + len + 60);
  return /!\s*$/.test(lead)
    || /^\s*(?:\?\?|\|\||\?(?![.?])|[!=]==?|[<>]=?)/.test(tail)
    || (wide && /^\s*&&/.test(tail))
    || /\b(?:isFinite|isNaN|isInteger)\(\s*$/.test(lead)
    || (wide && /\bBoolean\([^()]*$/.test(lead))
    || (/\b(?:if|while)\s*\(\s*$/.test(lead) && /^\s*\)/.test(tail));
}

function nearChecked(ctx, name, i) {
  const nearText = ctx.masked.slice(i + 1, i + 1 + WINDOW_LINES).join('\n').slice(0, WINDOW_TEXT);
  for (let q = nearText.indexOf(name); q !== -1; q = nearText.indexOf(name, q + 1)) {
    if (/[\w$]/.test(nearText[q - 1] || ' ') || /[\w$]/.test(nearText[q + name.length] || ' ')) continue;
    if (testedAt(nearText, q, name.length, false)) return true;
  }
  return false;
}

// Every mention after `from` up to `until`, each a test or dominated by one.
function farChecked(ctx, s, name, from, until) {
  const list = ctx.mentions().get(name);
  if (!list) return false;
  let lo = 0;
  let hi = list.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (list[mid] < from) lo = mid + 1; else hi = mid; }
  if (lo >= list.length || list[lo] >= until || list.length - lo > MAX_MENTIONS * 4) return false;
  let seen = 0;
  for (let k = lo; k < list.length && list[k] < until; k += 1) {
    const q = list[k];
    seen += 1;
    if (seen > MAX_MENTIONS) return false;
    if (/\b(?:const|let|var)\s+$/.test(before(s.text, q, 12))) return false;
    if (!testedAt(s.text, q, name.length, true) && !dominated(s, q, `@${name}`, q + name.length)) return false;
  }
  return true;
}

function boundGuarded(ctx, s, r, rawLine) {
  if (nearChecked(ctx, r.bind, r.i)) return true;
  const starts = ctx.lineStart();
  const from = starts[r.i] + r.end;
  let until = Infinity;
  if (/^\s/.test(rawLine)) {
    const b = blockAt(s, from);
    if (b === UNKNOWN_BLOCK) return false;
    if (b >= 0 && s.closeAt[b] !== -1) until = s.closeAt[b];
  }
  return farChecked(ctx, s, r.bind, from, until);
}

module.exports = { boundName, boundGuarded, nearChecked };
