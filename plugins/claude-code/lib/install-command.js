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
const CARGO_VALUE_FLAGS = new Set([
  '-F', '--features', '-p', '--package', '--rename', '--registry', '--manifest-path', '--git', '--branch',
  '--tag', '--rev', '--path', '--target', '-Z', '--color',
]);
const CARGO_NON_REGISTRY_FLAGS = new Set(['--git', '--path', '--registry']);

/** Positional words and the flags seen, given which flags consume a value. */
function splitArgs(args, valueFlags) {
  const positional = [];
  const flags = new Set();
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (a === '--') { positional.push(...args.slice(i + 1)); break; }
    if (a.startsWith('-') && a.length > 1) {
      const eq = a.indexOf('=');
      const flag = eq === -1 ? a : a.slice(0, eq);
      flags.add(flag);
      if (eq === -1 && valueFlags.has(flag)) i += 1;
      continue;
    }
    positional.push(a);
  }
  return { positional, flags };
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
  const found = subcommand(argv.slice(1), NODE_VALUE_FLAGS);
  if (!found) return null;
  const adds = prog === 'npm' ? ['install', 'i', 'add'] : prog === 'yarn' ? ['add'] : ['add', 'install', 'i'];
  const global = prog === 'yarn' && found.sub === 'global' ? subcommand(found.rest, NODE_VALUE_FLAGS) : null;
  const target = global || found;
  if (!adds.includes(target.sub)) return null;
  const { positional, flags } = splitArgs(target.rest, NODE_VALUE_FLAGS);
  const customRegistry = flags.has('--registry') || found.before.includes('--registry');
  const { names, skipped } = classify(positional, npmName);
  return { ecosystem: 'npm', manager: prog, names: customRegistry ? [] : names, skipped: customRegistry ? positional : skipped, note: customRegistry ? 'custom registry' : null };
}

function pipInstall(args) {
  const found = subcommand(args, new Set());
  if (!found || found.sub !== 'install') return null;
  const { positional, flags } = splitArgs(found.rest, PIP_VALUE_FLAGS);
  const customSource = [...flags].some((f) => PIP_NON_REGISTRY_FLAGS.has(f));
  const { names, skipped } = classify(positional, pipName);
  return { ecosystem: 'pypi', manager: 'pip', names: customSource ? [] : names, skipped: customSource ? positional : skipped, note: customSource ? 'custom package index' : null };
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
