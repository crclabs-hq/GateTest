'use strict';
/**
 * Is this source a minified or generated bundle, judged by its CONTENT (never
 * its name: `index.js` is minified in one plugin and hand-written in the
 * next)? A taint engine's line numbers on such a file all read "line 1" and
 * its flows run through renamed one-letter bindings no reviewer can follow,
 * so the answer for it is NOT CHECKED (minified), never a finding
 * (contact-form-7 includes/js/index.js, 2026-11-29 per-pack measurement).
 *
 * The decision is per LINE, never a whole-file kill switch: a data or
 * base64 literal on one long line must not silence the real routes beside it.
 *   - a line over LONG_LINE characters is skipped (blanked, so every other
 *     line keeps its number) and named in `skippedLines`;
 *   - the file is NOT CHECKED (minified) only when skipping leaves no code at
 *     all: the bundle is its long lines, or it is one dense line of 500+
 *     characters with under 8% whitespace.
 * One definition (Doctrine #4): import this, do not re-derive it.
 */

const LONG_LINE = 1000;
const SINGLE_LINE_MIN = 500;
const SINGLE_LINE_WHITESPACE = 0.08;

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
  const lines = code.split('\n');
  const nonEmpty = lines.filter((l) => l.trim() !== '').length;
  if (nonEmpty <= 1 && whitespaceRatio(code) < SINGLE_LINE_WHITESPACE) {
    return { reason: 'minified: one dense line with almost no whitespace', code, skippedLines: [] };
  }
  const skippedLines = [];
  const kept = lines.map((l, i) => {
    if (l.length <= LONG_LINE) return l;
    skippedLines.push(i + 1);
    return l.endsWith('\r') ? '\r' : '';
  });
  if (!skippedLines.length) return none;
  if (kept.every(isCommentOnly)) {
    return { reason: `minified: the code is on ${skippedLines.length} line(s) over ${LONG_LINE} characters`, code, skippedLines };
  }
  return { reason: null, code: kept.join('\n'), skippedLines };
}

module.exports = { splitMinified };
