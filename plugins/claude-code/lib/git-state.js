'use strict';
/**
 * What did the agent change? One definition for the Stop hook and the
 * commit / push guards. Plain git, no engine: argv arrays only (never a shell
 * string), every call time-boxed.
 *
 *   worktree   everything differing from HEAD: staged + unstaged + UNTRACKED
 *              (an agent's new files are untracked until it commits)
 *   staged     what `git commit` will record
 *   tracked    what `git commit -a` will record
 *   branch     merge-base..HEAD, for a push or for a clean tree
 */
const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
const GIT_TIMEOUT_MS = 15000;
const MAX_UNTRACKED_FILES = 60;
const MAX_UNTRACKED_BYTES = 200 * 1024;
const BASE_FLAGS = ['-c', 'core.quotepath=false'];

function git(cwd, args, { timeoutMs = GIT_TIMEOUT_MS, okCodes = [0] } = {}) {
  const r = spawnSync('git', [...BASE_FLAGS, ...args], { cwd, encoding: 'utf8', timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024, windowsHide: true });
  const ok = !r.error && okCodes.includes(r.status);
  return { ok, stdout: ok ? r.stdout : '', status: r.status };
}

/** The top of the work tree containing `cwd`, or null (not a git repository). */
function repoRoot(cwd) {
  const r = git(cwd, ['rev-parse', '--show-toplevel']);
  return r.ok ? r.stdout.trim() : null;
}

const hasHead = (root) => git(root, ['rev-parse', '--verify', '--quiet', 'HEAD']).ok;
const lines = (s) => s.split('\n').map((l) => l.trim()).filter(Boolean);

/** Unified diff text plus the (non-deleted) file names, for one `git diff` shape. */
function diffOf(root, extra) {
  const diff = git(root, ['diff', '--no-color', '--no-ext-diff', '--unified=3', ...extra, '--']);
  const names = git(root, ['diff', '--name-only', '--diff-filter=d', ...extra, '--']);
  return { diff: diff.stdout, files: lines(names.stdout), ok: diff.ok && names.ok };
}

/** A diff that shows an untracked file as all-added. Skips binaries and big files; says so. */
function untrackedDiff(root, rel, notes) {
  const abs = path.join(root, rel);
  let stat;
  try { stat = fs.statSync(abs); } catch { return ''; } // error-ok — a file that vanished between ls-files and now is not in the change
  if (!stat.isFile()) return '';
  if (stat.size > MAX_UNTRACKED_BYTES) { notes.push(`${rel} is over ${MAX_UNTRACKED_BYTES / 1024} KB, so its content was not read`); return ''; }
  const head = fs.readFileSync(abs).subarray(0, 8000);
  if (head.includes(0)) return '';
  const r = git(root, ['diff', '--no-index', '--no-color', '--no-ext-diff', '--unified=3', '--', '/dev/null', rel], { okCodes: [0, 1] });
  return r.stdout;
}

function untracked(root, notes) {
  const r = git(root, ['ls-files', '--others', '--exclude-standard']);
  const all = lines(r.stdout);
  if (all.length > MAX_UNTRACKED_FILES) notes.push(`${all.length - MAX_UNTRACKED_FILES} untracked file(s) beyond the first ${MAX_UNTRACKED_FILES} were not read`);
  const files = all.slice(0, MAX_UNTRACKED_FILES);
  return { files, diff: files.map((f) => untrackedDiff(root, f, notes)).join('') };
}

/**
 * @param {string} root  repository top
 * @param {'worktree'|'staged'|'tracked'|'branch'} scope
 * @param {{ mergeBase?: string }} [opts]
 * @returns {{ scope: string, diff: string, files: string[], notes: string[], ok: boolean }}
 */
function changeSet(root, scope, opts = {}) {
  const notes = [];
  const headRef = hasHead(root) ? 'HEAD' : EMPTY_TREE;
  if (scope === 'staged') return { scope, ...diffOf(root, ['--cached', headRef]), notes };
  if (scope === 'tracked') return { scope, ...diffOf(root, [headRef]), notes };
  if (scope === 'branch') {
    if (!opts.mergeBase) return { scope, diff: '', files: [], notes, ok: false };
    return { scope, ...diffOf(root, [`${opts.mergeBase}..HEAD`]), notes };
  }
  const tracked = diffOf(root, [headRef]);
  const fresh = untracked(root, notes);
  return {
    scope: 'worktree',
    diff: tracked.diff + fresh.diff,
    files: [...new Set([...tracked.files, ...fresh.files])],
    notes,
    ok: tracked.ok,
  };
}

module.exports = { git, repoRoot, changeSet, hasHead, EMPTY_TREE };
