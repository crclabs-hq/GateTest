'use strict';
/**
 * The one definition of "an assertion that puts a ceiling on elapsed wall-clock
 * time" (Doctrine 4). Two rules read it:
 *
 *   - flaky-tests: a TIGHT ceiling (under TIGHT_CEILING_MS) measures how busy the
 *     runner is, not what the code does, so it is a flake in waiting;
 *   - test-integrity (assertion-removed): deleting such an assertion is the fix
 *     for that flake, not a test made to pass by asserting less. The evidence is
 *     the removed line itself, which names a clock difference or an elapsed-time
 *     variable and compares it to a literal.
 *
 * Only a LITERAL ceiling counts: `elapsed < BUDGET + 1000` is a computed bound the
 * text cannot judge, and a lower bound (`elapsed >= 40`, a timer never fires early)
 * is not a ceiling. PR 7751's merge gate failed on `assert.ok(ms < 2000)` ("took
 * 6473 ms") on a runner at load 19, in a test of an analysis that already bounds
 * its own work in deterministic steps.
 */

/** A ceiling under this many milliseconds is a load measurement; at or over it a bound only separates "gave up" from "waited on a hang". */
const TIGHT_CEILING_MS = 10000;

const NUM = '(\\d[\\d_]*)(?![\\d_.]|\\s*[*/+-])';
// `x < 2000`, `x <= 5_000` (not `=>`, `<<`, `>=`), `.toBeLessThan(2000)`, `.lessThan(2000)`.
const CEILING_RE = new RegExp(`(?<![=<>!])<=?\\s*${NUM}|\\bto(?:Be)?LessThan(?:OrEqual)?\\s*\\(\\s*${NUM}|\\blessThan\\s*\\(\\s*${NUM}`, 'g');
// What is being capped: a clock difference, or a variable that names an elapsed time.
const CLOCK_DIFF = '(?:Date|performance)\\.now\\s*\\(\\s*\\)\\s*-\\s*[\\w$.]+';
const ELAPSED_NAME = '(?:\\w*[eE]lapsed\\w*|\\w*[tT]ook\\w*|\\w*[dD]uration\\w*|\\w*Ms|ms|wallMs|latencyMs)';
// The ceiling is a literal, or a bare CONSTANT (`ms < BOUND_MS`): a bound the author named. Arithmetic
// on it (`BUDGET_MS + 1000`) is a computed ceiling and is left alone.
const LIMIT = '(?:\\d|[A-Z][A-Z0-9_]*(?![\\w$]|\\s*[-+*/]))';
const CAPPED_RE = new RegExp(`(?:${CLOCK_DIFF}|(?<![\\w$])${ELAPSED_NAME})\\)?\\s*(?:<=?\\s*${LIMIT}|\\.?\\s*toBe(?:LessThan)(?:OrEqual)?\\s*\\(\\s*${LIMIT})`);
const CLOCK_DIFF_TO_CEILING_RE = new RegExp(`${CLOCK_DIFF}\\)\\s*\\.\\s*toBeLessThan`);

/** Every literal millisecond ceiling in `text`. */
function ceilingsMs(text) {
  const out = [];
  const re = new RegExp(CEILING_RE.source, 'g');
  let m;
  while ((m = re.exec(String(text || '')))) {
    const n = Number(String(m[1] || m[2] || m[3]).replace(/_/g, ''));
    if (n > 0) out.push(n);
  }
  return out;
}

/** Does the assertion text cap a measured duration at a literal under TIGHT_CEILING_MS? */
function hasTightCeiling(text) {
  return ceilingsMs(text).some((ms) => ms < TIGHT_CEILING_MS);
}

/**
 * Is this one source line an assertion that caps elapsed wall-clock time at a
 * literal or named-constant ceiling of any size? Judged from the line alone, so it is usable on a
 * removed diff line.
 */
function isWallClockCeilingAssertion(line) {
  const text = String(line || '');
  return CAPPED_RE.test(text) || CLOCK_DIFF_TO_CEILING_RE.test(text);
}

module.exports = { TIGHT_CEILING_MS, ceilingsMs, hasTightCeiling, isWallClockCeilingAssertion };
