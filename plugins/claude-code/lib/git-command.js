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

/**
 * The commits and pushes a command runs, in order.
 * scope: 'staged' (the index), 'tracked' (commit -a), 'all' (a `git add`
 * ran earlier in the same command, so the index is not yet what it will be).
 *
 * @returns {Array<{ kind: 'commit'|'push', scope?: string, dir: string|null }>}
 */
function gitActions(command) {
  const actions = [];
  let staged = false;
  for (const argv of commandsOf(command)) {
    const g = parseGit(argv);
    if (!g) continue;
    if (STAGERS.has(g.sub)) staged = true;
    else if (g.sub === 'commit') {
      const scope = staged ? 'all' : commitsAllTracked(g.args) ? 'tracked' : 'staged';
      actions.push({ kind: 'commit', scope, dir: g.dir });
    } else if (g.sub === 'push') actions.push({ kind: 'push', dir: g.dir });
  }
  return actions;
}

module.exports = { gitActions, parseGit, commitsAllTracked };
