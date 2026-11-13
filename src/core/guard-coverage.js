'use strict';
/**
 * Does a guard cover THIS value before THIS sink? One definition (Doctrine 4).
 *
 * The shape it replaces is a window of lines around a sink in which any guard
 * KEYWORD clears the finding:
 *
 *     if (req.query.mode.startsWith('x')) { ... }
 *     fs.readFile('/data/' + req.query.name, cb);     // "guarded" by startsWith
 *
 * A guard counts only when all three hold:
 *   1. its CONDITION references the tainted expression that reaches the sink
 *      (the expression itself, a plain alias `const n = <expr>`, or a variable
 *      derived from it by resolve/normalize/join/realpath/basename),
 *   2. it performs a guard operation (the caller's `isGuardOp`, tested on the
 *      raw line because the operand is often a string: includes('..')),
 *   3. it DOMINATES the sink: it is an early-exit `if` whose enclosing block
 *      is still open at the sink, an `if` whose body contains the sink, an
 *      assert-style call, or sits on the sink's own line. A guard in a block
 *      that closed before the sink, or one that falls through, covers nothing.
 *
 * Inline wrapping (`basename(<expr>)` inside the sink) is `wrappedBy`.
 *
 * Pure functions over `lines` (raw) and `masked` (BaseModule._maskedLines:
 * strings blanked, comments removed, offsets preserved).
 */

