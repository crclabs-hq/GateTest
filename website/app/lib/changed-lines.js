'use strict';

/**
 * Which lines of a file did a change touch?
 *
 * The hosted scan tags every finding `inDiff` so a PR comment can say "in
 * this change" and strict mode can enforce only on what the change did
 * (gate-verdict.js). Until 2026-09-05 that tag was FILE-level: touch one
 * line of a 900-line file and every old finding in it became "in this
 * change" — which is the SonarQube complaint about old code counted as new,
 * moved one level down. Line-level is what "new code" means everywhere else
 * (Sonar's new-code period, reviewdog's `added` filter, GitHub's own
 * in-diff annotations).
 *
 * `changedLines(before, after)` returns the 1-based line numbers of `after`
 * that a change inserted or modified — the right-hand side of a line diff —
 * or the sentinel ALL when the whole file counts as changed: a new file,
 * or a rewrite so large that attributing individual lines would be a
 * fiction. Deleted lines have no line in `after` and so cannot carry a
 * finding.
 *
 * No dependency: a Myers O(ND) diff over line arrays. D is capped — past
 * REWRITE_EDIT_CAP edits the file is treated as rewritten, which keeps a
 * 20,000-line generated file from costing a quadratic amount of memory and
 * is also the honest answer for it.
 */

const ALL = 'all';
const REWRITE_EDIT_CAP = 4000;
// The trace keeps one Int32Array per edit step: up to REWRITE_EDIT_CAP x (2 x cap + 3) x 4 bytes = 128 MB for ONE file
// in the web process. Past this many bytes of trace the file is treated as rewritten (ALL), like past the edit cap.
const TRACE_MAX_BYTES = 24 * 1024 * 1024;

function splitLines(text) {
  if (typeof text !== 'string' || text.length === 0) return [];
  const lines = text.split(/\r?\n/);
  // A trailing newline is a terminator, not an empty last line.
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

/**
 * Myers' greedy diff. Returns the set of indices into `b` that are not part
 * of the longest common subsequence — i.e. inserted lines — or null when
 * the edit distance exceeds `cap`.
 */
function insertedIndices(a, b, cap) {
  const n = a.length;
  const m = b.length;
  const max = n + m;
  if (max === 0) return new Set();
  const limit = Math.min(max, cap);
  const offset = limit + 1;
  const size = 2 * offset + 1;
  let v = new Int32Array(size).fill(0);
  v[offset + 1] = 0;
  const trace = [];

  for (let d = 0; d <= limit; d += 1) {
    if ((d + 1) * size * 4 > TRACE_MAX_BYTES) return null;
    const vd = Int32Array.from(v);
    trace.push(vd);
    for (let k = -d; k <= d; k += 2) {
      const ki = offset + k;
      let x;
      if (k === -d || (k !== d && vd[ki - 1] < vd[ki + 1])) x = vd[ki + 1];
      else x = vd[ki - 1] + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) { x += 1; y += 1; }
      v[ki] = x;
      if (x >= n && y >= m) return backtrack(trace, a, b, d, offset);
    }
  }
  return null;
}

/** Walk the trace back from (n, m) and collect the `b` indices of insertions. */
function backtrack(trace, a, b, dFinal, offset) {
  const inserted = new Set();
  let x = a.length;
  let y = b.length;
  for (let d = dFinal; d > 0; d -= 1) {
    const vd = trace[d];
    const k = x - y;
    const ki = offset + k;
    let prevK;
    if (k === -d || (k !== d && vd[ki - 1] < vd[ki + 1])) prevK = k + 1;
    else prevK = k - 1;
    const prevX = vd[offset + prevK];
    const prevY = prevX - prevK;
    // Undo the snake (matching lines) first.
    while (x > prevX && y > prevY) { x -= 1; y -= 1; }
    // Then the single edit: a vertical step is an insertion into b.
    if (x === prevX) inserted.add(prevY);
    x = prevX;
    y = prevY;
  }
  return inserted;
}

