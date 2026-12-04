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

const HUNK = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/;
const count = (g) => (g === undefined ? 1 : parseInt(g, 10));

// Headers are read only OUTSIDE a hunk. Inside one, the @@ counts say exactly
// how many '-' and '+' lines remain, so a content line such as `++ b/C.js`
// (shown as `+++ b/C.js`) or a removed `-- sql comment` (shown `--- sql ...`)
// is content, never a file header.
function parseHunks(diffText, wanted) {
  const runs = [];
  let oldFile = null;
  let file = null;
  let cur = null;
  let left = { old: 0, nw: 0 };
  const flush = () => { if (cur && cur.lines.length) runs.push(cur); cur = null; };
  for (const raw of diffText.split('\n')) {
    if (left.old > 0 || left.nw > 0) {
      const c = raw[0];
      if (c === '\\') continue;
      if (c === '-' && left.old > 0) left.old -= 1;
      else if (c === '+' && left.nw > 0) left.nw -= 1;
      else { left = { old: 0, nw: 0 }; flush(); }
      if (c === '-' || c === '+') {
        if (file !== null && wanted.has(file)) {
          const side = c === '-' ? 'removed' : 'added';
          if (!cur || cur.side !== side) { flush(); cur = { file, side, lines: [] }; }
          cur.lines.push(raw.slice(1).replace(/\s+$/, ''));
        }
        continue;
      }
    }
    flush();
    if (raw.startsWith('diff --git ')) { file = null; oldFile = null; continue; }
    if (raw.startsWith('--- ')) { oldFile = raw.slice(4).replace(/^a\//, ''); continue; }
    if (raw.startsWith('+++ ')) {
      const n = raw.slice(4);
      file = n === '/dev/null' ? oldFile : n.replace(/^b\//, '');
      continue;
    }
    const h = HUNK.exec(raw);
    if (h) left = { old: count(h[1]), nw: count(h[2]) };
  }
  flush();
  return runs;
}

function tally(runs, side) {
  const m = new Map();
  for (const r of runs) if (r.side === side) for (const l of r.lines) m.set(l, (m.get(l) || 0) + 1);
  return m;
}

// Lines of qualifying blocks, as q[side] = Map(content -> Map(file -> n)).
function qualify(runs) {
  const other = { removed: tally(runs, 'added'), added: tally(runs, 'removed') };
  const q = { removed: new Map(), added: new Map() };
  for (const r of runs) {
    let start = 0;
    for (let i = 0; i <= r.lines.length; i += 1) {
      if (i < r.lines.length && other[r.side].has(r.lines[i])) continue;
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
  return q;
}

/**
 * @param {string} diffText  output of `git diff -U0 --no-color -C <range>`
 * @param {Iterable<string>} paths  counted (non-excluded) paths only
 * @returns {Map<string,{movedAdded:number,movedRemoved:number}>}
 */
function movedLines(diffText, paths) {
  const q = qualify(parseHunks(diffText || '', new Set(paths)));
  const out = new Map();
  const credit = (file, field, n) => {
    const e = out.get(file) || { movedAdded: 0, movedRemoved: 0 };
    e[field] += n; out.set(file, e);
  };
  for (const [key, rem] of q.removed) {
    const addLeft = new Map(q.added.get(key) || []);
    for (const rf of [...rem.keys()].sort()) {
      let need = rem.get(rf);
      for (const af of [...addLeft.keys()].sort()) {
        if (need === 0) break;
        if (af === rf) continue;
        const take = Math.min(need, addLeft.get(af));
        addLeft.set(af, addLeft.get(af) - take);
        need -= take;
        credit(rf, 'movedRemoved', take);
        credit(af, 'movedAdded', take);
      }
    }
  }
  return out;
}

/**
 * When two byte-identical copies are deduplicated into one canonical file and
 * both originals are reduced to thin re-export shims, `git diff -C` attributes
 * the copy to only one source path. Recognise any other heavily-shrunk shim
 * whose base git blob OID matches a detected relocation source so collapsing
 * duplicate copies into one definition (Doctrine 4) is never blocked as churn.
 */
function expandDuplicateRelocationSources({ execFile, projectRoot, diffBaseRef, counted, relocationSources, thresholds }) {
  if (relocationSources.size === 0 || !diffBaseRef) return;
  const candidates = counted.filter(
    (f) => !relocationSources.has(f.path) && f.removed > thresholds.maxLinesPerFileWarning && f.added <= 50,
  );
  if (candidates.length === 0) return;
  const paths = [...relocationSources, ...candidates.map((f) => f.path)];
  const res = execFile('git', ['ls-tree', '-z', diffBaseRef, '--', ...paths], { cwd: projectRoot });
  if (res.exitCode !== 0 || !res.stdout) return;
  const oidByPath = new Map();
  for (const entry of res.stdout.split('\0')) {
    const tab = entry.indexOf('\t');
    if (tab === -1) continue;
    const meta = entry.slice(0, tab).split(' ');
    if (meta[1] === 'blob' && meta[2]) oidByPath.set(entry.slice(tab + 1), meta[2]);
  }
  const relocatedOids = new Set();
  for (const src of relocationSources) {
    const oid = oidByPath.get(src);
    if (oid) relocatedOids.add(oid);
  }
  if (relocatedOids.size === 0) return;
  for (const c of candidates) {
    const oid = oidByPath.get(c.path);
    if (oid && relocatedOids.has(oid)) relocationSources.add(c.path);
  }
}

module.exports = { movedLines, expandDuplicateRelocationSources, MIN_RUN };
