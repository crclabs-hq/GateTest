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
 *   - `r.name` where the removed lines declare `const r = { name: <A - B> }` (the literal the whole
 *     initializer, `name` a unique top-level key, no spread, `r` never re-written, merged into or
 *     having `r.name` / `r[...]` written), under the same both-operands-are-time-points rule. A variable merely called `ms` or `elapsed` proves nothing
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

const OPENERS = '([{';
const CLOSERS = ')]}';

/** The text of the `{...}` literal opening at `from` and the index after it, or null when unbalanced. */
function balancedLiteral(text, from) {
  let depth = 0;
  for (let i = from; i < text.length; i += 1) {
    if (OPENERS.includes(text[i])) depth += 1;
    else if (CLOSERS.includes(text[i]) && (depth -= 1) === 0) return { body: text.slice(from + 1, i), end: i + 1 };
  }
  return null;
}

/** Top-level comma-separated parts of an object-literal body. */
function topLevelParts(body) {
  const parts = [];
  let depth = 0;
  let cur = '';
  for (const ch of body) {
    if (OPENERS.includes(ch)) depth += 1;
    else if (CLOSERS.includes(ch)) depth -= 1;
    if (ch === ',' && depth === 0) { parts.push(cur); cur = ''; } else cur += ch;
  }
  parts.push(cur);
  return parts.map((x) => x.trim()).filter(Boolean);
}

