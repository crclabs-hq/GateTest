/**
 * Zero-dep line-based LCS diff primitives (splitLines, diffLines) used by
 * cross-repo prior-art classification. O(n*m) time and memory, so callers
 * cap input size before calling.
 */

/**
 * Split a string into lines preserving empty lines, no trailing
 * newline. Mirrors the standard diff convention.
 */
function splitLines(s) {
  if (typeof s !== 'string') return [];
  if (s === '') return [''];
  // Don't include the trailing empty line that comes from a final \n
  const lines = s.split('\n');
  if (lines[lines.length - 1] === '' && s.endsWith('\n')) lines.pop();
  return lines;
}

/**
 * Standard LCS-based diff. Returns an array of edits:
 *   { type: 'eq' | 'del' | 'add', oldIndex?: number, newIndex?: number, text: string }
 * Edits are in the order they apply.
 *
 * O(n*m) time + memory — fine for modest inputs. Fall back
 * before this if either side exceeds the cap.
 */
function diffLines(oldLines, newLines) {
  const n = oldLines.length;
  const m = newLines.length;
  // Build LCS length table
  const dp = new Array(n + 1);
  for (let i = 0; i <= n; i++) dp[i] = new Int32Array(m + 1);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      if (oldLines[i] === newLines[j]) dp[i][j] = dp[i + 1][j + 1] + 1;
      else dp[i][j] = Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  // Backtrack to produce edit script
  const edits = [];
  let i = 0, j = 0;
  while (i < n && j < m) {
    if (oldLines[i] === newLines[j]) {
      edits.push({ type: 'eq', oldIndex: i, newIndex: j, text: oldLines[i] });
      i++; j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      edits.push({ type: 'del', oldIndex: i, text: oldLines[i] });
      i++;
    } else {
      edits.push({ type: 'add', newIndex: j, text: newLines[j] });
      j++;
    }
  }
  while (i < n) { edits.push({ type: 'del', oldIndex: i, text: oldLines[i] }); i++; }
  while (j < m) { edits.push({ type: 'add', newIndex: j, text: newLines[j] }); j++; }
  return edits;
}

module.exports = {
  splitLines,
  diffLines,
};
