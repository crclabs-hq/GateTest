'use strict';
/**
 * Evidence that a deleted assertion was a wall-clock ceiling (Doctrine 4: one
 * definition). test-integrity's `assertion-removed` reads it: deleting
 * `assert.ok(ms < 2000)` is the fix for a test that fails whenever the runner is
 * busy, not a test made to pass by asserting less. PR 7751's merge gate failed on
 * exactly that line ("took 6473 ms") in a test of an analysis that already bounds
 * its work in deterministic steps.
 *
 * Also read by flaky-tests: a TIGHT ceiling (under TIGHT_CEILING_MS) on elapsed time is a flake
 * in waiting, and its notion of "a clock read" is the one defined here.
 *
 * The exemption rests on EVIDENCE, never on a name. The capped value must be
 *   - itself a clock difference on the line (`Date.now() - t < 5000`,
 *     `performance.now() - t`, `process.hrtime.bigint() - t`), or
 *   - a bare variable whose assignment from a clock difference is REMOVED in the
 *     SAME hunk (`const ms = Date.now() - t`, or `end - start` where an operand is a time point
 *     assigned from a clock read in that hunk; `end = items.length` is not one, or a call to a timing helper the
 *     hunk removes too), or
 *   - a property `name: <A - B>` of an object literal in the removed lines (`{ elapsedMs: Date.now() - t }`)
 *     under the same both-operands-are-time-points rule, capped as `name` or `obj.name`. A variable merely called `ms` or `elapsed` proves nothing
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

/** A ceiling under this many milliseconds is a load measurement; at or over it a bound only separates "gave up" from "waited on a hang". */
const TIGHT_CEILING_MS = 10000;
const CLOCK_READ_RE = new RegExp(`\\b${CLOCK_READ_SOURCE}`);
const NUM = '(\\d[\\d_]*)(?![\\d_.]|\\s*[-+*/])';
// `x < 2000`, `x <= 5_000` (not `=>`, `<<`, `>=`), `.toBeLessThan(2000)`, `.lessThan(2000)`.
const LITERAL_CEILING_RE = new RegExp(`(?<![=<>!])<=?\\s*${NUM}|\\bto(?:Be)?LessThan(?:OrEqual)?\\s*\\(\\s*${NUM}|\\blessThan\\s*\\(\\s*${NUM}`, 'g');

/** Does the assertion text cap something at a LITERAL under TIGHT_CEILING_MS? A computed ceiling is unknown and stays quiet. */
function hasTightCeiling(text) {
  for (const m of String(text || '').matchAll(LITERAL_CEILING_RE)) {
    const ms = Number(String(m[1] || m[2] || m[3]).replace(/_/g, ''));
    if (ms > 0 && ms < TIGHT_CEILING_MS) return true;
  }
  return false;
}

const hasClockDiff = (text) => new RegExp(CLOCK_DIFF).test(text);

const { stripStringsAndComments } = require('./source-strip');

const CLOCK_WRAP = '(?:\\.\\s*(?:getTime|valueOf)\\s*\\(\\s*\\))?';
const CLOCK_ONLY_RE = new RegExp(`^(?:Number\\s*\\(\\s*)?${CLOCK_READ_SOURCE}${CLOCK_WRAP}\\s*\\)?$`);
const OPERAND = `(?:${CLOCK_READ_SOURCE}${CLOCK_WRAP}|[A-Za-z_$][\\w$]*)`;
const DIFF_RE = new RegExp(`(?:^|[^\\w$.])(${OPERAND})\\s*-\\s*(${OPERAND})(?![\\w$.(])`);
const ASSIGN_RE = /^\s*(?:(?:const|let|var)\s+)?([A-Za-z_$][\w$]*)\s*=(?![=>])\s*(.+)$/;

const esc = (id) => id.replace(/\$/g, '\\$');
const COMPOUND = '(?:\\*\\*|<<|>>>?|&&|\\|\\||\\?\\?|[-+*/%&|^])=';

/** Every write to `id` in the masked text: `{ clock: true|false }` per write; any write we cannot classify is non-clock. */
function writesTo(id, maskedText) {
  const x = esc(id);
  const writes = [];
  for (const m of maskedText.matchAll(new RegExp(`(?<![\\w$.])${x}(?![\\w$])\\s*=(?![=>])\\s*([^;}\\n]*)`, 'g'))) writes.push(CLOCK_ONLY_RE.test(m[1].trim()));
  const nonClock = [
    `(?<![\\w$.])${x}(?![\\w$])\\s*(?:\\+\\+|--|${COMPOUND})`,
    `(?:\\+\\+|--)\\s*${x}(?![\\w$])`,
    `[\\[{][^\\]}]*(?<![\\w$.])${x}(?![\\w$])[^\\]}]*[\\]}]\\s*=(?![=>])`,
    `\\(\\s*(?:const|let|var)?\\s*${x}\\s+(?:of|in)\\b`,
  ];
  for (const src of nonClock) if (new RegExp(src).test(maskedText)) writes.push(false);
  return writes;
}

