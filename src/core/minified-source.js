'use strict';
/**
 * Is this source a minified or generated bundle, judged by its CONTENT (never
 * its name: `index.js` is minified in one plugin and hand-written in the
 * next)? A taint engine's line numbers on such a file all read "line 1" and
 * its flows run through renamed one-letter bindings no reviewer can follow,
 * so the answer for it is NOT CHECKED (minified), never a finding
 * (contact-form-7 includes/js/index.js, 2026-11-29 per-pack measurement).
 *
 * The decision is per LINE, never a whole-file kill switch, and a long line
 * is never a silent pass: a data or base64 literal must not silence the code
 * beside it, on its own line or the next.
 *   - on a line over LONG_LINE characters the LITERAL runs (strings/template
 *     quasis of 80+ chars via lexed mask, arrays of 40+ numbers) are shrunk to
 *     escape-safe bounded edges / `[]`, keeping every code token, so
 *     dynamic-execution sinks followed by a 1200-char string literal still fire;
 *   - a line still over LONG_LINE after that is code (a bundle): it is
 *     blanked (every other line keeps its number) and named in
 *     `skippedLines`, which the caller reports as NOT CHECKED, file:line;
 *   - the file is NOT CHECKED (minified) only when skipping leaves no code at
 *     all: the bundle is its long lines, or it is one dense line of 500+
 *     characters with under 8% whitespace.
 * One definition (Doctrine #4): import this, do not re-derive it.
 */

const { markJsStringLiteralOffsets } = require('./string-literal-lexer');

const LONG_LINE = 1000;
const SINGLE_LINE_MIN = 500;
const SINGLE_LINE_WHITESPACE = 0.08;
const MIN_LITERAL_SHRINK = 80;
const KEEP_EDGE = 24;
const NUMBER_RUN = /\[\s*(?:-?\d+(?:\.\d+)?\s*,\s*){40,}-?\d+(?:\.\d+)?\s*\]/g;
const HTML_TAG_PRESERVE_RE = /<[a-z][a-z0-9]{0,15}[ \t/>]/i;
const ESC_UNIT_RE = /\\(?:x[0-9a-fA-F]{2}|u(?:\{[0-9a-fA-F]+\}|[0-9a-fA-F]{4})|[0-7]{1,3}|[\s\S]?)/y;
const oddBs = (s) => { let k = s.length; while (k > 0 && s.charCodeAt(k - 1) === 92) k -= 1; return ((s.length - k) & 1) === 1; };

function shrinkRun(run, atLineEnd) {
  const n = run.length; const suffixFloor = n - KEEP_EDGE;
  let prefixEnd = 0; let lastStart = 0; let suffixStart = n;
  for (let p = 0; p < n;) {
    let end = p + 1;
    if (run.charCodeAt(p) === 92) { ESC_UNIT_RE.lastIndex = p; ESC_UNIT_RE.exec(run); end = ESC_UNIT_RE.lastIndex; }
    if (end <= KEEP_EDGE) { lastStart = p; prefixEnd = end; }
    if (suffixStart === n && p >= suffixFloor) suffixStart = p;
    p = end;
  }
  let prefix = run.slice(0, prefixEnd);
  let suffix = run.slice(suffixStart);
  if (!atLineEnd && oddBs(suffix)) suffix = suffix.slice(0, -1);
  const mid = !HTML_TAG_PRESERVE_RE.test(prefix) && !HTML_TAG_PRESERVE_RE.test(suffix)
    ? (HTML_TAG_PRESERVE_RE.exec(run)?.[0] || '') : '';
  const tail = mid + suffix;
  if (tail.startsWith('{')) while (prefix.endsWith('$') && !oddBs(prefix.slice(0, -1))) prefix = prefix.slice(0, -1);
  if (prefixEnd > 0 && run.slice(lastStart, prefixEnd) === '\\0' && /^[0-9]/.test(tail)) prefix = run.slice(0, lastStart);
  return prefix + tail;
}

function shrinkMaskedLine(line, lineStart, mask) {
  const cr = line.endsWith('\r') ? '\r' : '';
  const len = cr ? line.length - 1 : line.length;
  let out = '';
  for (let i = 0; i < len;) {
    const inside = mask[lineStart + i] === 1;
    let j = i + 1;
    while (j < len && (mask[lineStart + j] === 1) === inside) j += 1;
    out += (!inside || j - i < MIN_LITERAL_SHRINK) ? line.slice(i, j) : shrinkRun(line.slice(i, j), j === len);
    i = j;
  }
  return out + cr;
}

function whitespaceRatio(text) {
  let ws = 0;
  for (let i = 0; i < text.length; i += 1) {
    const c = text.charCodeAt(i);
    if (c === 32 || c === 9 || c === 10 || c === 13) ws += 1;
  }
  return ws / text.length;
}

const isCommentOnly = (line) => {
  const t = line.trim();
  return t === '' || t.startsWith('//') || t.startsWith('/*') || t.startsWith('*') || t.startsWith('*/');
};

/**
 * { reason, code, skippedLines }: `reason` is a string when the whole file is
 * NOT CHECKED (minified); otherwise `code` is the source to analyse (long
 * lines blanked) and `skippedLines` the 1-based numbers of those lines.
 */
function splitMinified(code) {
  const none = { reason: null, code, skippedLines: [] };
  if (typeof code !== 'string' || code.length < SINGLE_LINE_MIN) return none;
  const skippedLines = [];
  let offset = 0;
  let mask = null;
  const kept = code.split('\n').map((l, i) => {
    const lineStart = offset;
    offset += l.length + 1;
    if (l.length <= LONG_LINE) return l;
    if (!mask) mask = markJsStringLiteralOffsets(code);
    let shrunk = shrinkMaskedLine(l, lineStart, mask);
    if (shrunk.length > LONG_LINE) shrunk = shrunk.replace(NUMBER_RUN, '[]');
    if (shrunk.length <= LONG_LINE) return shrunk;
    skippedLines.push(i + 1);
    return l.endsWith('\r') ? '\r' : '';
  });
  const out = kept.join('\n');
  const oneDense = !skippedLines.length && out.length >= SINGLE_LINE_MIN
    && kept.filter((l) => l.trim() !== '').length <= 1 && whitespaceRatio(out) < SINGLE_LINE_WHITESPACE;
  if (oneDense) return { reason: 'minified: one dense line with almost no whitespace', code, skippedLines };
  if (out === code) return none;
  if (kept.every(isCommentOnly)) {
    return { reason: `minified: the code is on ${skippedLines.length} line(s) over ${LONG_LINE} characters`, code, skippedLines };
  }
  return { reason: null, code: out, skippedLines };
}

module.exports = { splitMinified };
