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
 *   - `not_checked`: no `.git`, git missing, or a shallow clone (the history it
 *     would read has been cut off);
 *   - `not_applicable`: hosted mode, whose archives never carry history;
 *   - `partial`: a budget ended the read before the commit bound ("N of M");
 *   - `ok`: every commit inside the bound was read.
 *
 * git runs through `safeGitSync` (execFile, an argument array, never a shell), with
 * `--no-textconv --no-ext-diff` and `SAFE_GIT_FLAGS` so no repository-configured program runs.
 */

const fs = require('fs');
const path = require('path');
const { safeGitSync } = require('./safe-git');
const { DEFAULT_MAX_MODULE_FILE_BYTES, safeReadTextFile, recordFileNotChecked } = require('./module-file-guard');

const MAX_SPARSE_LINE = 50000;

const DEFAULT_MAX_COMMITS = 500;
const DEFAULT_MAX_BYTES = 10 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 15000;
const PROBE_TIMEOUT_MS = 10000;
/** A removed line longer than this is minified output or data, not a hand-written credential. */
const MAX_LINE_CHARS = 4000;

const COMMIT_MARK = '\u0001';
const HUNK_RE = /^@@ -(\d+)(?:,\d+)? \+\d+(?:,\d+)? @@/;

function git(args, cwd, extra = {}) {
  return safeGitSync(args, cwd, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: PROBE_TIMEOUT_MS, ...extra });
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
 * @returns {{ state: 'ok'|'partial'|'not_checked'|'not_applicable', reason: string, commitsRead: number, commitsTotal: number, files: Array<{ sha: string, path: string, lines: Map<number, string> }> }}
 */
function readRemovedLines(projectRoot, opts = {}) {
  const maxCommits = opts.maxCommits > 0 ? opts.maxCommits : DEFAULT_MAX_COMMITS;
  const maxBytes = opts.maxBytes > 0 ? opts.maxBytes : DEFAULT_MAX_BYTES;
  const timeoutMs = opts.timeoutMs > 0 ? opts.timeoutMs : DEFAULT_TIMEOUT_MS;
  const wantPath = typeof opts.wantPath === 'function' ? opts.wantPath : () => true;
  const none = (reason, state = 'not_checked') => ({ state, reason, commitsRead: 0, commitsTotal: 0, files: [] });

  if (opts.hosted === true) return none('hosted scans read an archive; git history is not available', 'not_applicable');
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
  // A bound is a cut like a budget: history older than it was not read.
  const state = cut || bounded ? 'partial' : 'ok';
  const reason = cut
    ? `the read budget ended first: ${commitsRead} of ${total} commits read`
    : bounded ? `${commitsRead} of ${total} commits read (bound ${maxCommits}; older history not read)` : `${commitsRead} of ${total} commits read`;
  return { state, reason, commitsRead, commitsTotal: total, bound, files };
}


/**
 * `secrets:history` (GT-S.7): a bounded pass over the removed lines of recent
 * commits. Warning severity: a new rule starts at warning (Doctrine 16).
 * Off by default in the `quick` suite (it reads git); `modules.secrets.history`
 * (`true`/`false`, or `{ maxCommits, maxBytes, timeoutMs }`) overrides.
 */
