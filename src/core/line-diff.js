'use strict';

/**
 * Line diff — the one answer to "what did this fix change?".
 *
 * Three callers needed it and each was about to grow its own: the CLI
 * dry-run plan (`formatDryRunPlan`, which carried a private LCS), the
 * fake-fix detector (it reads a unified diff, and a fix PR has only the
 * before/after file contents), and the lines-changed cap (THE MOVE 8 audit,
 * 2026-10-15: `fix-cap.js` capped how many FILES a fix touched, nothing
 * capped how much of each file it rewrote). One definition, imported.
 *
 * Algorithm: strip the common prefix and suffix, then align the changed
 * middle with Myers' O((N+M)·D) difference algorithm in its linear-space
 * form (middle-snake bisection). The edit script is minimal, so `changed`
 * is the exact edit distance, and the cost grows with the size of the
 * CHANGE, not of the file: two one-line edits in a 6,000-line file take a
 * few thousand steps.
 *
 * The aligner this replaces built an n×m LCS table and, above 250,000
 * cells (files of ~500 lines with edits far apart), fell back to "the
 * whole middle was removed and re-added". Two one-line edits in a
 * 1,500-line file counted 2,962 lines, which the lines-changed cap then
 * withheld, and every untouched line reached the fake-fix detector as an
 * added line (review of PR #6521, 2026-10-16).
 *
 * A change too large to align within WORK_LIMIT steps is still returned as
 * a block replacement for display, but marked `exact: false` with
 * `changedAtLeast`, a proven lower bound on the edit distance. A caller
 * that decides anything (the cap, the detector) reads `exact` and never
 * treats the block counts as a measurement.
 *
 * Pure, dependency-free, no I/O.
 */

/**
 * Steps (diagonal probes + line comparisons) one diff may spend before it
 * is reported as inexact: about 1.5 s in Node for the worst case (two
 * unrelated 20,000-line files), 0.25 s for 400 changed lines scattered
 * through a 30,000-line file — so any change under the largest per-file
 * line cap (400) is aligned exactly.
 */
const WORK_LIMIT = 30_000_000;

/** Lines split the way every caller reads them: `\n` or `\r\n`. */
function splitLines(text) {
  return String(text ?? '').split(/\r?\n/);
}

/** Thrown inside the bisection when the budget runs out; never escapes this file. */
class OverBudget {
  constructor(atLeast) { this.atLeast = atLeast; }
}

/**
 * Align a[aLo, aHi) with b[bLo, bHi) (integer line ids), appending
 * [op, indexInA, indexInB] steps for that window to `out`, in order.
 */
function alignWindow(a, aLo, aHi, b, bLo, bHi, out, budget) {
  // A shared head / tail of the window costs nothing to align.
  while (aLo < aHi && bLo < bHi && a[aLo] === b[bLo]) { out.push([' ', aLo, bLo]); aLo++; bLo++; }
  const tail = [];
  while (aLo < aHi && bLo < bHi && a[aHi - 1] === b[bHi - 1]) { aHi--; bHi--; tail.push([' ', aHi, bHi]); }

  if (aLo === aHi) { for (let j = bLo; j < bHi; j++) out.push(['+', -1, j]); }
  else if (bLo === bHi) { for (let i = aLo; i < aHi; i++) out.push(['-', i, -1]); }
  else {
    const [x, y] = middleSnake(a, aLo, aHi, b, bLo, bHi, budget);
    alignWindow(a, aLo, aLo + x, b, bLo, bLo + y, out, budget);
    alignWindow(a, aLo + x, aHi, b, bLo + y, bHi, out, budget);
  }
  for (let k = tail.length - 1; k >= 0; k--) out.push(tail[k]);
}

/**
 * The split point (x, y), relative to the window, of a minimal edit path:
 * search from both corners until the two frontiers overlap. Both ends of
 * the window differ (alignWindow trimmed them), so the distance is ≥ 1.
 */
