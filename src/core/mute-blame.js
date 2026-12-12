'use strict';
/**
 * Who wrote each mute line of `.gatetestignore` (GT-C.15): ONE `git cat-file` and ONE `git blame` for the whole
 * file, whatever the number of mutes, inside the untrusted repository (src/core/untrusted-git.js).
 *
 * `HEAD:./file` and the blame are both relative to `root`, so a monorepo subdirectory project is credited from its
 * own file, never the repository root's. The author comes from the raw commit object (`cat-file commit`), never from
 * blame's porcelain, which applies a repo-controlled .mailmap. Grafts are switched off by GIT_GRAFT_FILE and replace
 * refs by GIT_NO_REPLACE_OBJECTS (untrusted-git.js); a git too new to read grafts ignores the variable harmlessly.
 *
 * Blame is of the committed HEAD blob, not the working file (so no `filter.*` command runs); a line maps to HEAD
 * only when every line up to it is byte-identical. `--no-textconv`, `--ignore-revs-file ''` (clears
 * blame.ignoreRevsFile from the repo's config; `-c blame.ignoreRevsFile=` does NOT) and the blame.mark* keys keep the
 * repo from rewriting who is blamed.
 *
 * A boundary commit is blamed for every line it did not change when history is SHALLOW: that is the clone's
 * cut-off, not an author. A boundary commit listed in the repo's shallow file is `not recorded`; a genuine root
 * commit (also "boundary" to blame) is not in that file and stays recorded.
 *
 * Minimum git (release notes): `--ignore-revs-file` and blame.markIgnoredLines 2.23; `rev-parse --git-path` 2.5;
 * the rest are older than any supported distro (Ubuntu 22.04 has 2.34, Debian 12 2.39, Ubuntu 24.04 2.43). On git older
 * than 2.23 the blame errors and every line is `not recorded`: it fails safe, never to a wrong name.
 *
 * Limits (a hit never stops the scan; the line says not recorded and why): output size, time, count of mutes.
 */

const fs = require('fs');
const path = require('path');
const { untrustedGit } = require('./untrusted-git');

const IGNORE_FILENAME = '.gatetestignore';
const DEFAULT_LIMITS = Object.freeze({ maxMutes: 500, timeoutMs: 10000, maxBytes: 16 * 1024 * 1024 });
const NOT_RECORDED = (why) => ({ status: 'not recorded', reason: why });
const AUTHOR_RE = /^author (.*) <[^>]*> -?\d+ [+-]\d{4}$/m;
const BLAME_FLAGS = ['-c', 'blame.markIgnoredLines=false', '-c', 'blame.markUnblamableLines=false'];

/** Why a git call failed, in words that go into the log. */
function failure(e) {
  if (e && e.code === 'ETIMEDOUT') return 'the blame went over its time limit';
  if (e && e.code === 'ENOBUFS') return 'the blame output went over its size limit';
  return 'no git history for this line (not a git checkout, or not committed)';
}

/** Number of leading lines the HEAD blob and the working file share. */
function commonPrefix(head, work) {
  const h = head.split('\n');
  const w = work.split('\n');
  let n = 0;
  while (n < h.length && n < w.length && h[n] === w[n]) n += 1;
  return n;
}

/**
 * Porcelain blame -> { lines: Map(finalLine -> sha), commits: Map(sha -> {author, boundary}) }. The author is NOT read
 * from the porcelain: git applies the repo's own .mailmap there, and a hostile repo could credit anyone (see authorOf).
 */
function parsePorcelain(out) {
  const lines = new Map();
  const commits = new Map();
  let cur = null;
  for (const l of out.split('\n')) {
    const head = /^([0-9a-f]{40}) \d+ (\d+)(?: \d+)?$/.exec(l);
    if (head) {
      cur = head[1];
      lines.set(Number(head[2]), cur);
      if (!commits.has(cur)) commits.set(cur, { author: null, boundary: false });
    } else if (cur && l === 'boundary') commits.get(cur).boundary = true;
  }
  return { lines, commits };
}

/** The commits named in the repo's shallow file, or null when that could not be read. */
function shallowCommits(root, run) {
  try {
    const file = run(['rev-parse', '--git-path', 'shallow']).trim();
    const p = path.resolve(root, file);
    return new Set(fs.existsSync(p) ? fs.readFileSync(p, 'utf8').split('\n').filter(Boolean) : []);
  } catch { return null; } // error-ok: the caller says not recorded
}

/** The author name from the raw commit object: .mailmap is never applied to `cat-file commit`. null when absent. */
function authorOf(sha, run) {
  const header = run(['cat-file', 'commit', sha]).split('\n\n')[0];
  const m = AUTHOR_RE.exec(header);
  return m ? m[1] : null;
}

const ranges = (lines) => [...new Set(lines)].sort((a, b) => a - b).flatMap((n) => ['-L', `${n},${n}`]);

/**
 * @param {string} root
 * @param {string} file       the source file of the mute lines
 * @param {number[]} lines    1-based line numbers
 * @param {{timeoutMs?:number,maxBytes?:number}} [limits]
 * @returns {Map<number,object>} line -> {status:'git-blame',name,commit} | {status:'not recorded',reason}
 */
function blameLines(root, file, lines, limits = {}) {
  const lim = { ...DEFAULT_LIMITS, ...limits };
  const out = new Map();
  const fill = (w) => lines.forEach((n) => out.set(n, w));
  if (file !== IGNORE_FILENAME) { fill(NOT_RECORDED(`line comes from ${file}, which is not blamed`)); return out; }
  if (!lines.length) return out;
  // GIT_GRAFT_FILE=/dev/null: a repo's .git/info/grafts cannot rewrite parentage (replace refs: untrusted-git.js).
  const run = (args) => untrustedGit(args, root, { timeout: lim.timeoutMs, maxBuffer: lim.maxBytes, stdio: ['ignore', 'pipe', 'ignore'], env: { GIT_GRAFT_FILE: path.devNull } });
  let parsed;
  let prefix;
  try {
    const head = run(['cat-file', 'blob', `HEAD:./${file}`]);
    prefix = commonPrefix(head, fs.readFileSync(path.join(root, file), 'utf8'));
    const committed = lines.filter((n) => n <= prefix);
    if (committed.length) {
      parsed = parsePorcelain(run([...BLAME_FLAGS, 'blame', '--no-textconv', '--ignore-revs-file', '', '--porcelain', ...ranges(committed), 'HEAD', '--', file]));
      for (const [sha, c] of parsed.commits) if (!/^0+$/.test(sha)) c.author = authorOf(sha, run);
    }
  } catch (e) { fill(NOT_RECORDED(failure(e))); return out; }
  const shallow = parsed && [...parsed.commits.values()].some((c) => c.boundary) ? shallowCommits(root, run) : new Set();
  for (const n of lines) {
    const sha = parsed && parsed.lines.get(n);
    const c = sha && parsed.commits.get(sha);
    if (n > prefix) out.set(n, NOT_RECORDED('the line is not committed yet (the working file differs from HEAD up to this line)'));
    else if (!c || !c.author || /^0+$/.test(sha)) out.set(n, NOT_RECORDED('the line is not committed yet'));
    else if (c.boundary && (shallow === null || shallow.has(sha))) out.set(n, NOT_RECORDED(shallow === null ? 'could not tell whether the history is shallow' : 'the history is shallow: this line is credited to the clone\'s cut-off commit, not an author'));
    else out.set(n, { status: 'git-blame', name: c.author, commit: sha });
  }
  return out;
}

module.exports = { blameLines, DEFAULT_LIMITS, IGNORE_FILENAME, NOT_RECORDED };
