'use strict';
/**
 * The lines git history removed (GT-S.7, rule `secrets:history`).
 *
 * A credential deleted in a later commit is still readable by anyone who can
 * clone, so the working-tree scan cannot see the leak. This reads the removed
 * lines of the last N commits, bounded by a commit count, a byte budget and a
 * wall-clock budget, and says exactly how much it read. It only READS: the
 * detectors that judge each line live in `src/modules/secrets.js` (one
 * detector set, Doctrine 4).
 *
 * Three states (Doctrine 1, 6), never a silent pass:
 *   - `not_checked`: no `.git`, git missing, hosted mode, or a shallow clone
 *     (the history it would read has been cut off);
 *   - `partial`: a budget ended the read before the commit bound ("N of M");
 *   - `ok`: every commit inside the bound was read.
 *
 * git runs through `gitSync` (execFile, an argument array, never a shell), with
 * `--no-textconv --no-ext-diff` so no repository-configured program runs.
 */

const fs = require('fs');
const path = require('path');
const { gitSync } = require('./hosted-mode');

const DEFAULT_MAX_COMMITS = 500;
const DEFAULT_MAX_BYTES = 10 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 15000;
const PROBE_TIMEOUT_MS = 10000;
/** A removed line longer than this is minified output or data, not a hand-written credential. */
const MAX_LINE_CHARS = 4000;

const COMMIT_MARK = '\u0001';
const HUNK_RE = /^@@ -(\d+)(?:,\d+)? \+\d+(?:,\d+)? @@/;

function git(args, cwd, extra = {}) {
  return gitSync(args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: PROBE_TIMEOUT_MS, ...extra });
}

/**
 * Parse `git log -p -U0` output (commit marker lines + unified diffs) into the
 * removed lines per commit and file.
 *
 * @param {string} text
 * @param {(relUnix: string) => boolean} wantPath
 * @returns {{ commits: string[], files: Array<{ sha: string, removedIn: string, path: string, lines: Map<number, string> }> }}
 *   `sha` is the last commit that still held the lines (the parent of the commit that removed them), so
 *   `git show <sha>:<path>` shows them at the reported line numbers; `removedIn` is the commit that removed them.
 */
function parseRemovedLines(text, wantPath) {
  const commits = [];
  const files = [];
  const parents = new Map();
  let sha = null;
  let cur = null;
  let oldNo = 0;
  let inHunk = false;
  for (const raw of text.split('\n')) {
    if (raw.startsWith(COMMIT_MARK)) {
      const [self, parent] = raw.slice(1).trim().split(' ');
      sha = self;
      parents.set(self, parent || null);
      commits.push(sha);
      cur = null;
      inHunk = false;
      continue;
    }
    if (raw.startsWith('diff --git ')) { cur = null; inHunk = false; continue; }
    if (!inHunk && raw.startsWith('--- ')) {
      const m = /^--- a\/(.+?)\t?$/.exec(raw);
      cur = m && sha && wantPath(m[1]) ? { sha: parents.get(sha) || sha, removedIn: sha, path: m[1], lines: new Map() } : null;
      if (cur) files.push(cur);
      continue;
    }
    const h = HUNK_RE.exec(raw);
    if (h) { oldNo = Number(h[1]); inHunk = true; continue; }
    if (!cur || !inHunk) continue;
    if (raw.startsWith('-')) {
      const body = raw.slice(1).replace(/\r$/, '');
      if (body.length <= MAX_LINE_CHARS) cur.lines.set(oldNo, body);
      oldNo += 1;
    }
  }
  return { commits, files };
}

/**
 * @param {string} projectRoot
 * @param {object} [opts]
 * @param {boolean} [opts.hosted]
 * @param {number} [opts.maxCommits]
 * @param {number} [opts.maxBytes]
 * @param {number} [opts.timeoutMs]
 * @param {(relUnix: string) => boolean} [opts.wantPath]
 * @returns {{ state: 'ok'|'partial'|'not_checked', reason: string, commitsRead: number, commitsTotal: number, files: Array<{ sha: string, path: string, lines: Map<number, string> }> }}
 */
function readRemovedLines(projectRoot, opts = {}) {
  const maxCommits = opts.maxCommits > 0 ? opts.maxCommits : DEFAULT_MAX_COMMITS;
  const maxBytes = opts.maxBytes > 0 ? opts.maxBytes : DEFAULT_MAX_BYTES;
  const timeoutMs = opts.timeoutMs > 0 ? opts.timeoutMs : DEFAULT_TIMEOUT_MS;
  const wantPath = typeof opts.wantPath === 'function' ? opts.wantPath : () => true;
  const none = (reason) => ({ state: 'not_checked', reason, commitsRead: 0, commitsTotal: 0, files: [] });

  if (opts.hosted === true) return none('hosted scans read an archive, which carries no git history');
  if (!fs.existsSync(path.join(projectRoot, '.git'))) return none('no .git directory here, so there is no history to read');

  let total;
  try {
    if (git(['rev-parse', '--is-shallow-repository'], projectRoot).trim() === 'true') {
      return none('this is a shallow clone: the history it would read was cut off (git fetch --unshallow)');
    }
    total = parseInt(git(['rev-list', '--count', 'HEAD'], projectRoot).trim(), 10);
  } catch {
    return none('git is missing, or this repository has no readable history'); // error-ok: reported as not checked
  }
  if (!Number.isFinite(total) || total < 1) return none('this repository has no commits yet');

  const bound = Math.min(total, maxCommits);
  let out = '';
  let cut = false;
  try {
    out = git(['-c', 'core.quotepath=false', 'log', '-p', '-U0', '--no-textconv', '--no-ext-diff', '--no-color', '--no-renames',
      `--max-count=${bound}`, `--format=${COMMIT_MARK}%H %P`], projectRoot, { timeout: timeoutMs, maxBuffer: maxBytes });
  } catch (err) {
    // A budget ended the read (output cap or the clock): keep what arrived and say so.
    out = err && typeof err.stdout === 'string' ? err.stdout : '';
    if (!out) return none('git log produced no output within the budget');
    cut = true;
  }
  const parsed = parseRemovedLines(out, wantPath);
  // The last commit header may have been cut mid-diff: it was not fully read.
  const commitsRead = cut ? Math.max(0, parsed.commits.length - 1) : parsed.commits.length;
  const files = cut && parsed.commits.length ? parsed.files.filter((f) => f.removedIn !== parsed.commits[parsed.commits.length - 1]) : parsed.files;
  const bounded = bound < total;
  const state = cut ? 'partial' : 'ok';
  const reason = cut
    ? `the read budget ended first: ${commitsRead} of ${bound} commits read`
    : `${commitsRead} of ${total} commits read${bounded ? ` (bound ${maxCommits}; older history not read)` : ''}`;
  return { state, reason, commitsRead, commitsTotal: total, bound, files };
}

module.exports = { readRemovedLines, parseRemovedLines, DEFAULT_MAX_COMMITS, DEFAULT_MAX_BYTES, DEFAULT_TIMEOUT_MS };