/**
 * @param {string|undefined|null} before  file content at the base commit; undefined/null = file did not exist
 * @param {string} after                   file content at the head commit
 * @returns {Set<number>|'all'}            1-based line numbers of `after` that the change touched
 */
function changedLines(before, after) {
  if (before === undefined || before === null) return ALL;
  if (before === after) return new Set();
  const a = splitLines(before);
  const b = splitLines(after);
  const inserted = insertedIndices(a, b, REWRITE_EDIT_CAP);
  if (inserted === null) return ALL;
  const lines = new Set();
  for (const i of inserted) lines.add(i + 1);
  return lines;
}

// git's default rename threshold (-M50%) and a bound on the pairwise work: past RENAME_PAIR_CAP candidate pairs only exact
// copies are paired (git's own rename limit makes the same trade).
const RENAME_MIN_SIMILARITY = 0.5;
const RENAME_PAIR_CAP = 40000;

function lineBag(text) {
  const bag = new Map();
  for (const l of splitLines(text)) bag.set(l, (bag.get(l) || 0) + 1);
  return bag;
}

function similarity(bagA, totalA, bagB, totalB) {
  const denom = Math.max(totalA, totalB);
  if (denom === 0) return 0;
  let common = 0;
  for (const [l, n] of bagA) { const m = bagB.get(l); if (m) common += Math.min(n, m); }
  return common / denom;
}

/**
 * Which new paths are git-style renames of a path that existed at the base and is gone at the head?
 * A moved file's old lines are not "in this change": the base text to diff against is the rename SOURCE.
 * Exact copies pair first, then the best-matching pair at or over RENAME_MIN_SIMILARITY, each source used once.
 *
 * @param {Array<{path:string, content:string}>} added   head files with no base version
 * @param {Array<{path:string, content:string}>} removed base files absent at the head
 * @returns {Map<string,string>} new path -> base text of its rename source
 */
function renameSources(added, removed) {
  const out = new Map();
  if (!added.length || !removed.length) return out;
  const usedSrc = new Set();
  const byText = new Map();
  for (const r of removed) { if (!byText.has(r.content)) byText.set(r.content, []); byText.get(r.content).push(r); }
  const rest = [];
  for (const a of added) {
    const hit = (byText.get(a.content) || []).find((r) => !usedSrc.has(r.path));
    if (hit) { usedSrc.add(hit.path); out.set(a.path, hit.content); } else rest.push(a);
  }
  const left = removed.filter((r) => !usedSrc.has(r.path));
  if (!rest.length || !left.length || rest.length * left.length > RENAME_PAIR_CAP) return out;
  const srcBags = left.map((r) => { const bag = lineBag(r.content); let t = 0; for (const n of bag.values()) t += n; return { r, bag, t }; });
  const scored = [];
  for (const a of rest) {
    const bag = lineBag(a.content); let t = 0; for (const n of bag.values()) t += n;
    for (const s of srcBags) {
      const sim = similarity(bag, t, s.bag, s.t);
      if (sim >= RENAME_MIN_SIMILARITY) scored.push({ a, s: s.r, sim });
    }
  }
  scored.sort((x, y) => (y.sim - x.sim) || (x.a.path < y.a.path ? -1 : 1) || (x.s.path < y.s.path ? -1 : 1));
  const usedNew = new Set();
  for (const c of scored) {
    if (usedNew.has(c.a.path) || usedSrc.has(c.s.path)) continue;
    usedNew.add(c.a.path); usedSrc.add(c.s.path); out.set(c.a.path, c.s.content);
  }
  return out;
}

/**
 * Does a finding at `line` fall inside what the change touched? A finding
 * with no line anchor in a changed file is attributed to the change — the
 * conservative direction, since the alternative hides it.
 */
function lineInChange(changed, line) {
  if (changed === ALL) return true;
  if (!(changed instanceof Set)) return false;
  if (typeof line !== 'number' || !Number.isFinite(line)) return true;
  return changed.has(line);
}

module.exports = { changedLines, lineInChange, renameSources, RENAME_MIN_SIMILARITY, ALL, REWRITE_EDIT_CAP, TRACE_MAX_BYTES };