/** Does `r` itself (not a read of one of its properties) escape: a call argument, a method-call receiver, an alias or assignment source, an element or value? `r.ms`, `r[k]`, `{ ...r }` and the declaring write are reads. */
function objectEscapes(r, maskedText) {
  for (const m of maskedText.matchAll(new RegExp(`(?<![\\w$.])${esc(r)}(?![\\w$])`, 'g'))) {
    const before = maskedText.slice(0, m.index);
    const after = maskedText.slice(m.index + r.length);
    if (/\.\.\.\s*$/.test(before) || /\b(?:const|let|var)\s+$/.test(before)) continue;
    if (new RegExp(`^\\s*\\??\\.\\s*${NAME}\\s*\\(`).test(after)) return true;
    if (!/^\s*(?:\??\.|\[)/.test(after)) return true;
  }
  return false;
}

/** Is `r` (or `r.name` / `r[...]`) mutated, re-declared or merged into anywhere in the masked text, beyond its one declaring write? */
function objectMutated(r, name, maskedText) {
  const x = esc(r);
  if (writesTo(r, maskedText).length !== 1 || objectEscapes(r, maskedText)) return true;
  const member = `(?<![\\w$.])${x}\\s*(?:\\.\\s*${esc(name)}(?![\\w$])|\\[[^\\]]*\\])`;
  return [
    `${member}\\s*(?:=(?![=>])|\\+\\+|--|${COMPOUND})`,
    `(?:\\+\\+|--)\\s*${member}`,
    `\\bdelete\\s+${member}`,
    `\\bObject\\s*\\.\\s*assign\\s*\\(\\s*${x}(?![\\w$])`,
  ].some((src) => new RegExp(src).test(maskedText));
}

/** The removed line declaring `const|let|var r = { ..., name: A - B, ... }` (the literal is the whole initializer, `name` a top-level non-duplicated key, no spread, `r` never mutated), or null. */
function propertyClockDiff(r, name, masked, maskedText, removedLines) {
  const decl = new RegExp(`(?:const|let|var)\\s+${esc(r)}\\s*=\\s*\\{`, 'g');
  for (const m of maskedText.matchAll(decl)) {
    const lit = balancedLiteral(maskedText, m.index + m[0].length - 1);
    if (!lit || !/^[ \t]*(?:;|\r?\n|$)/.test(maskedText.slice(lit.end))) continue;
    const parts = topLevelParts(lit.body);
    const keyed = parts.map((x) => new RegExp(`^(${NAME})\\s*:([^]*)$`).exec(x));
    if (keyed.some((k, i) => !k && !new RegExp(`^${NAME}$`).test(parts[i]))) continue;
    const own = keyed.filter((k) => k && k[1] === name);
    if (own.length !== 1 || !hasTimePointDiff(own[0][2].trim(), maskedText) || objectMutated(r, name, maskedText)) continue;
    return removedLines[Math.max(0, masked.findIndex((l) => new RegExp(decl.source).test(l)))];
  }
  return null;
}

/** The removed line that assigns `name` from a clock difference (directly, or through a timing helper removed too), or null. */
function clockAssignment(name, removedLines) {
  const masked = removedLines.map((l) => stripStringsAndComments(l));
  const maskedText = masked.join('\n');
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
// `r.elapsedMs < 1000` / `expect(r.elapsedMs).toBeLessThan(1000)`: exactly one identifier, one property; `this.x` is never evidence.
const MEMBER_CEILING_RE = new RegExp(`(?<![\\w$.])(${NAME})\\s*\\.\\s*(${NAME})\\s*<=?\\s*${LIMIT}|expect\\s*\\(\\s*(${NAME})\\s*\\.\\s*(${NAME})\\s*\\)\\s*\\.\\s*toBeLessThan(?:OrEqual)?\\s*\\(\\s*${LIMIT}`, 'g');

/** Evidence for a ceiling on `r.name`: the removed lines declare `r = { name: <clock difference> }` and never mutate it. */
function memberEvidence(text, removedLines) {
  const lines = removedLines || [];
  const masked = lines.map((l) => stripStringsAndComments(l));
  const maskedText = masked.join('\n');
  for (const m of text.matchAll(MEMBER_CEILING_RE)) {
    const r = m[1] || m[3];
    if (r === 'this') continue;
    const found = propertyClockDiff(r, m[2] || m[4], masked, maskedText, lines);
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

/** Node's `process.hrtime(t0)` with a non-empty argument returns an elapsed `[seconds, nanoseconds]` tuple. */
const HRTIME_DIFF_RE = /\bprocess\.hrtime\s*\(\s*[^)\s][^)]*\)/;
const WALL_DATE_RE = /\bDate\.now\s*\(|\bnew\s+Date\s*\(\s*\)/;
const ASSERT_LINE_RE = /\b(?:expect|assert(?:\.\w+)*|should)\s*\(/;
const BOUND_LINE_RE = /(?<![=<>!])[<>]=?(?![=>])|\bto(?:Be)?(?:Less|Greater)Than(?:OrEqual)?\b|\bis(?:Below|Above|AtLeast|AtMost)\b|\b(?:lessThan|greaterThan|below|above|within)\b/;
const SIMPLE_ASSIGN_RE = /(?:^|[;{}])\s*(?:(?:const|let|var)\s+)?([A-Za-z_$][\w$]*)\s*=(?![=>])\s*([^;\n}]+)/;
const ARRAY_ASSIGN_RE = /(?:^|[;{}])\s*(?:(?:const|let|var)\s+)?\[([^\]]+)\]\s*=(?![=>])\s*([^;\n}]+)/;
const PARAM_LIST_RE = /(?:function[^(]*|\b(?:async\s+)?)\(([^)]*)\)\s*(?:=>|\{)/g;
const IDENT_ONLY_RE = /^[A-Za-z_$][\w$]*$/;

const stripTemplates = (s) => String(s || '').replace(/`[^`]*`/g, ' ');

function refsAny(expr, names) {
  for (const name of names) {
    if (new RegExp(`(?<![\\w$.])${esc(name)}(?![\\w$])(?!\\s*\\.\\s*(?!valueOf|toFixed)[A-Za-z_$])`).test(expr)) return true;
  }
  return false;
}

function isTimePointRhs(rhsNoTpl) {
  const s = rhsNoTpl.trim();
  if (!s || /^[{[]/.test(s) || /=>/.test(s) || /\bnew\s+Date\s*\(\s*[^)\s]/.test(s)) return false;
  return CLOCK_READ_RE.test(s) && !HRTIME_DIFF_RE.test(s);
}

function hasInlineElapsed(expr, timePoints) {
  if (HRTIME_DIFF_RE.test(expr)) return true;
  const re = new RegExp(`(?:^|[^\\w$.])(${OPERAND})\\s*-\\s*(${OPERAND})(?![\\w$.(])`, 'g');
  const isPt = (t) => {
    const s = t.trim();
    return (CLOCK_READ_RE.test(s) && !HRTIME_DIFF_RE.test(s)) || timePoints.has(s);
  };
  for (const m of expr.matchAll(re)) {
    if (isPt(m[1]) && isPt(m[2])) return true;
  }
  return false;
}

function isDerivedElapsedRhs(rhs, rhsNoTpl, elapsedVars) {
  if (elapsedVars.size === 0 || /`/.test(rhs) || /=>/.test(rhsNoTpl)) return false;
  const s = rhsNoTpl.trim();
  if (!s || /^[{[]/.test(s) || /[=!<>]=?|&&|\|\|/.test(s)) return false;
  return refsAny(s, elapsedVars);
}

/**
 * Scan masked lines of a test file (with no fake timers) for `flaky-tests:real-clock` findings.
 * Tight elapsed-budget ceilings (`< TIGHT_CEILING_MS`) are reported at the assertion line itself
 * (covering `Date.now()`, `performance.now()`, `process.hrtime.bigint()`, and `process.hrtime(t0)`
 * tuple/destructured/derived forms) without flagging start-timestamp declarations; wall-date value
 * assertions (non-budget) keep firing on their clock-read line.
 */
function analyzeRealClock(masked) {
  const timePoints = new Set();
  const elapsedVars = new Set();
  const elapsedAssignLines = new Set();
  const budgetAssertionLines = new Set();
  const findings = [];

  for (let i = 0; i < masked.length; i += 1) {
    const code = masked[i] || '';
    if (!code.trim()) continue;
    const noTpl = stripTemplates(code);

    for (const pm of noTpl.matchAll(PARAM_LIST_RE)) {
      for (const raw of pm[1].split(',')) {
        const id = raw.replace(/=.*$/, '').replace(/^\.\.\./, '').trim();
        if (IDENT_ONLY_RE.test(id)) { timePoints.delete(id); elapsedVars.delete(id); }
      }
    }

    const rawStmts = code.split(';');
    const cleanStmts = noTpl.split(';');
    for (let s = 0; s < cleanStmts.length; s += 1) {
      const stmt = cleanStmts[s];
      const rawStmt = rawStmts[s] || stmt;
      const arr = ARRAY_ASSIGN_RE.exec(stmt);
      if (arr) {
        const isHr = HRTIME_DIFF_RE.test(arr[2]);
        for (const part of arr[1].split(',')) {
          const id = part.trim();
          if (!IDENT_ONLY_RE.test(id)) continue;
          timePoints.delete(id);
          if (isHr) elapsedVars.add(id); else elapsedVars.delete(id);
        }
        continue;
      }
      const asg = SIMPLE_ASSIGN_RE.exec(stmt);
      if (!asg) continue;
      const id = asg[1];
      const rhsNoTpl = asg[2];
      const rawAsg = SIMPLE_ASSIGN_RE.exec(rawStmt);
      const rhsRaw = rawAsg ? rawAsg[2] : rhsNoTpl;
      if (hasInlineElapsed(rhsNoTpl, timePoints) || isDerivedElapsedRhs(rhsRaw, rhsNoTpl, elapsedVars)) {
        elapsedVars.add(id);
        elapsedAssignLines.add(i);
        timePoints.delete(id);
      } else if (isTimePointRhs(rhsNoTpl)) {
        timePoints.add(id);
        elapsedVars.delete(id);
      } else {
        timePoints.delete(id);
        elapsedVars.delete(id);
      }
    }

    if (ASSERT_LINE_RE.test(code)) {
      const isBudget = BOUND_LINE_RE.test(noTpl)
        && (hasInlineElapsed(noTpl, timePoints) || (elapsedVars.size > 0 && refsAny(noTpl, elapsedVars)));
      if (isBudget) {
        budgetAssertionLines.add(i);
        if (hasTightCeiling(noTpl)) findings.push({ line: i + 1, tight: true });
      } else if (WALL_DATE_RE.test(code)) {
        findings.push({ line: i + 1, tight: false });
      }
    }
  }

  // Pass 2: wall-date variables asserted by value (never as an elapsed budget).
  for (let i = 0; i < masked.length; i += 1) {
    const code = masked[i] || '';
    if (!WALL_DATE_RE.test(code) || ASSERT_LINE_RE.test(code)) continue;
    const assign = code.match(new RegExp(`(?:const|let|var)\\s+(${NAME})\\s*=[^;]*${CLOCK_READ_SOURCE}`));
    if (!assign) continue;
    const v = esc(assign[1]);
    const useRe = new RegExp(`\\b(?:expect|assert(?:\\.\\w+)*|should)\\s*\\(?[^;\\n]*\\b${v}\\b`);
    const rebindRe = new RegExp(`(?:\\b(?:const|let|var)\\s+${v}\\b|(?<![\\w$.])${v}\\s*=(?![=>]))`);
    const isElapsedAssign = elapsedAssignLines.has(i);
    for (let k = i + 1; k < masked.length; k += 1) {
      const lk = masked[k] || '';
      if (rebindRe.test(lk)) break;
      if (!useRe.test(isElapsedAssign ? stripTemplates(lk) : lk)) continue;
      if (budgetAssertionLines.has(k)) continue;
      findings.push({ line: i + 1, tight: false });
      break;
    }
  }

  findings.sort((a, b) => a.line - b.line);
  return findings;
}

module.exports = { TIGHT_CEILING_MS, CLOCK_READ_SOURCE, CLOCK_READ_RE, HRTIME_DIFF_RE, hasTightCeiling, wallClockEvidence, analyzeRealClock };
