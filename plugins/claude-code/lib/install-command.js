'use strict';
/**
 * Which packages does a Bash command ask a package manager to install from a
 * public registry? npm / pnpm / yarn / pip / cargo, token-wise.
 *
 * Anything that does not come from the default public registry (a git URL, a
 * path, a tarball, a custom index or registry, a requirements file) is NOT
 * returned as a name: it is returned in `skipped` so the caller can say it
 * was not checked.
 */
const { commandsOf } = require('./shell-command');

const NPM_NAME = /^(?:@[A-Za-z0-9~][A-Za-z0-9._~-]*\/)?[A-Za-z0-9~][A-Za-z0-9._~-]*$/;
const PIP_NAME = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/;
const CARGO_NAME = /^[A-Za-z][A-Za-z0-9_-]*$/;

const NODE_VALUE_FLAGS = new Set([
  '--prefix', '-w', '--workspace', '--registry', '--tag', '--omit', '--include', '--cache', '--loglevel',
  '--userconfig', '--install-strategy', '--save-prefix', '--otp', '--filter', '-F', '--dir', '-C', '--cwd',
  '--config', '--store-dir', '--network-concurrency', '--proxy', '--https-proxy',
]);
const PIP_VALUE_FLAGS = new Set([
  '-r', '--requirement', '-c', '--constraint', '-e', '--editable', '-i', '--index-url', '--extra-index-url',
  '-f', '--find-links', '-t', '--target', '--prefix', '--root', '--platform', '--python-version',
  '--implementation', '--abi', '--only-binary', '--no-binary', '--cache-dir', '--log', '--proxy', '--retries',
  '--timeout', '--trusted-host', '--src', '--upgrade-strategy', '-C', '--config-settings', '--global-option',
  '--install-option', '--progress-bar', '--report', '--cert', '--client-cert', '--use-feature', '--exists-action', '--python',
]);
const PIP_NON_REGISTRY_FLAGS = new Set(['-i', '--index-url', '--extra-index-url', '-f', '--find-links']);
// pip flags whose VALUE is where the packages come from: not a registry name, so never looked up, but said.
const PIP_SOURCE_FLAGS = new Map([
  ['-r', 'requirements file'], ['--requirement', 'requirements file'],
  ['-c', 'constraints file'], ['--constraint', 'constraints file'],
  ['-e', 'editable install'], ['--editable', 'editable install'],
]);
// pnpm and yarn: -w / --workspace-root (-W for yarn) is a switch there; only npm's -w takes a workspace name.
const NODE_VALUE_FLAGS_BY_MANAGER = {
  npm: NODE_VALUE_FLAGS,
  pnpm: new Set([...NODE_VALUE_FLAGS].filter((f) => f !== '-w')),
  yarn: new Set([...NODE_VALUE_FLAGS].filter((f) => f !== '-w')),
};
const CARGO_VALUE_FLAGS = new Set([
  '-F', '--features', '-p', '--package', '--rename', '--registry', '--manifest-path', '--git', '--branch',
  '--tag', '--rev', '--path', '--target', '-Z', '--color',
]);
const CARGO_NON_REGISTRY_FLAGS = new Set(['--git', '--path', '--registry']);

/**
 * A getopt-style short cluster (`-rreq.txt`, `-e.`, `-qr req.txt`): the flags in
 * it, and the first value-taking one with its attached text (empty = next word).
 */
function shortCluster(word, valueFlags) {
  const flags = [];
  for (let k = 1; k < word.length; k += 1) {
    const flag = `-${word[k]}`;
    flags.push(flag);
    if (valueFlags.has(flag)) return { flags, value: word.slice(k + 1) };
  }
  return { flags, value: null };
}

/** Positional words, the flags seen and each flag's value, given which flags consume a value. */
function splitArgs(args, valueFlags, { bundled = false } = {}) {
  const positional = [];
  const flags = new Set();
  const values = [];
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (a === '--') { positional.push(...args.slice(i + 1)); break; }
    if (bundled && /^-[^-]/.test(a) && a.length > 2) {
      const { flags: cluster, value } = shortCluster(a, valueFlags);
      cluster.forEach((f) => flags.add(f));
      if (value === '') { values.push([cluster[cluster.length - 1], args[i + 1]]); i += 1; }
      else if (value !== null) values.push([cluster[cluster.length - 1], value]);
      continue;
    }
    if (a.startsWith('-') && a.length > 1) {
      const eq = a.indexOf('=');
      const flag = eq === -1 ? a : a.slice(0, eq);
      flags.add(flag);
      if (eq !== -1) values.push([flag, a.slice(eq + 1)]);
      else if (valueFlags.has(flag)) { values.push([flag, args[i + 1]]); i += 1; }
      continue;
    }
    positional.push(a);
  }
  return { positional, flags, values };
}

