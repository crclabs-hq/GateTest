'use strict';
/**
 * The repository's own files, for tests that judge the tree (one definition,
 * Doctrine #4).
 *
 * Why: a reviewer's `git worktree` left inside the checkout (`<repo>/rv-np3/`,
 * a full second copy, untracked) made tests that walk the tree from the root
 * read the copy's files as if they were ours. A test should judge the files
 * of THIS repository, not whatever sits in the directory.
 *
 *   const { repoFiles } = require('./helpers/repo-files');
 *   const { files, source } = repoFiles();       // files: repo-relative, '/'-separated
 *
 * source 'git'  : `git ls-files` (tracked) + `git ls-files --others
 *                 --exclude-standard` (untracked, not ignored: a file a
 *                 developer just added is still judged), minus anything inside
 *                 a nested worktree or nested repository.
 * source 'walk' : git unavailable or the directory is not the top of a
 *                 repository (an npm tarball, a CI export): a readdir walk that
 *                 skips node_modules/.next/.git/coverage/dist and any nested
 *                 directory holding a `.git`. A test may print "not checked
 *                 against git" when it sees this; it must not pretend.
 *
 * Computed once per root per process and cached.
 */

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const WALK_SKIP = new Set(['node_modules', '.next', '.git', 'coverage', 'dist']);
const cache = new Map();

const posix = (p) => p.split(path.sep).join('/');

function git(root, args) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) if (!k.startsWith('GIT_')) env[k] = v;
  const r = spawnSync('git', ['-c', 'core.fsmonitor=false', '-C', root, ...args], {
    encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, timeout: 60000, env,
  });
  return r.error || r.status !== 0 ? null : r.stdout;
}

const hasDotGit = (dir) => fs.existsSync(path.join(dir, '.git'));

function isTopOfRepository(root) {
  const top = git(root, ['rev-parse', '--show-toplevel']);
  if (!top) return false;
  try { return fs.realpathSync(top.trim()) === fs.realpathSync(root); } catch { return false; }
}

/** Absolute worktree roots, other than `root`, that git lists inside `root`. */
function nestedWorktrees(root) {
  const out = git(root, ['worktree', 'list', '--porcelain']) || '';
  const real = fs.realpathSync(root);
  const found = [];
  for (const line of out.split('\n')) {
    if (!line.startsWith('worktree ')) continue;
    const wt = line.slice('worktree '.length).trim();
    let rwt = wt;
    try { rwt = fs.realpathSync(wt); } catch { /* a pruned worktree: its path text still excludes */ }
    if (rwt !== real && rwt.startsWith(real + path.sep)) found.push(posix(path.relative(real, rwt)));
  }
  return found;
}

function fromGit(root) {
  if (!isTopOfRepository(root)) return null;
  const tracked = git(root, ['ls-files', '-z']);
  const others = git(root, ['ls-files', '-z', '--others', '--exclude-standard']);
  if (tracked === null || others === null) return null;
  const nested = nestedWorktrees(root);
  const dirVerdict = new Map(); // directory (relative) -> inside a nested repository?
  const insideNested = (dir) => {
    if (dir === '' || dir === '.') return false;
    if (dirVerdict.has(dir)) return dirVerdict.get(dir);
    const v = hasDotGit(path.join(root, dir)) || insideNested(path.posix.dirname(dir));
    dirVerdict.set(dir, v);
    return v;
  };
  const keep = (rel) => !rel.endsWith('/')
    && !nested.some((n) => rel === n || rel.startsWith(n + '/'))
    && !insideNested(path.posix.dirname(rel));
  const present = (rel) => {
    try { const s = fs.lstatSync(path.join(root, rel)); return s.isFile() || s.isSymbolicLink(); } catch { return false; }
  };
  const all = [...tracked.split('\0'), ...others.split('\0')].filter(Boolean);
  return [...new Set(all)].filter((rel) => keep(rel) && present(rel)).sort();
}

function fromWalk(root) {
  const out = [];
  const walk = (rel) => {
    let entries;
    try { entries = fs.readdirSync(path.join(root, rel), { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const child = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) {
        if (WALK_SKIP.has(e.name) || hasDotGit(path.join(root, child))) continue;
        walk(child);
      } else if (e.isFile() || e.isSymbolicLink()) out.push(child);
    }
  };
  walk('');
  return out.sort();
}

function repoFiles(root = REPO_ROOT) {
  const abs = path.resolve(root);
  if (cache.has(abs)) return cache.get(abs);
  const viaGit = fromGit(abs);
  const result = viaGit
    ? { source: 'git', root: abs, files: viaGit }
    : { source: 'walk', root: abs, files: fromWalk(abs) };
  cache.set(abs, result);
  return result;
}

/**
 * The repository's files narrowed the way every walking test narrows them:
 * `under` (a repo-relative directory prefix), `exts` (extensions with the dot)
 * and `skipDirs` (directory NAMES, matched per path segment, never as a
 * substring: Doctrine #5). Returns repo-relative '/'-separated paths.
 */
function selectFiles({ root = REPO_ROOT, under = '', exts = null, skipDirs = null } = {}) {
  const prefix = under ? under.replace(/\/+$/, '') + '/' : '';
  return repoFiles(root).files.filter((rel) => {
    if (prefix && !rel.startsWith(prefix)) return false;
    const segs = rel.split('/');
    if (skipDirs && segs.slice(0, -1).some((s) => skipDirs.has(s))) return false;
    return !exts || exts.has(path.extname(rel));
  });
}

module.exports = { repoFiles, selectFiles, REPO_ROOT };
