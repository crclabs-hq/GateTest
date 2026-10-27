'use strict';
/**
 * Read a Bash tool command the way a shell does — token by token — so a hook
 * can ask "is `git commit` being RUN?" and not "does the text contain it?".
 * `echo "git commit"` runs echo; `git -C x commit` runs a commit;
 * `bash -c 'git push'` and `$(git push)` run a push.
 *
 * Not a shell: no variable expansion, no globbing, no aliases. It exists to
 * be right about quoting, separators, substitutions, heredocs and wrappers,
 * which is where a substring match is wrong in both directions.
 */

const MAX_DEPTH = 5;
const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh']);
// Wrappers that run their arguments as a command. Each: the options that take a
// value (the next word, unless attached: `-n10`, `--signal=KILL`) and how many
// plain words follow the options before the command starts (`timeout 5 cmd`).
const wrapper = (valueOpts = [], positionals = 0) => ({ valueOpts: new Set(valueOpts), positionals });
const WRAPPERS = new Map([
  ['env', wrapper(['-u', '--unset', '-C', '--chdir', '-S'])],
  ['command', wrapper()], ['exec', wrapper()], ['time', wrapper()], ['nohup', wrapper()],
  ['sudo', wrapper(['-u', '-g', '-h', '-p', '-C', '-T', '-D', '-R'])], ['nice', wrapper(['-n', '--adjustment'])],
  ['ionice', wrapper(['-c', '--class', '-n', '--classdata', '-t'])],
  ['stdbuf', wrapper(['-i', '--input', '-o', '--output', '-e', '--error'])],
  ['timeout', wrapper(['-s', '--signal', '-k', '--kill-after'], 1)],
  ['xargs', wrapper(['-a', '--arg-file', '-d', '--delimiter', '-E', '-I', '-L', '-n', '--max-args', '-P', '--max-procs', '-s', '--max-chars', '-J'])],
]);
// Reserved words and grouping that can stand before the command they introduce:
// `{ git commit; }`, `if true; then git commit; fi`, `! git commit`, `while ...; do ...; done`.
const KEYWORDS = new Set(['{', '}', '!', 'if', 'then', 'else', 'elif', 'fi', 'do', 'done', 'while', 'until']);
// A subshell, a group or a substitution has a working directory of its own:
// `(cd x && git commit); git commit` runs the second commit where it started.
const OPEN = Object.freeze({ scope: 'open' });
const CLOSE = Object.freeze({ scope: 'close' });

/** Index of the `)` that closes the `$(` opened just before `start`, or -1. */
function closeParen(s, start) {
  let depth = 1;
  let quote = null;
  for (let i = start; i < s.length; i += 1) {
    const c = s[i];
    if (quote) {
      if (c === '\\' && quote === '"') i += 1;
      else if (c === quote) quote = null;
    } else if (c === '\\') i += 1;
    else if (c === "'" || c === '"') quote = c;
    else if (c === '(') depth += 1;
    else if (c === ')' && (depth -= 1) === 0) return i;
  }
  return -1;
}

/** Where a heredoc body that starts after the newline at `from` ends. */
function skipHeredoc(s, from, delim, dash) {
  let pos = from;
  while (pos < s.length) {
    const nl = s.indexOf('\n', pos);
    const line = s.slice(pos, nl === -1 ? s.length : nl);
    if ((dash ? line.replace(/^\t+/, '') : line) === delim) return nl === -1 ? s.length : nl;
    if (nl === -1) return s.length;
    pos = nl + 1;
  }
  return s.length;
}

/**
 * Split into simple commands: argv arrays with quotes removed. Command and
 * process substitutions are returned as commands of their own.
 */
function tokenize(s, depth, out) {
  let words = [];
  let word = null;
  let pendingHeredoc = null;
  const endWord = () => { if (word !== null) { words.push(word); word = null; } };
  const endCommand = () => { endWord(); if (words.length) out.push(words); words = []; };
  const sub = (inner) => { if (depth < MAX_DEPTH) { out.push(OPEN); tokenize(inner, depth + 1, out); out.push(CLOSE); } };
  let i = 0;
  while (i < s.length) {
    const c = s[i];
    // Backslash-newline is a line continuation: removed entirely, joining the two lines.
    if (c === '\\' && s[i + 1] === '\n') { i += 2; continue; }
    if (c === '\\') { word = (word || '') + (s[i + 1] || ''); i += 2; continue; }
    if (c === "'") {
      const end = s.indexOf("'", i + 1);
      word = (word || '') + s.slice(i + 1, end === -1 ? s.length : end);
      i = end === -1 ? s.length : end + 1; continue;
    }
    if (c === '"') { i = doubleQuoted(s, i, depth, (t) => { word = (word || '') + t; }, sub); continue; }
    if (c === '$' && s[i + 1] === '(') {
      const end = closeParen(s, i + 2);
      sub(s.slice(i + 2, end === -1 ? s.length : end));
      word = (word || '') + '$SUB';
      i = end === -1 ? s.length : end + 1; continue;
    }
    if (c === '`') {
      const end = s.indexOf('`', i + 1);
      sub(s.slice(i + 1, end === -1 ? s.length : end));
      word = (word || '') + '$SUB';
      i = end === -1 ? s.length : end + 1; continue;
    }
    if (c === '<' && s[i + 1] === '<' && s[i + 2] !== '<') {
      const m = /^<<(-?)\s*(?:'([^']*)'|"([^"]*)"|([^\s;&|<>()]+))/.exec(s.slice(i));
      if (m) { pendingHeredoc = { delim: m[2] ?? m[3] ?? m[4], dash: m[1] === '-' }; i += m[0].length; continue; }
    }
    if (c === '\n') {
      endCommand();
      if (pendingHeredoc) { i = skipHeredoc(s, i + 1, pendingHeredoc.delim, pendingHeredoc.dash); pendingHeredoc = null; }
      i += 1; continue;
    }
    if (c === ';' || c === '|' || c === '&' || c === '(' || c === ')') {
      if (c === '&' && (s[i - 1] === '>' || s[i - 1] === '<' || s[i + 1] === '>')) { word = (word || '') + c; i += 1; continue; }
      endCommand();
      if (c === '(') out.push(OPEN);
      else if (c === ')') out.push(CLOSE);
      i += 1; continue;
    }
    if (/\s/.test(c)) { endWord(); i += 1; continue; }
    if (c === '#' && word === null) { const nl = s.indexOf('\n', i); i = nl === -1 ? s.length : nl; continue; }
    word = (word || '') + c;
    i += 1;
  }
  endCommand();
  return out;
}