const MAX_BACK = 40;
const MAX_SPAN = 12;
const EXIT_RE = /\b(?:return|throw|continue|break)\b|\bnext\s*\(|\bprocess\s*\.\s*exit|\.\s*(?:end|sendStatus)\s*\(|\bstatus\s*\(|\bres\s*\.\s*(?:send|json|redirect)\b/;
const ASSERT_RE = /\b(?:assert|invariant|expect|ensure|check)\w*\s*\(/;
const DERIVE_RE = /\b(?:resolve|normalize|join|realpath|realpathSync|basename)\s*\(/;

const norm = (s) => String(s || '').replace(/\s*\.\s*/g, '.').replace(/\s+/g, ' ');
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Normalised request-data expressions found on a masked line. */
function taintedExpressions(maskedLine, rootRe) {
  const out = new Set();
  const re = new RegExp(rootRe.source, 'g');
  let m;
  while ((m = re.exec(maskedLine || '')) !== null) out.add(norm(m[0]));
  return [...out];
}

/** Does normalised text reference `expr` as a whole token path? */
function references(text, expr) {
  return new RegExp(`(?<![\\w$.])${esc(expr)}(?![\\w$])`).test(norm(text));
}

/** Names that carry `exprs` to the sink: plain aliases and path derivations. */
function carriers(masked, sinkIdx, exprs) {
  const names = [];
  const from = Math.max(0, sinkIdx - MAX_BACK);
  for (let pass = 0; pass < 2; pass++) {
    for (let j = from; j < sinkIdx; j++) {
      const m = (masked[j] || '').match(/(?:\b(?:const|let|var)\s+)?([A-Za-z_$][\w$]*)\s*=(?![=>])\s*(.*)$/);
      if (!m || names.includes(m[1])) continue;
      const rhs = norm(m[2]).replace(/;\s*$/, '');
      const live = [...exprs, ...names];
      const plain = live.some((e) => rhs === e);
      const derived = DERIVE_RE.test(rhs) && live.some((e) => references(rhs, e));
      if (plain || derived) names.push(m[1]);
    }
  }
  return names;
}

/** Index of the `)` closing the `(` at `open` in `text`, or -1. */
function closeParen(text, open) {
  let depth = 0;
  for (let k = open; k < text.length; k++) {
    if (text[k] === '(') depth++;
    else if (text[k] === ')' && --depth === 0) return k;
  }
  return -1;
}

/** Is `expr` an argument inside a call to one of `fnRe`'s functions on this line? */
function wrappedBy(maskedLine, expr, fnRe) {
  const text = maskedLine || '';
  const re = new RegExp(`(?:${fnRe.source})\\s*\\(`, 'g');
  let m;
  while ((m = re.exec(text)) !== null) {
    const open = m.index + m[0].length - 1;
    const close = closeParen(text, open);
    if (references(text.slice(open, close === -1 ? text.length : close), expr)) return true;
  }
  return false;
}

function lineOf(text, pos) {
  let n = 0;
  for (let k = 0; k < pos && k < text.length; k++) if (text[k] === '\n') n++;
  return n;
}

/** The if-statement starting on line g: its body text and body line range. */
function ifStatement(masked, lines, g) {
  const text = masked.slice(g, g + MAX_SPAN).join('\n');
  const rawText = lines.slice(g, g + MAX_SPAN).join('\n');
  const m = text.match(/\bif\s*\(/);
  if (!m) return null;
  const open = m.index + m[0].length - 1;
  const close = closeParen(text, open);
  if (close === -1) return null;
  const cond = text.slice(open, close + 1);
  const condRaw = rawText.slice(open, close + 1);
  let bodyStart = close + 1;
  while (/\s/.test(text[bodyStart] || '')) bodyStart++;
  let bodyEnd = text.indexOf('\n', bodyStart);
  if (text[bodyStart] === '{') {
    let depth = 0;
    bodyEnd = text.length;
    for (let k = bodyStart; k < text.length; k++) {
      if (text[k] === '{') depth++;
      else if (text[k] === '}' && --depth === 0) { bodyEnd = k; break; }
    }
  }
  if (bodyEnd === -1) bodyEnd = text.length;
  return { cond, condRaw, body: text.slice(bodyStart, bodyEnd), first: g + lineOf(text, bodyStart), last: g + lineOf(text, bodyEnd) };
}

/** Lowest brace depth reached between the start of line g and the start of line s. */
function scopeStaysOpen(masked, g, s) {
  let depth = 0;
  for (let j = g; j < s; j++) {
    for (const ch of masked[j] || '') {
      if (ch === '{') depth++;
      else if (ch === '}' && --depth < 0) return false;
    }
  }
  return true;
}

function guardLineCovers(ctx, g) {
  const { lines, masked, sinkIdx, refs, isGuardOp } = ctx;
  if (!(masked[g] || '').trim()) return false;
  const stmt = ifStatement(masked, lines, g);
  if (stmt && isGuardOp(stmt.cond, stmt.condRaw) && refs.some((r) => references(stmt.cond, r))) {
    if (sinkIdx >= stmt.first && sinkIdx <= stmt.last) return true; // sink inside the guarded body
    return EXIT_RE.test(stmt.body) && stmt.last < sinkIdx && scopeStaysOpen(masked, g, sinkIdx);
  }
  const raw = lines[g] || '';
  return ASSERT_RE.test(masked[g]) && isGuardOp(raw, raw) && refs.some((r) => references(masked[g], r))
    && scopeStaysOpen(masked, g, sinkIdx);
}

/**
 * @param {object} a
 * @param {string[]} a.lines       raw lines
 * @param {string[]} a.masked      masked lines (same indexing)
 * @param {number}   a.sinkIdx     0-based sink line
 * @param {string[]} a.tainted     expressions reaching the sink (taintedExpressions)
 * @param {(condMasked: string, condRaw: string) => boolean} a.isGuardOp
 *        does this condition perform the guard operation? Tested on raw text
 *        too, because the operand may be a string (`includes('..')`).
 * @returns {boolean} true when a guard on the SAME value dominates the sink
 */
function guardCoversSink({ lines, masked, sinkIdx, tainted, isGuardOp }) {
  if (!tainted || tainted.length === 0) return false;
  const refs = [...tainted, ...carriers(masked, sinkIdx, tainted)];
  const ctx = { lines, masked, sinkIdx, refs, isGuardOp };
  const sameLine = (masked[sinkIdx] || '');
  if (isGuardOp(sameLine, lines[sinkIdx] || '') && /&&|\?|\|\|/.test(sameLine)
    && refs.some((r) => references(sameLine, r))) return true;
  for (let g = sinkIdx - 1; g >= Math.max(0, sinkIdx - MAX_BACK); g--) {
    if (guardLineCovers(ctx, g)) return true;
  }
  return false;
}

module.exports = { guardCoversSink, taintedExpressions, wrappedBy, references, carriers };
