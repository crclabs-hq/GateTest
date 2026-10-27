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
// Every path list is asked for with -z: without it git C-quotes a name holding
// a double quote, a backslash or (with quotepath on) a non-ASCII byte, and a
// quoted name matches no file on disk - the file would be skipped, unsaid.
const nul = (s) => s.split('\0').filter(Boolean);

const C_ESCAPES = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, '\\': 92 };

/** Undo git's C-style quoting of one path: `"we\"ird"` -> `we"ird` (octal bytes decoded as UTF-8). */
function cUnquote(quoted) {
  const bytes = [];
  const inner = quoted.slice(1, -1);
  for (let i = 0; i < inner.length; i += 1) {
    const octal = inner[i] === '\\' ? /^[0-7]{1,3}/.exec(inner.slice(i + 1)) : null;
    if (octal) { bytes.push(parseInt(octal[0], 8)); i += octal[0].length; continue; }
    if (inner[i] === '\\' && C_ESCAPES[inner[i + 1]] !== undefined) { bytes.push(C_ESCAPES[inner[i + 1]]); i += 1; continue; }
    bytes.push(...Buffer.from(inner[i], 'utf8'));
  }
  return Buffer.from(bytes).toString('utf8');
}

/** Split off a leading quoted path: { raw, rest }, or null when `text` does not start with a quote. */
function takeQuoted(text) {
  if (text[0] !== '"') return null;
  let i = 1;
  while (i < text.length && text[i] !== '"') i += text[i] === '\\' ? 2 : 1;
  return { raw: text.slice(0, i + 1), rest: text.slice(i + 1) };
}

// A line break inside a name would split the one-line diff header into two, and the
// engine's diff reader would judge that file's changes under no name (its stubs and
// TODOs silently unjudged). Show the break as a visible mark: the file is judged,
// under a name that says what it is.
const LINE_BREAK_MARK = '\u2424';
const flat = (name) => name.replace(/[\r\n]/g, LINE_BREAK_MARK);
const plain = (t) => (t.startsWith('"') ? flat(cUnquote(t)) : t);

/** One header line, with any quoted path made plain. */
function plainHeaderLine(line) {
  const one = /^(--- |\+\+\+ |rename from |rename to |copy from |copy to )("[^\n]*)$/.exec(line);
  if (one) { const q = takeQuoted(one[2]); return `${one[1]}${flat(cUnquote(q.raw))}${q.rest}`; }
  if (!line.startsWith('diff --git ')) return line;
  const rest = line.slice('diff --git '.length);
  const first = takeQuoted(rest);
  if (first) { const second = first.rest.slice(1); return `diff --git ${flat(cUnquote(first.raw))} ${plain(second)}`; }
  const at = rest.indexOf(' "b/');
  return at === -1 ? line : `diff --git ${rest.slice(0, at)} ${plain(rest.slice(at + 1))}`;
}

/**
 * git writes a path holding a double quote or a backslash in diff headers as
 * "a/we\"ird.js" (even with core.quotepath off), a name the engine's diff
 * reader does not know: that file's changes would be judged under no name, or
 * not at all. Rewrite those headers with the plain path.
 */
function plainHeaders(diff) {
  return diff.includes('"') ? diff.split('\n').map(plainHeaderLine).join('\n') : diff;
}

/** Unified diff text plus the (non-deleted) file names, for one `git diff` shape. */
function diffOf(root, extra) {
  const diff = git(root, ['diff', '--no-color', '--no-ext-diff', '--unified=3', ...extra, '--']);
  const names = git(root, ['diff', '--name-only', '-z', '--diff-filter=d', ...extra, '--']);
  return { diff: plainHeaders(diff.stdout), files: nul(names.stdout), ok: diff.ok && names.ok };
}

/**
 * A diff that shows an untracked file as all-added. Skips binaries and big
 * files; any file it cannot read is NAMED in `notes` - never passed silently.
 */
function untrackedDiff(root, rel, notes) {
  const abs = path.join(root, rel);
  let head;
  try {
    const stat = fs.statSync(abs);
    if (!stat.isFile()) { notes.push(`${rel} is not a regular file (a directory, nested repository or special file), so it was not read`); return ''; }
    if (stat.size > MAX_UNTRACKED_BYTES) { notes.push(`${rel} is over ${MAX_UNTRACKED_BYTES / 1024} KB, so its content was not read`); return ''; }
    head = fs.readFileSync(abs).subarray(0, 8000);
  } catch (err) {
    notes.push(`${rel} could not be read (${err && err.code ? err.code : 'error'}), so it was not checked`);
    return '';
  }
  if (head.includes(0)) return '';
  const r = git(root, ['diff', '--no-index', '--no-color', '--no-ext-diff', '--unified=3', '--', '/dev/null', rel], { okCodes: [0, 1] });
  if (!r.ok) notes.push(`${rel} could not be diffed, so its content was not checked`);
  return plainHeaders(r.stdout);
}

function untracked(root, notes) {
  const r = git(root, ['ls-files', '--others', '--exclude-standard', '-z']);
  if (!r.ok) notes.push('git could not list the untracked files, so new files were not checked');
  const all = nul(r.stdout);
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

module.exports = { git, repoRoot, changeSet, hasHead, plainHeaders, EMPTY_TREE };