/** Consume a "..." string starting at s[i]; returns the index after it. */
function doubleQuoted(s, i, depth, append, sub) {
  let j = i + 1;
  while (j < s.length && s[j] !== '"') {
    if (s[j] === '\\' && s[j + 1] === '\n') { j += 2; continue; } // line continuation: removed
    if (s[j] === '\\') { append(s[j + 1] === undefined ? '' : s[j + 1]); j += 2; continue; }
    if (s[j] === '$' && s[j + 1] === '(') {
      const end = closeParen(s, j + 2);
      sub(s.slice(j + 2, end === -1 ? s.length : end));
      append('$SUB');
      j = end === -1 ? s.length : end + 1; continue;
    }
    if (s[j] === '`') {
      const end = s.indexOf('`', j + 1);
      sub(s.slice(j + 1, end === -1 ? s.length : end));
      append('$SUB');
      j = end === -1 ? s.length : end + 1; continue;
    }
    append(s[j]);
    j += 1;
  }
  return j + 1;
}

/** Drop redirections (`>f`, `2>&1`, `< in`, and a bare operator's target word). */
function dropRedirects(argv) {
  const out = [];
  for (let i = 0; i < argv.length; i += 1) {
    const w = argv[i];
    if (/^\d*(?:>>?|<|>&|<&|&>)$/.test(w)) { i += 1; continue; }
    if (/^\d*(?:>>?|<|>&|<&|&>)\S/.test(w)) continue;
    out.push(w);
  }
  return out;
}

/** Strip leading VAR=value words, reserved words and wrapper commands (env, sudo, time, xargs, ...). */
function unwrap(argv) {
  let a = argv.slice();
  for (let guard = 0; guard < 16 && a.length; guard += 1) {
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(a[0])) { a = a.slice(1); continue; }
    if (KEYWORDS.has(a[0])) { a = a.slice(1); continue; }
    const name = a[0].replace(/^.*[\\/]/, '');
    const spec = WRAPPERS.get(name);
    if (!spec) break;
    a = a.slice(1);
    while (a.length && (a[0].startsWith('-') || (name === 'env' && /^[A-Za-z_][A-Za-z0-9_]*=/.test(a[0])))) {
      a = a.slice(spec.valueOpts.has(a[0]) ? 2 : 1);
    }
    a = a.slice(spec.positionals);
  }
  return a;
}

/** The command string a shell-like program is asked to run, or null. */
function embeddedScript(prog, argv) {
  if (prog === 'eval') return argv.slice(1).join(' '); // the arguments are joined and parsed again
  if (!SHELLS.has(prog)) return null;
  const c = argv.findIndex((w, i) => i > 0 && /^-[a-zA-Z]*c$/.test(w));
  return c !== -1 && argv[c + 1] !== undefined ? argv[c + 1] : null;
}

/**
 * Every command a Bash tool string RUNS, wrapper-free, with the program's
 * basename first: `[['git','commit','-m','x'], ['npm','install','left-pad']]`.
 * `sh -c "..."` / `eval` bodies and `$( )` substitutions are expanded into the list.
 *
 * `{ scopes: true }` also returns `{ scope: 'open' | 'close' }` markers around
 * every subshell, substitution and embedded script, for callers that track the
 * working directory (a `cd` inside one does not leak out of it).
 */
function commandsOf(command, opts = {}, depth = 0) {
  if (typeof command !== 'string' || !command.trim()) return [];
  const result = [];
  for (const raw of tokenize(command, depth, [])) {
    if (!Array.isArray(raw)) { if (opts.scopes) result.push(raw); continue; }
    const argv = unwrap(dropRedirects(raw));
    if (!argv.length) continue;
    const prog = argv[0].replace(/^.*[\\/]/, '');
    const script = embeddedScript(prog, argv);
    if (script !== null) {
      if (depth < MAX_DEPTH) {
        if (opts.scopes) result.push(OPEN);
        result.push(...commandsOf(script, opts, depth + 1));
        if (opts.scopes) result.push(CLOSE);
      }
      continue;
    }
    result.push([prog, ...argv.slice(1)]);
  }
  return result;
}

module.exports = { commandsOf };
