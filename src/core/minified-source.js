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
 *   - on a line over LONG_LINE characters the LITERAL runs (strings of 80+
 *     characters, arrays of 40+ numbers) are shrunk to `""` / `[]`, keeping
 *     every code token, so `eval(req.query.x + "<1200 chars>")` still fires;
 *   - a line still over LONG_LINE after that is code (a bundle): it is
 *     blanked (every other line keeps its number) and named in
 *     `skippedLines`, which the caller reports as NOT CHECKED, file:line;
 *   - the file is NOT CHECKED (minified) only when skipping leaves no code at
 *     all: the bundle is its long lines, or it is one dense line of 500+
 *     characters with under 8% whitespace.
 * One definition (Doctrine #4): import this, do not re-derive it.
 */

const LONG_LINE = 1000;
const SINGLE_LINE_MIN = 500;
const SINGLE_LINE_WHITESPACE = 0.08;
// Quoted string of 80+ characters, escapes honoured; an array of 40+ numbers. Each match ends at the next quote / bracket, so a scan is linear.
const LONG_STRING = /(["'])(?:(?!\1)[^\\\n]|\\.){80,}\1/g;
const NUMBER_RUN = /\[\s*(?:-?\d+(?:\.\d+)?\s*,\s*){40,}-?\d+(?:\.\d+)?\s*\]/g;
const shrinkLiterals = (line) => line.replace(LONG_STRING, (m, q) => q + q).replace(NUMBER_RUN, '[]');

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
  const kept = code.split('\n').map((l, i) => {
    if (l.length <= LONG_LINE) return l;
    const shrunk = shrinkLiterals(l);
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
