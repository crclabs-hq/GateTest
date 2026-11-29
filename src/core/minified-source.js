'use strict';
/**
 * Is this source a minified or generated bundle, judged by its CONTENT (never
 * its name: `index.js` is minified in one plugin and hand-written in the
 * next)? A taint engine's line numbers on such a file all read "line 1" and
 * its flows run through renamed one-letter bindings no reviewer can follow,
 * so the answer for it is NOT CHECKED (minified), never a finding
 * (contact-form-7 includes/js/index.js, 2026-11-29 per-pack measurement).
 *
 * Returns the reason as a string, or null for source a person wrote:
 *   - the first line is longer than 1000 characters, or any line is longer
 *     than 5000 (hand-written code wraps; bundlers do not);
 *   - a file of one line, over 500 characters, with under 8% whitespace;
 *   - an average line over 300 characters in a file over 4000 characters.
 * One definition (Doctrine #4): import this, do not re-derive it.
 */

const FIRST_LINE_MAX = 1000;
const ANY_LINE_MAX = 5000;
const SINGLE_LINE_MIN = 500;
const SINGLE_LINE_WHITESPACE = 0.08;
const MEAN_LINE_MAX = 300;
const MEAN_LINE_MIN_BYTES = 4000;

function whitespaceRatio(text) {
  let ws = 0;
  for (let i = 0; i < text.length; i += 1) {
    const c = text.charCodeAt(i);
    if (c === 32 || c === 9 || c === 10 || c === 13) ws += 1;
  }
  return ws / text.length;
}

function minifiedReason(code) {
  if (typeof code !== 'string' || code.length < SINGLE_LINE_MIN) return null;
  const lines = code.split('\n');
  const longest = lines.reduce((m, l) => Math.max(m, l.length), 0);
  if (lines[0].length > FIRST_LINE_MAX) return `minified: the first line is ${lines[0].length} characters`;
  if (longest > ANY_LINE_MAX) return `minified: a line is ${longest} characters`;
  const nonEmpty = lines.filter((l) => l.trim() !== '').length;
  if (nonEmpty <= 1 && whitespaceRatio(code) < SINGLE_LINE_WHITESPACE) return 'minified: one dense line with almost no whitespace';
  if (code.length > MEAN_LINE_MIN_BYTES && code.length / nonEmpty > MEAN_LINE_MAX) return `minified: ${Math.round(code.length / nonEmpty)} characters per line on average`;
  return null;
}

module.exports = { minifiedReason };