function middleSnake(a, aLo, aHi, b, bLo, bHi, budget) {
  const n = aHi - aLo;
  const m = bHi - bLo;
  const maxD = Math.ceil((n + m) / 2);
  const off = maxD + 1;
  const size = 2 * maxD + 3;
  const vf = new Int32Array(size).fill(-1);
  const vb = new Int32Array(size).fill(-1);
  vf[off + 1] = 0;
  vb[off + 1] = 0;
  const delta = n - m;
  const front = (delta & 1) !== 0;
  let k1start = 0;
  let k1end = 0;
  let k2start = 0;
  let k2end = 0;

  for (let d = 0; d < maxD; d++) {
    if (budget.left <= 0) {
      // Rounds 0..d-1 of both searches completed without the frontiers
      // meeting, so this window's distance exceeds 2(d-1); it is never below
      // the length difference either. The whole diff is at least this much.
      throw new OverBudget(Math.max(Math.abs(delta), 2 * (d - 1) + 1, 1));
    }
    for (let k1 = -d + k1start; k1 <= d - k1end; k1 += 2) {
      const i1 = off + k1;
      let x1 = (k1 === -d || (k1 !== d && vf[i1 - 1] < vf[i1 + 1])) ? vf[i1 + 1] : vf[i1 - 1] + 1;
      let y1 = x1 - k1;
      while (x1 < n && y1 < m && a[aLo + x1] === b[bLo + y1]) { x1++; y1++; budget.left--; }
      budget.left--;
      vf[i1] = x1;
      if (x1 > n) k1end += 2;
      else if (y1 > m) k1start += 2;
      else if (front) {
        const i2 = off + delta - k1;
        if (i2 >= 0 && i2 < size && vb[i2] !== -1 && x1 >= n - vb[i2]) return [x1, y1];
      }
    }
    for (let k2 = -d + k2start; k2 <= d - k2end; k2 += 2) {
      const i2 = off + k2;
      let x2 = (k2 === -d || (k2 !== d && vb[i2 - 1] < vb[i2 + 1])) ? vb[i2 + 1] : vb[i2 - 1] + 1;
      let y2 = x2 - k2;
      while (x2 < n && y2 < m && a[aHi - x2 - 1] === b[bHi - y2 - 1]) { x2++; y2++; budget.left--; }
      budget.left--;
      vb[i2] = x2;
      if (x2 > n) k2end += 2;
      else if (y2 > m) k2start += 2;
      else if (!front) {
        const i1 = off + delta - k2;
        if (i1 >= 0 && i1 < size && vf[i1] !== -1) {
          const x1 = vf[i1];
          const y1 = off + x1 - i1;
          if (x1 >= n - x2) return [x1, y1];
        }
      }
    }
  }
  // No line in common: every split is minimal; take the corner.
  return [n, 0];
}

/**
 * Every line of `before` and `after` as an ordered op list.
 *
 * @param {string} before
 * @param {string} after
 * @returns {{ ops: Array<{ op: ' ' | '-' | '+', text: string }>, prefix: number, exact: boolean, changedAtLeast: number }}
 *   `prefix` is the count of identical leading lines (the first change is
 *   on line `prefix + 1` of both files). `exact` is false when the change
 *   was too large to align within WORK_LIMIT: the ops are then a block
 *   replacement (display only) and `changedAtLeast` is a proven lower
 *   bound on the real added + removed count. When exact, `changedAtLeast`
 *   is that count.
 */
function diffLineOps(before, after) {
  const a = splitLines(before);
  const b = splitLines(after);
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) { endA--; endB--; }

  const ops = [];
  for (let k = 0; k < start; k++) ops.push({ op: ' ', text: a[k] });

  // Integer ids make every comparison in the search one `===` on numbers.
  const ids = new Map();
  const idOf = (line) => {
    let v = ids.get(line);
    if (v === undefined) { v = ids.size; ids.set(line, v); }
    return v;
  };
  const ia = Int32Array.from(a.slice(start, endA), idOf);
  const ib = Int32Array.from(b.slice(start, endB), idOf);

  let exact = true;
  let changedAtLeast = 0;
  const steps = [];
  try {
    alignWindow(ia, 0, ia.length, ib, 0, ib.length, steps, { left: WORK_LIMIT });
    for (const [op, i, j] of steps) {
      ops.push({ op, text: op === '+' ? b[start + j] : a[start + i] });
      if (op !== ' ') changedAtLeast++;
    }
  } catch (err) {
    if (!(err instanceof OverBudget)) throw err;
    exact = false;
    changedAtLeast = err.atLeast;
    for (let i = start; i < endA; i++) ops.push({ op: '-', text: a[i] });
    for (let j = start; j < endB; j++) ops.push({ op: '+', text: b[j] });
  }

  for (let k = endA; k < a.length; k++) ops.push({ op: ' ', text: a[k] });
  return { ops, prefix: start, exact, changedAtLeast };
}

