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
 * Algorithm (unchanged from the dry-run plan it was lifted from): strip the
 * common prefix and suffix, then align the changed middle with an LCS when
 * that table is small enough to be worth it, and as a whole-block
 * replacement otherwise. The fallback over-counts, never under-counts: a
 * cap reading these numbers errs toward refusing a rewrite, and the
 * detector still sees every added and removed line.
 *
 * Pure, dependency-free, no I/O.
 */

/** Cells above which the middle is shown as a block replacement, not aligned. */
const LCS_CELL_LIMIT = 250_000;

/** Lines split the way every caller reads them: `\n` or `\r\n`. */
function splitLines(text) {
  return String(text ?? '').split(/\r?\n/);
}

/**
 * Every line of `before` and `after` as an ordered op list.
 *
 * @param {string} before
 * @param {string} after
 * @returns {{ ops: Array<{ op: ' ' | '-' | '+', text: string }>, prefix: number }}
 *   `prefix` is the count of identical leading lines (the first change is
 *   on line `prefix + 1` of both files).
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

  const midA = a.slice(start, endA);
  const midB = b.slice(start, endB);
  const n = midA.length;
  const m = midB.length;
  if (n * m <= LCS_CELL_LIMIT) {
    const dp = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        dp[i][j] = midA[i] === midB[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
      }
    }
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (midA[i] === midB[j]) { ops.push({ op: ' ', text: midA[i] }); i++; j++; }
      else if (dp[i + 1][j] >= dp[i][j + 1]) ops.push({ op: '-', text: midA[i++] });
      else ops.push({ op: '+', text: midB[j++] });
    }
    while (i < n) ops.push({ op: '-', text: midA[i++] });
    while (j < m) ops.push({ op: '+', text: midB[j++] });
  } else {
    for (const l of midA) ops.push({ op: '-', text: l });
    for (const l of midB) ops.push({ op: '+', text: l });
  }

  for (let k = endA; k < a.length; k++) ops.push({ op: ' ', text: a[k] });
  return { ops, prefix: start };
}

/**
 * Added / removed line counts. `changed` is their sum — a replaced line
 * counts twice, the convention `whole-file-mutation-guard` already uses.
 *
 * @param {string} before
 * @param {string} after
 * @returns {{ added: number, removed: number, changed: number }}
 */
function diffStats(before, after) {
  if (String(before ?? '') === String(after ?? '')) return { added: 0, removed: 0, changed: 0 };
  let added = 0;
  let removed = 0;
  for (const { op } of diffLineOps(before, after).ops) {
    if (op === '+') added++;
    else if (op === '-') removed++;
  }
  return { added, removed, changed: added + removed };
}

/**
 * A `git diff`-shaped unified diff of one file — the input the fake-fix
 * detector's pattern engine parses (`diff --git` header, `@@ -a,b +c,d @@`
 * hunks, ` `/`-`/`+` lines). A new file (`before` empty) diffs from
 * `/dev/null`. Returns '' when nothing changed.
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

module.exports = { diffLineOps, diffStats, unifiedDiff, splitLines, LCS_CELL_LIMIT };