/** First positional word of a package-manager command, skipping global options. */
function subcommand(args, valueFlags) {
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (!a.startsWith('-')) return { sub: a, rest: args.slice(i + 1), before: args.slice(0, i) };
    if (valueFlags.has(a) && !a.includes('=')) i += 1;
  }
  return null;
}

/** `name`, `name@1.2`, `@scope/name@^1` -> name; null when it is not a registry spec. */
function npmName(spec) {
  if (/^(?:[a-z+]+:|\.{0,2}\/|~|file:|git\+|https?:|github:)/i.test(spec) || spec.includes('npm:')) return null;
  const at = spec.indexOf('@', 1);
  const name = at === -1 ? spec : spec.slice(0, at);
  return NPM_NAME.test(name) ? name : null;
}

function pipName(spec) {
  if (/^(?:\.{0,2}[\\/]|~|[a-z+]+:\/\/|git\+)/i.test(spec) || spec.includes(' @ ') || spec.includes('://')) return null;
  const m = /^([A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?)(?:\[[^\]]*\])?\s*(?:$|[<>=!~;])/.exec(spec);
  return m && PIP_NAME.test(m[1]) ? m[1].toLowerCase() : null;
}

function cargoName(spec) {
  const name = spec.split('@')[0];
  return CARGO_NAME.test(name) ? name : null;
}

function classify(positional, toName) {
  const names = [];
  const skipped = [];
  for (const p of positional) {
    const n = toName(p);
    if (n) { if (!names.includes(n)) names.push(n); } else skipped.push(p);
  }
  return { names, skipped };
}

function nodeInstall(prog, argv) {
  const valueFlags = NODE_VALUE_FLAGS_BY_MANAGER[prog];
  const found = subcommand(argv.slice(1), valueFlags);
  if (!found) return null;
  const adds = prog === 'npm' ? ['install', 'i', 'add'] : prog === 'yarn' ? ['add'] : ['add', 'install', 'i'];
  const global = prog === 'yarn' && found.sub === 'global' ? subcommand(found.rest, valueFlags) : null;
  const target = global || found;
  if (!adds.includes(target.sub)) return null;
  const { positional, flags } = splitArgs(target.rest, valueFlags);
  const customRegistry = flags.has('--registry') || found.before.includes('--registry');
  const { names, skipped } = classify(positional, npmName);
  return { ecosystem: 'npm', manager: prog, names: customRegistry ? [] : names, skipped: customRegistry ? positional : skipped, note: customRegistry ? 'custom registry' : null };
}

function pipInstall(args) {
  const found = subcommand(args, new Set());
  if (!found || found.sub !== 'install') return null;
  const { positional, flags, values } = splitArgs(found.rest, PIP_VALUE_FLAGS, { bundled: true });
  const customSource = [...flags].some((f) => PIP_NON_REGISTRY_FLAGS.has(f));
  const { names, skipped } = classify(positional, pipName);
  const notes = customSource ? ['custom package index'] : [];
  const fromFiles = [];
  for (const [flag, value] of values) {
    const kind = PIP_SOURCE_FLAGS.get(flag);
    if (!kind) continue;
    fromFiles.push(value === undefined || value === '' ? kind : value);
    if (!notes.includes(kind)) notes.push(kind);
  }
  const skippedAll = [...(customSource ? positional : skipped), ...fromFiles];
  return { ecosystem: 'pypi', manager: 'pip', names: customSource ? [] : names, skipped: skippedAll, note: notes.length ? notes.join(' / ') : null };
}

function cargoAdd(argv) {
  const found = subcommand(argv.slice(1), new Set());
  if (!found || found.sub !== 'add') return null;
  const { positional, flags } = splitArgs(found.rest, CARGO_VALUE_FLAGS);
  const custom = [...flags].some((f) => CARGO_NON_REGISTRY_FLAGS.has(f));
  const { names, skipped } = classify(positional, cargoName);
  return { ecosystem: 'crates', manager: 'cargo', names: custom ? [] : names, skipped: custom ? positional : skipped, note: custom ? 'git, path or alternate registry' : null };
}

/**
 * @returns {Array<{ ecosystem: 'npm'|'pypi'|'crates', manager: string, names: string[], skipped: string[], note: string|null }>}
 */
function installActions(command) {
  const out = [];
  for (const argv of commandsOf(command)) {
    const prog = argv[0];
    let action = null;
    if (prog === 'npm' || prog === 'pnpm' || prog === 'yarn') action = nodeInstall(prog, argv);
    else if (prog === 'pip' || prog === 'pip3') action = pipInstall(argv.slice(1));
    else if ((prog === 'python' || prog === 'python3' || prog === 'py') && argv[1] === '-m' && argv[2] === 'pip') action = pipInstall(argv.slice(3));
    else if (prog === 'cargo') action = cargoAdd(argv);
    if (action && (action.names.length || action.skipped.length)) out.push(action);
  }
  return out;
}

module.exports = { installActions };