/**
 * Added / removed line counts. `changed` is their sum — a replaced line
 * counts twice, the convention `whole-file-mutation-guard` already uses.
 * When `exact` is false the three counts describe the block replacement
 * shown for display, NOT a measurement; `changedAtLeast` is the number a
 * decision may use.
 *
 * @param {string} before
 * @param {string} after
 * @returns {{ added: number, removed: number, changed: number, exact: boolean, changedAtLeast: number }}
 */
function diffStats(before, after) {
  if (String(before ?? '') === String(after ?? '')) return { added: 0, removed: 0, changed: 0, exact: true, changedAtLeast: 0 };
  const { ops, exact, changedAtLeast } = diffLineOps(before, after);
  let added = 0;
  let removed = 0;
  for (const { op } of ops) {
    if (op === '+') added++;
    else if (op === '-') removed++;
  }
  return { added, removed, changed: added + removed, exact, changedAtLeast };
}

/**
 * A `git diff`-shaped unified diff of one file — the input the fake-fix
 * detector's pattern engine parses (`diff --git` header, `@@ -a,b +c,d @@`
 * hunks, ` `/`-`/`+` lines). A new file (`before` empty) diffs from
 * `/dev/null`. Returns '' when nothing changed. A change too large to
 * align exactly (diffStats `exact: false`) renders as one block
 * replacement; a caller that judges the lines must check `exact` first.
 *
 * @param {string} file     repo-relative path, `/`-joined
 * @param {string} before
 * @param {string} after
 * @param {{ context?: number }} [opts]
 * @returns {string}
 */
function unifiedDiff(file, before, after, opts = {}) {
  const context = Number.isInteger(opts.context) && opts.context >= 0 ? opts.context : 3;
  const isNew = String(before ?? '') === '';
  if (String(before ?? '') === String(after ?? '')) return '';
  // A file's final newline ends its last line; it does not open another one
  // (git counts `x\ny\n` as two lines, not three).
  const body = (s) => String(s ?? '').replace(/\r?\n$/, '');

  // A new file has no "before" lines at all — not one empty line.
  const ops = isNew
    ? splitLines(body(after)).map((text) => ({ op: '+', text }))
    : diffLineOps(body(before), body(after)).ops;

  // Old/new line numbers for every op, then group changes with context.
  const numbered = [];
  let oldNo = 1;
  let newNo = 1;
  for (const o of ops) {
    numbered.push({ ...o, oldNo, newNo });
    if (o.op !== '+') oldNo++;
    if (o.op !== '-') newNo++;
  }
  const changeIdx = numbered.map((o, i) => (o.op === ' ' ? -1 : i)).filter((i) => i >= 0);
  if (changeIdx.length === 0) return '';

  const hunks = [];
  let lo = Math.max(0, changeIdx[0] - context);
  let hi = Math.min(numbered.length - 1, changeIdx[0] + context);
  for (const idx of changeIdx.slice(1)) {
    if (idx - context <= hi + 1) hi = Math.min(numbered.length - 1, idx + context);
    else { hunks.push([lo, hi]); lo = Math.max(0, idx - context); hi = Math.min(numbered.length - 1, idx + context); }
  }
  hunks.push([lo, hi]);

  const out = [
    `diff --git a/${file} b/${file}`,
    isNew ? '--- /dev/null' : `--- a/${file}`,
    `+++ b/${file}`,
  ];
  for (const [s, e] of hunks) {
    const slice = numbered.slice(s, e + 1);
    const oldCount = slice.filter((o) => o.op !== '+').length;
    const newCount = slice.filter((o) => o.op !== '-').length;
    const oldStart = isNew ? 0 : (oldCount ? slice.find((o) => o.op !== '+').oldNo : slice[0].oldNo - 1);
    const newStart = newCount ? slice.find((o) => o.op !== '-').newNo : slice[0].newNo - 1;
    out.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`);
    for (const o of slice) out.push(`${o.op}${o.text}`);
  }
  return out.join('\n') + '\n';
}

module.exports = { diffLineOps, diffStats, unifiedDiff, splitLines, WORK_LIMIT };
