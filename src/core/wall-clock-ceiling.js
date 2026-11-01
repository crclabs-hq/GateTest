'use strict';
/**
 * Evidence that a deleted assertion was a wall-clock ceiling (Doctrine 4: one
 * definition). test-integrity's `assertion-removed` reads it: deleting
 * `assert.ok(ms < 2000)` is the fix for a test that fails whenever the runner is
 * busy, not a test made to pass by asserting less. PR 7751's merge gate failed on
 * exactly that line ("took 6473 ms") in a test of an analysis that already bounds
 * its work in deterministic steps.
 *
 * The exemption rests on EVIDENCE, never on a name. The capped value must be
 *   - itself a clock difference on the line (`Date.now() - t < 5000`,
 *     `performance.now() - t`, `process.hrtime.bigint() - t`), or
 *   - a bare variable whose assignment from a clock difference is REMOVED in the
 *     SAME hunk (`const ms = Date.now() - t`, or a call to a timing helper the
 *     hunk removes too). A variable merely called `ms` or `elapsed` proves nothing
 *     (it may be a counter), and a member access (`result.ms`, `res.durationMs`)
 *     is somebody else's number: both stay removed assertions.
 * The ceiling is a literal or a bare CONSTANT (`BOUND_MS`); arithmetic on it is a
 * computed bound the text cannot judge.
 */

const CLOCK_READ_SOURCE = '(?:Date\\.now\\s*\\(\\s*\\)|performance\\.now\\s*\\(\\s*\\)|process\\.hrtime(?:\\.bigint)?\\s*\\([^)]*\\)|new\\s+Date\\s*\\(\\s*\\))';
const CLOCK_DIFF = `${CLOCK_READ_SOURCE}\\s*-\\s*[\\w$.]+`;
const LIMIT = '(?:\\d|[A-Z][A-Z0-9_]*(?![\\w$]|\\s*[-+*/]))';
const NAME = '[A-Za-z_$][\\w$]*';

const DIFF_CEILING_RE = new RegExp(`${CLOCK_DIFF}\\)?\\s*(?:<=?\\s*${LIMIT}|\\.\\s*toBeLessThan(?:OrEqual)?\\s*\\(\\s*${LIMIT})`);
// `ms < 2000` / `expect(ms).toBeLessThan(2000)`; the name is bare (not `x.ms`).
const NAME_CEILING_RE = new RegExp(`(?<![\\w$.])(${NAME})\\s*<=?\\s*${LIMIT}|expect\\s*\\(\\s*(${NAME})\\s*\\)\\s*\\.\\s*toBeLessThan(?:OrEqual)?\\s*\\(\\s*${LIMIT}`, 'g');

const hasClockDiff = (text) => new RegExp(CLOCK_DIFF).test(text);

/** The removed line that assigns `name` from a clock difference (directly, or through a timing helper removed too), or null. */
function clockAssignment(name, removedLines) {
  const assign = new RegExp(`(?:const|let|var)\\s+${name.replace(/\$/g, '\\$')}\\s*=\\s*([^;]+)`);
  for (const line of removedLines) {
    const m = assign.exec(line);
    if (!m) continue;
    if (hasClockDiff(m[1])) return line;
    for (const call of m[1].matchAll(new RegExp(`(?<![\\w$.])(${NAME})\\s*\\(`, 'g'))) {
      const decl = new RegExp(`(?:const|let|var|function)\\s+${call[1].replace(/\$/g, '\\$')}\\b`);
      if (removedLines.some((l) => decl.test(l) && hasClockDiff(l))) return line;
    }
  }
  return null;
}

/**
 * Is `line` (a removed assertion) a ceiling on elapsed wall-clock time? Returns the
 * evidence line, or null. `removedLines` are the lines the SAME hunk removes.
 */
function wallClockEvidence(line, removedLines) {
  const text = String(line || '');
  if (DIFF_CEILING_RE.test(text)) return text.trim();
  for (const m of text.matchAll(NAME_CEILING_RE)) {
    const found = clockAssignment(m[1] || m[2], removedLines || []);
    if (found) return found.trim();
  }
  return null;
}

module.exports = { CLOCK_READ_SOURCE, wallClockEvidence };