/** A time point: a direct clock read, or an identifier EVERY write to which (anywhere, any nesting) is exactly a clock read. */
function isTimePoint(operand, maskedText) {
  if (CLOCK_ONLY_RE.test(operand)) return true;
  const writes = writesTo(operand, maskedText);
  return writes.length > 0 && writes.every(Boolean);
}

/** `end - start` with BOTH operands time points; anything unresolvable (a member, a count, a string) is not evidence. */
function hasTimePointDiff(expr, maskedText) {
  const m = DIFF_RE.exec(expr);
  return !!m && isTimePoint(m[1], maskedText) && isTimePoint(m[2], maskedText);
}

/** `const name = helper(...)` where the hunk removes the helper's clock-difference body too. */
function timingHelperCall(name, maskedLine, removedLines) {
  const m = new RegExp(`(?:const|let|var)\\s+${name.replace(/\$/g, '\\$')}\\s*=\\s*([^;]+)`).exec(maskedLine);
  if (!m) return false;
  for (const call of m[1].matchAll(new RegExp(`(?<![\\w$.])(${NAME})\\s*\\(`, 'g'))) {
    const decl = new RegExp(`(?:const|let|var|function)\\s+${call[1].replace(/\$/g, '\\$')}\\b`);
    if (removedLines.some((l) => decl.test(l) && hasClockDiff(l))) return true;
  }
  return false;
}

/** The removed line whose object literal carries `name: <A - B>` with both operands time points (a plain key: shorthand and computed keys are not read), or null. */
function propertyClockDiff(name, masked, maskedText, removedLines) {
  const re = new RegExp(`[{,]\\s*${name.replace(/\$/g, '\\$')}\\s*:\\s*([^,;}\\n]*)`, 'g');
  for (let i = 0; i < masked.length; i += 1) {
    for (const m of masked[i].matchAll(re)) if (hasTimePointDiff(m[1], maskedText)) return removedLines[i];
  }
  return null;
}

/** The removed line that assigns `name` from a clock difference (directly, or through a timing helper removed too), or null. */
function clockAssignment(name, removedLines) {
  const masked = removedLines.map((l) => stripStringsAndComments(l));
  const maskedText = masked.join('\n');
  const carried = propertyClockDiff(name, masked, maskedText, removedLines);
  if (carried) return carried;
  for (let i = 0; i < removedLines.length; i += 1) {
    for (const stmt of masked[i].split(';')) {
      const m = ASSIGN_RE.exec(stmt);
      if (!m) continue;
      if (m[1] === name && hasTimePointDiff(m[2], maskedText)) return removedLines[i];
    }
    const helper = timingHelperCall(name, masked[i], removedLines);
    if (helper) return removedLines[i];
  }
  return null;
}
// `r.elapsedMs < 1000` / `expect(r.elapsedMs).toBeLessThan(1000)`: the property name, read only against an object-literal property in the removed lines.
const MEMBER_CEILING_RE = new RegExp(`(?<![\\w$.])${NAME}(?:\\s*\\.\\s*${NAME})*\\s*\\.\\s*(${NAME})\\s*<=?\\s*${LIMIT}|expect\\s*\\(\\s*${NAME}(?:\\s*\\.\\s*${NAME})*\\s*\\.\\s*(${NAME})\\s*\\)\\s*\\.\\s*toBeLessThan(?:OrEqual)?\\s*\\(\\s*${LIMIT}`, 'g');

/** Evidence for a ceiling on `obj.name`: only an object-literal property `name: <clock difference>` in the removed lines. */
function memberEvidence(text, removedLines) {
  const lines = removedLines || [];
  const masked = lines.map((l) => stripStringsAndComments(l));
  const maskedText = masked.join('\n');
  for (const m of text.matchAll(MEMBER_CEILING_RE)) {
    const found = propertyClockDiff(m[1] || m[2], masked, maskedText, lines);
    if (found) return found.trim();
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
  return memberEvidence(text, removedLines);
}

module.exports = { TIGHT_CEILING_MS, CLOCK_READ_SOURCE, CLOCK_READ_RE, hasTightCeiling, wallClockEvidence };
