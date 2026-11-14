'use strict';
/**
 * prSize — lines a diff MOVED between files (one definition, Doctrine #4).
 *
 * A large file split into several new files by a pure move reads as
 * +4/-1090 on the entry file and +260 on each partial, though nothing was
 * written. git's copy detection (-C) misses it when each destination holds
 * under half of the source. This reads the unified diff (-U0) and finds the
 * lines that left one file and arrived, byte for byte, in ANOTHER file of the
 * same diff.
 *
 * The rule, chosen so a move is exempt and churn is not:
 *   - Match on exact line content, trailing whitespace ignored, as a
 *     MULTISET: a line removed once offsets one added copy, never several.
 *   - Cross-file only: a line removed from A offsets a copy added to a file
 *     other than A. Re-ordering inside one file is not a split.
 *   - Only lines inside a contiguous block of MIN_RUN or more matched lines
 *     (consecutive in the old file on the removed side, consecutive in the new
 *     file on the added side) count. Short coincidences (an import, a license
 *     line, `}`) are shared by unrelated code, so they never qualify alone.
 *   - A block must be mostly substance: at least half its lines must carry a
 *     letter or digit. A run of blank or brace-only lines cannot launder churn,
 *     and a real block keeps its blank lines (CSS and source have them).
 */

const MIN_RUN = 8;
const SUBSTANCE = /[A-Za-z0-9]/;

function parseHunks(diffText, wanted) {
  // -> [{ file, side: 'removed'|'added', lines: [...] }] one entry per run
  const runs = [];
  let oldFile = null;
  let file = null;
  let cur = null;
  const flush = () => { if (cur && cur.lines.length) runs.push(cur); cur = null; };
  for (const raw of diffText.split('\n')) {
    if (raw.startsWith('diff --git ')) { flush(); file = null; oldFile = null; continue; }
    if (raw.startsWith('--- ')) { oldFile = raw.slice(4).replace(/^a\//, ''); continue; }
    if (raw.startsWith('+++ ')) {
      const n = raw.slice(4);
      file = n === '/dev/null' ? oldFile : n.replace(/^b\//, '');
      continue;
    }
    if (raw.startsWith('@@')) { flush(); continue; }
    if (file === null || !wanted.has(file)) { flush(); continue; }
    const c = raw[0];
    if (c !== '-' && c !== '+') { flush(); continue; }
    const side = c === '-' ? 'removed' : 'added';
    if (!cur || cur.side !== side) { flush(); cur = { file, side, lines: [] }; }
    cur.lines.push(raw.slice(1).replace(/\s+$/, ''));
  }
  flush();
  return runs;
}

/**
 * @param {string} diffText  output of `git diff -U0 --no-color -C <range>`
 * @param {Iterable<string>} paths  counted (non-excluded) paths only
 * @returns {Map<string,{movedAdded:number,movedRemoved:number}>}
 */
function movedLines(diffText, paths) {
  const runs = parseHunks(diffText || '', new Set(paths));
  const count = (side) => {
    const m = new Map();
    for (const r of runs) if (r.side === side) for (const l of r.lines) m.set(l, (m.get(l) || 0) + 1);
    return m;
  };
  const inRemoved = count('removed');
  const inAdded = count('added');
  // qualified[key] -> Map(file -> n) per side
  const q = { removed: new Map(), added: new Map() };
  for (const r of runs) {
    const other = r.side === 'removed' ? inAdded : inRemoved;
    let start = 0;
    for (let i = 0; i <= r.lines.length; i += 1) {
      if (i < r.lines.length && other.has(r.lines[i])) continue;
      const block = r.lines.slice(start, i);
      const substance = block.filter((l) => SUBSTANCE.test(l)).length;
      if (block.length >= MIN_RUN && substance * 2 >= block.length) {
        for (const l of block) {
          const byFile = q[r.side].get(l) || new Map();
          byFile.set(r.file, (byFile.get(r.file) || 0) + 1);
          q[r.side].set(l, byFile);
        }
      }
      start = i + 1;
    }
  }
  const out = new Map();
  const credit = (file, field, n) => {
    const e = out.get(file) || { movedAdded: 0, movedRemoved: 0 };
    e[field] += n; out.set(file, e);
  };
  for (const [key, rem] of q.removed) {
    const add = q.added.get(key);
    if (!add) continue;
    const addLeft = new Map(add);
    for (const rf of [...rem.keys()].sort()) {
      let need = rem.get(rf);
      for (const af of [...addLeft.keys()].sort()) {
        if (need === 0) break;
        if (af === rf) continue;
        const take = Math.min(need, addLeft.get(af));
        if (take === 0) continue;
        addLeft.set(af, addLeft.get(af) - take);
        need -= take;
        credit(rf, 'movedRemoved', take);
        credit(af, 'movedAdded', take);
      }
    }
  }
  return out;
}

module.exports = { movedLines, MIN_RUN };
