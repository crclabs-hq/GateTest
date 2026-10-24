'use strict';
/**
 * Strict unified-diff applier for the medic surgeon rung (KI #119 rung a).
 *
 * The surgeon writes a model-proposed patch into a draft PR. A patch that
 * "nearly" applies is exactly the change nobody asked for, so this applier
 * has NO fuzz: every context and removed line must match the file byte for
 * byte, a hunk must match at exactly one place, and the patch must name the
 * file it is for. Anything else is refused with the reason, and the surgeon
 * records the row `failed` with that reason instead of guessing.
 *
 * Pure: strings in, { ok, content } or { ok, reason } out. Never throws.
 */

/** Strip the `a/` / `b/` prefix a unified diff header carries. */
function headerPath(raw) {
  const p = String(raw || '').trim().split('\t')[0];
  if (p === '/dev/null') return p;
  return p.replace(/^[ab]\//, '');
}

/**
 * @param {string} patchText
 * @returns {{ ok: true, path: string, hunks: Array<{ oldStart: number, lines: Array<{ op: ' '|'-'|'+', text: string }> }> } | { ok: false, reason: string }}
 */
function parseUnifiedDiff(patchText) {
  const lines = String(patchText || '').replace(/\r\n/g, '\n').split('\n');
  let i = 0;
  while (i < lines.length && !lines[i].startsWith('--- ')) i += 1;
  if (i >= lines.length) return { ok: false, reason: 'patch has no ---/+++ file header' };
  // The --- path is not used: the +++ path names the file an edit lands in.
  i += 1;
  if (i >= lines.length || !lines[i].startsWith('+++ ')) {
    return { ok: false, reason: 'patch has a --- header but no +++ header' };
  }
  const newPath = headerPath(lines[i].slice(4));
  i += 1;
  // The surgeon proposes edits, never deletions (review H2, PR 6956).
  if (newPath === '/dev/null') return { ok: false, reason: 'patch deletes the file (+++ /dev/null); only edits are proposed' };
  const path = newPath;
  if (!path) return { ok: false, reason: 'patch header names no file' };

  const hunks = [];
  while (i < lines.length) {
    const line = lines[i];
    if (line === '' && i === lines.length - 1) break; // trailing newline of the patch text
    const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (!m) {
      if (hunks.length === 0) return { ok: false, reason: `expected a @@ hunk header, got: ${line.slice(0, 40)}` };
      return { ok: false, reason: `unexpected line outside a hunk: ${line.slice(0, 40)}` };
    }
    const hunk = { oldStart: Number(m[1]), lines: [] };
    i += 1;
    while (i < lines.length && !lines[i].startsWith('@@ ')) {
      const l = lines[i];
      if (l === '' && i === lines.length - 1) break;
      const op = l[0];
      if (op === ' ' || op === '-' || op === '+') hunk.lines.push({ op, text: l.slice(1) });
      else if (l === '') hunk.lines.push({ op: ' ', text: '' }); // an editor stripped the leading space of a blank context line
      else if (op === '\\') { /* "\ No newline at end of file" — informational */ }
      else return { ok: false, reason: `invalid hunk line: ${l.slice(0, 40)}` };
      i += 1;
    }
    if (hunk.lines.length === 0) return { ok: false, reason: 'empty hunk' };
    hunks.push(hunk);
  }
  if (hunks.length === 0) return { ok: false, reason: 'patch has no hunks' };
  return { ok: true, path, hunks };
}

/** Does the hunk's pre-image (context + removed lines) sit exactly at `at` (0-based)? */
function matchesAt(fileLines, pre, at) {
  if (at < 0 || at + pre.length > fileLines.length) return false;
  for (let k = 0; k < pre.length; k += 1) {
    if (fileLines[at + k] !== pre[k]) return false;
  }
  return true;
}

/**
 * Where the hunk applies: its own line number if the pre-image matches
 * there, otherwise the ONE place in the file it matches. Two places is a
 * refusal — an ambiguous patch is not applied by guessing.
 */
function locate(fileLines, pre, hint) {
  if (matchesAt(fileLines, pre, hint)) return { at: hint };
  const found = [];
  for (let at = 0; at + pre.length <= fileLines.length; at += 1) {
    if (matchesAt(fileLines, pre, at)) found.push(at);
    if (found.length > 1) break;
  }
  if (found.length === 1) return { at: found[0] };
  if (found.length === 0) return { reason: 'context does not match the file' };
  return { reason: 'context matches the file in more than one place' };
}

/**
 * Apply `patchText` to `original`, strictly.
 * @param {string} original       the file as it is on the base branch
 * @param {string} patchText      a unified diff
 * @param {{ path: string }} opts the repository path the surgeon fetched —
 *                                the patch's +++ path must equal it
 * @returns {{ ok: true, content: string, hunks: number } | { ok: false, reason: string }}
 */
function applyUnifiedDiff(original, patchText, { path }) {
  const parsed = parseUnifiedDiff(patchText);
  if (!parsed.ok) return parsed;
  const want = String(path || '').replace(/^\.?\//, '');
  if (parsed.path !== want) {
    return { ok: false, reason: `patch targets ${parsed.path}, not ${want}` };
  }
  const src = String(original);
  const endsWithNewline = src.endsWith('\n');
  const fileLines = endsWithNewline ? src.slice(0, -1).split('\n') : src.split('\n');
  if (src === '') fileLines.length = 0;

  let offset = 0;
  for (const [index, hunk] of parsed.hunks.entries()) {
    const pre = hunk.lines.filter((l) => l.op !== '+').map((l) => l.text);
    const post = hunk.lines.filter((l) => l.op !== '-').map((l) => l.text);
    const hint = Math.max(0, hunk.oldStart - 1 + offset);
    // A hunk with nothing to match (pure insertion, no context) cannot be
    // verified against the file — a blind write at a stated line is not a
    // patch the surgeon applies (review H2, PR 6956).
    if (pre.length === 0) return { ok: false, reason: `hunk ${index + 1}: no context lines to verify against the file` };
    const where = locate(fileLines, pre, hint);
    if (where.reason) return { ok: false, reason: `hunk ${index + 1}: ${where.reason}` };
    if (where.at > fileLines.length) return { ok: false, reason: `hunk ${index + 1}: starts past the end of the file` };
    fileLines.splice(where.at, pre.length, ...post);
    offset += post.length - pre.length;
  }
  const content = fileLines.join('\n') + (endsWithNewline || fileLines.length === 0 ? '\n' : '');
  return { ok: true, content: fileLines.length === 0 ? '' : content, hunks: parsed.hunks.length };
}

module.exports = { parseUnifiedDiff, applyUnifiedDiff };
