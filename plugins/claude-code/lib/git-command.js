'use strict';
/**
 * Which `git commit` / `git push` does a Bash command RUN, and what will it
 * put in the commit? Built on shell-command.js (token-wise, never substring).
 */
const { commandsOf } = require('./shell-command');

// git's global options that take the next word as their value.
const VALUE_OPTS = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path', '--super-prefix', '--config-env']);
const STAGERS = new Set(['add', 'stage', 'rm', 'mv']);
// `git commit` options that take a value; the value is never an option.
const COMMIT_VALUE_SHORT = new Set(['m', 'F', 'C', 'c', 'S', 'u', 't']);
const COMMIT_VALUE_LONG = new Set(['--message', '--file', '--author', '--date', '--reuse-message', '--reedit-message',
  '--fixup', '--squash', '--cleanup', '--template', '--trailer', '--pathspec-from-file']);

// A command word that is nothing but a variable or substitution (the tokenizer writes a substitution as $SUB).
const BARE_EXPANSION = /^\$(?:[A-Za-z_][A-Za-z0-9_]*|\{[^}]*\}|[0-9@*#?$!-])$/;

/** `git [globals] <sub> args` -> { sub, args, dir } or null when argv is not git. */
function parseGit(argv) {
  if (argv[0] !== 'git') return null;
  let i = 1;
  let dir = null;
  while (i < argv.length && argv[i].startsWith('-')) {
    const opt = argv[i];
    if (opt === '-C' && argv[i + 1] !== undefined) dir = argv[i + 1];
    i += VALUE_OPTS.has(opt) ? 2 : 1;
  }
  return argv[i] === undefined ? null : { sub: argv[i], args: argv.slice(i + 1), dir };
}

/** Does `git commit <args>` commit every tracked change (-a, --all, -am)? */
function commitsAllTracked(args) {
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (a === '--') break;
    if (a === '--all') return true;
    if (a.startsWith('--')) {
      if (COMMIT_VALUE_LONG.has(a)) i += 1; // `--message x`; `--message=x` is one word
      continue;
    }
    if (!/^-[A-Za-z]+$/.test(a)) continue;
    for (let k = 1; k < a.length; k += 1) {
      if (a[k] === 'a') return true;
      if (COMMIT_VALUE_SHORT.has(a[k])) { if (k === a.length - 1) i += 1; break; }
    }
  }
  return false;
}

const path = require('path');

/** Join a directory a `cd` chose with one `git -C` chose; `null` = neither was given. */
function composeDir(base, rel) {
  if (base === null || base === undefined) return rel;
  if (rel === null || rel === undefined) return base;
  return path.isAbsolute(rel) ? rel : path.join(base, rel);
}

/**
 * Where does `cd <args>` (or `pushd`) leave the shell? `{ dir }` relative to
 * where it was, or `{ unknown: true }` when the target is not a literal path:
 * no argument (home), `-`, a variable, a substitution, `~`, a glob.
 */
function cdTarget(argv) {
  if (argv[0] === 'popd') return { unknown: true };
  const args = argv.slice(1).filter((w) => !/^-[LPe@]+$/.test(w) && w !== '--');
  const target = args[0];
  if (target === undefined || target === '-' || /[$`~*?[]/.test(target)) return { unknown: true };
  return { dir: target };
}

/**
 * The commits and pushes a command runs, in order.
 * scope: 'staged' (the index), 'tracked' (commit -a), 'all' (a `git add`
 * ran earlier in the same command, so the index is not yet what it will be).
 * `dir` is where the action runs, relative to the hook's cwd: a `cd <dir> &&`
 * before it and `git -C` both count, and a subshell's `cd` does not leak out.
 * `dirUnknown` is true after a `cd` whose target cannot be read from the text.
 *
 * `kind: 'indirect'` is a command word that is a bare variable or substitution:
 * it cannot be read, so the caller says "not checked".
 *
 * @returns {Array<{ kind: 'commit'|'push'|'indirect', scope?: string, word?: string, dir: string|null, dirUnknown?: boolean }>}
 */
function gitActions(command) {
  const actions = [];
  let staged = false;
  const cwds = [{ dir: null, unknown: false }]; // one per open subshell / group
  for (const argv of commandsOf(command, { scopes: true })) {
    const here = cwds[cwds.length - 1];
    if (!Array.isArray(argv)) {
      if (argv.scope === 'open') cwds.push({ ...here });
      else if (cwds.length > 1) cwds.pop();
      continue;
    }
    if (argv[0] === 'cd' || argv[0] === 'pushd' || argv[0] === 'popd') {
      const t = cdTarget(argv);
      if (t.unknown || here.unknown) { here.unknown = true; here.dir = null; } else here.dir = composeDir(here.dir, t.dir);
      continue;
    }
    // `$g commit`, `${GIT} push`, `$(which git) commit`: the program is a variable or a
    // substitution, so whether this is a git command cannot be read from the text.
    if (BARE_EXPANSION.test(argv[0])) {
      actions.push({ kind: 'indirect', word: argv[0], dir: here.dir, ...(here.unknown ? { dirUnknown: true } : {}) });
      continue;
    }
    const g = parseGit(argv);
    if (!g) continue;
    const dir = composeDir(here.dir, g.dir);
    const where = here.unknown ? { dir, dirUnknown: true } : { dir };
    if (STAGERS.has(g.sub)) staged = true;
    else if (g.sub === 'commit') {
      const scope = staged ? 'all' : commitsAllTracked(g.args) ? 'tracked' : 'staged';
      actions.push({ kind: 'commit', scope, ...where });
    } else if (g.sub === 'push') actions.push({ kind: 'push', ...where });
  }
  return actions;
}

module.exports = { gitActions, parseGit, commitsAllTracked };