function checkHistory(mod, projectRoot, result, config, treeSecrets, deps) {
  const opts = config && config._runnerOptions ? config._runnerOptions : {};
  const modCfg = (config && typeof config.getModuleConfig === 'function' && config.getModuleConfig('secrets'))
    || (config && config.modules && config.modules.secrets) || (config && config.secrets) || {};
  const setting = modCfg.history;
  if (setting === false || (opts.suite === 'quick' && setting === undefined)) return;
  const limits = setting && typeof setting === 'object' ? setting : {};
  const scan = readRemovedLines(projectRoot, {
    hosted: opts.hosted === true,
    maxCommits: limits.maxCommits,
    maxBytes: limits.maxBytes,
    timeoutMs: limits.timeoutMs,
    wantPath: (rel) => deps.sourceExtensions.includes(path.extname(rel).toLowerCase()) && deps.wantsPath(rel),
  });
  if (scan.state === 'not_applicable') {
    // Hosted archives never carry history: said every time, never a not-checked on every hosted scan.
    result.addCheck('secrets:history', true, { severity: 'info', notApplicable: true, evidence: true, message: `secrets:history not applicable: ${scan.reason}` });
    return;
  }
  // What the verdict reads: the tree was checked, history was not (or not all of it).
  const partialNote = (hitCount) => `${treeSecrets === 0 && hitCount === 0 ? 'working tree checked, no secrets; ' : ''}history not read: ${scan.reason}`;
  if (scan.state === 'not_checked') {
    result.addCheck('secrets:history', true, { severity: 'info', notChecked: true, partial: true, message: partialNote(0) });
    return;
  }
  const hits = historyHits(mod, projectRoot, scan.files, result);
  const MAX_REPORTED = 50;
  // One finding per commit and file, like the tree scan's one per file.
  const groups = new Map();
  for (const h of hits) {
    const key = `${h.sha}\0${h.path}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(h);
  }
  for (const g of [...groups.values()].slice(0, MAX_REPORTED)) {
    const sha = g[0].sha.slice(0, 8);
    const first = g[0];
    result.addCheck(`secrets:history:${sha}:${first.path}`, false, {
      severity: 'warning',
      file: first.path,
      line: first.line,
      message: `${g.length} credential(s) (${[...new Set(g.map((h) => h.type))].slice(0, 4).join(', ')}) were committed and held by ${sha} (${first.path}:${first.line}), removed in ${first.removedIn.slice(0, 8)}, but they are still readable in git history. Deleting a key did not remove it: rotate the credential`,
      evidence: g.slice(0, 5).map((h) => `${h.type} at line ${h.line} of ${h.path} in commit ${sha}: ${h.shape}`).join('; '),
      details: g.map((h) => ({ type: h.type, line: h.line, preview: h.preview, rotation: require('../modules/secret-rotation').rotationStepsFor(h.type) })),
      suggestion: 'Rotate the credential now. Rewriting history only helps after it is rotated, because clones and caches keep the old value.',
    });
  }
  const note = `secrets:history: ${scan.reason}${groups.size > MAX_REPORTED ? `; ${groups.size - MAX_REPORTED} more commit/file group(s) not listed` : ''}`;
  // `partial` is the third state: what was read is judged, the rest is said, and the module is not a clean pass.
  result.addCheck('secrets:history', true, scan.state === 'partial'
    ? { severity: 'info', notChecked: true, partial: true, message: `${partialNote(hits.length)}${groups.size > MAX_REPORTED ? `; ${groups.size - MAX_REPORTED} more commit/file group(s) not listed` : ''}` }
    : { severity: 'info', evidence: true, message: note });
}

/**
 * Run the one detector over each commit's removed lines. A line whose exact
 * text is still in the file today is the working-tree scan's finding, not a
 * second one (a moved or re-indented key); the same removed line seen in
 * several commits is reported once, at the newest.
 */
function historyHits(mod, projectRoot, files, result) {
  const sink = { addCheck() {} };
  const hits = [];
  const seen = new Set();
  const nowCache = new Map();
  const currentLines = (rel) => {
    if (!nowCache.has(rel)) {
      const read = safeReadTextFile(path.join(projectRoot, rel));
      nowCache.set(rel, read.ok ? new Set(read.content.split(/\r?\n/).map((l) => l.trim())) : null);
    }
    return nowCache.get(rel);
  };
  for (const f of files) {
    const now = currentLines(f.path);
    const kept = new Map([...f.lines].filter(([, text]) => text.trim() && !(now && now.has(text.trim())) && !seen.has(`${f.path}\0${text.trim()}`)));
    if (kept.size === 0) continue;
    let max = 0;
    for (const ln of kept.keys()) if (ln > max) max = ln;
    let content;
    let lineMap = null;
    if (max > MAX_SPARSE_LINE) {
      const sortedLines = [...kept.keys()].sort((a, b) => a - b);
      const packedLines = [];
      const packedMap = [];
      let totalBytes = 0;
      let truncated = false;
      let prevLn = null;
      for (const ln of sortedLines) {
        if (prevLn !== null && ln > prevLn + 1) { packedLines.push(''); packedMap.push(0); totalBytes += 1; }
        const lineText = kept.get(ln);
        const bytes = Buffer.byteLength(lineText, 'utf8') + 1;
        if (totalBytes + bytes > DEFAULT_MAX_MODULE_FILE_BYTES) { truncated = true; break; }
        totalBytes += bytes;
        packedLines.push(lineText);
        packedMap.push(ln);
        prevLn = ln;
      }
      if (truncated) {
        recordFileNotChecked(result, 'secrets', `history:${f.path}`, {
          reason: 'oversize',
          size: totalBytes,
          maxBytes: DEFAULT_MAX_MODULE_FILE_BYTES,
        });
      }
      lineMap = packedMap;
      content = packedLines.join('\n');
    } else {
      content = Array.from({ length: max }, (_, i) => kept.get(i + 1) || '').join('\n');
    }
    let found;
    try {
      ({ found } = mod._findInContent(content, f.path, f.path, f.path, sink));
    } catch (err) {
      recordFileNotChecked(result, 'secrets', `history:${f.path}`, err);
      continue;
    }
    const isTest = mod._isTestPath(f.path);
    const isProse = /\.(?:md|mdx|markdown|txt|rst|adoc)$/i.test(f.path);
    for (const d of found) {
      if ((isTest || isProse) && !d.live) continue; // an illustration, not a leak (same tiers as the tree scan)
      const origLine = lineMap ? (lineMap[d.line - 1] || d.line) : d.line;
      const text = kept.get(origLine);
      if (text) seen.add(`${f.path}\0${text.trim()}`);
      hits.push({ sha: f.sha, removedIn: f.removedIn, path: f.path, line: origLine, type: d.type, shape: d.shape, preview: d.preview });
    }
  }
  return hits;
}

/**
 * Blast radius of one leaked value (GT-C.22): every commit in history whose
 * diff added or removed the exact value (`git log -S`), as sha, date, path.
 * The value is never returned or logged: only a short sha256 fingerprint.
 * No usable history (no .git, shallow clone, git missing) is `not_checked`.
 *
 * @param {string} projectRoot
 * @param {string} value
 * @param {{ type?: string, timeoutMs?: number }} [opts]
 */
function secretBlastRadius(projectRoot, value, opts = {}) {
  const { rotationStepsFor } = require('../modules/secret-rotation');
  const fingerprint = typeof value === 'string' && value ? require('crypto').createHash('sha256').update(value).digest('hex').slice(0, 12) : null;
  const rotation = rotationStepsFor(opts.type);
  const base = { fingerprint, rotation, commits: [] };
  const nc = (reason) => ({ ...base, state: 'not_checked', reason });
  if (!fingerprint) return nc('no secret value was supplied');
  if (!fs.existsSync(path.join(projectRoot, '.git'))) return nc('no .git directory here, so there is no history to read');
  let out;
  try {
    if (git(['rev-parse', '--is-shallow-repository'], projectRoot).trim() === 'true') {
      return nc('this is a shallow clone: the history it would read was cut off (git fetch --unshallow)');
    }
    out = git(['-c', 'core.quotepath=false', 'log', '--all', '--no-textconv', '--no-ext-diff', '--no-color', '--no-renames',
      '--name-only', `--format=${COMMIT_MARK}%H %cI`, '-S', value], projectRoot,
    { timeout: opts.timeoutMs > 0 ? opts.timeoutMs : DEFAULT_TIMEOUT_MS, maxBuffer: DEFAULT_MAX_BYTES });
  } catch {
    return nc('git is missing, or this repository has no readable history'); // error-ok: reported as not checked
  }
  const commits = [];
  let cur = null;
  for (const raw of out.split('\n')) {
    if (raw.startsWith(COMMIT_MARK)) { const [sha, date] = raw.slice(1).trim().split(' '); cur = { sha, date }; continue; }
    if (cur && raw.trim()) commits.push({ sha: cur.sha, date: cur.date, path: raw.trim() });
  }
  return { ...base, state: 'ok', reason: `${commits.length} commit/path occurrence(s) of fingerprint ${fingerprint}`, commits };
}

module.exports = { secretBlastRadius, checkHistory, historyHits, readRemovedLines, parseRemovedLines, DEFAULT_MAX_COMMITS, DEFAULT_MAX_BYTES, DEFAULT_TIMEOUT_MS };
