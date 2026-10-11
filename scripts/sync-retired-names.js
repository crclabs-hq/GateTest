#!/usr/bin/env node
'use strict';

/**
 * Vendor Tallrig's retired-names list into config/retired-names.json.
 *
 * Tallrig keeps the estate's canonical current facts in ONE page,
 * docs/CURRENT.md on its Main branch (gluecron.com ccantynz/tallrig). The
 * first fenced ```json block on that page is the machine-readable list of
 * retired names: { "retired": [ { id, regex, flags, replacement, scope? } ] }.
 * An entry without `scope` is retired for every platform; an entry with
 * `scope` is retired only for the platforms it names (tests/retired-names.test.js
 * applies the ones with no scope or a scope that includes "gatetest").
 *
 * This script is the ONLY thing that reads Tallrig. The test reads the vendored
 * copy and never touches the network or a sibling checkout, so CI is
 * deterministic and a Tallrig edit reaches GateTest as a reviewed diff.
 *
 * Usage:
 *   # from a local Tallrig checkout (reads <ref>:docs/CURRENT.md via git)
 *   git -C C:\dev\ccantynz-alt\Tallrig fetch gcom Main
 *   node scripts/sync-retired-names.js --repo C:\dev\ccantynz-alt\Tallrig --ref gcom/Main
 *
 *   # from stdin (pass the commit it came from)
 *   git -C <tallrig> show gcom/Main:docs/CURRENT.md | \
 *     node scripts/sync-retired-names.js --stdin --sha <sha>
 *
 *   --check   compare instead of writing; exit 1 when the retired list differs
 *   --out     output path (default config/retired-names.json)
 *
 * --repo without --ref reads the working-tree docs/CURRENT.md and stamps HEAD.
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const REPO_ROOT = path.resolve(__dirname, '..');
const DEFAULT_OUT = path.join(REPO_ROOT, 'config', 'retired-names.json');
const CURRENT_PATH = 'docs/CURRENT.md';
const SOURCE_PREFIX = 'gluecron.com ccantynz/tallrig Main docs/CURRENT.md';

/** Pull the first fenced ```json block out of CURRENT.md (Tallrig's own rule) and validate it. */
function parseRetiredBlock(markdown) {
  const m = /```json\s*\n([\s\S]*?)\n```/.exec(String(markdown || ''));
  if (!m || !m[1]) throw new Error(`${CURRENT_PATH}: no fenced json block with the retired list`);
  const parsed = JSON.parse(m[1]);
  if (!parsed || !Array.isArray(parsed.retired) || parsed.retired.length === 0) {
    throw new Error(`${CURRENT_PATH}: json block has no non-empty "retired" array`);
  }
  const ids = new Set();
  for (const e of parsed.retired) {
    if (!e || typeof e.id !== 'string' || !e.id) throw new Error('retired entry without an id');
    if (ids.has(e.id)) throw new Error(`duplicate retired id "${e.id}"`);
    ids.add(e.id);
    if (typeof e.regex !== 'string' || !e.regex) throw new Error(`retired id "${e.id}" has no regex`);
    if (typeof e.flags !== 'string' || !/^[imsu]*$/.test(e.flags)) throw new Error(`retired id "${e.id}" has bad flags`);
    if (typeof e.replacement !== 'string' || !e.replacement) throw new Error(`retired id "${e.id}" has no replacement`);
    if (e.scope !== undefined && (!Array.isArray(e.scope) || e.scope.length === 0)) {
      throw new Error(`retired id "${e.id}" has an empty or non-array scope`);
    }
    new RegExp(e.regex, `${e.flags}g`); // throws on an uncompilable pattern
  }
  return parsed.retired;
}

/** Serialise: header fields, then one entry per line (diffs stay one line per id). */
function renderConfig(retired, { sha, synced }) {
  const head = {
    source: `${SOURCE_PREFIX} @${sha}`,
    synced,
  };
  const lines = retired.map((e) => `    ${JSON.stringify(e)}`);
  return `{\n  "source": ${JSON.stringify(head.source)},\n  "synced": ${JSON.stringify(head.synced)},\n  "retired": [\n${lines.join(',\n')}\n  ]\n}\n`;
}

function git(repo, args) {
  return execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
}

function readStdin() {
  return fs.readFileSync(0, 'utf8');
}

function parseArgs(argv) {
  const opts = { check: false, stdin: false, out: DEFAULT_OUT };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--check') opts.check = true;
    else if (a === '--stdin') opts.stdin = true;
    else if (a === '--repo') opts.repo = argv[++i];
    else if (a === '--ref') opts.ref = argv[++i];
    else if (a === '--sha') opts.sha = argv[++i];
    else if (a === '--out') opts.out = path.resolve(argv[++i]);
    else throw new Error(`unknown argument: ${a}`);
  }
  return opts;
}

function main(argv = process.argv.slice(2)) {
  const opts = parseArgs(argv);
  let markdown;
  let sha = opts.sha;
  if (opts.stdin) {
    if (!sha) throw new Error('--stdin needs --sha <commit> so the vendored copy names its source');
    markdown = readStdin();
  } else if (opts.repo) {
    if (opts.ref) {
      markdown = git(opts.repo, ['show', `${opts.ref}:${CURRENT_PATH}`]);
      sha = sha || git(opts.repo, ['rev-parse', '--short=9', opts.ref]).trim();
    } else {
      markdown = fs.readFileSync(path.join(opts.repo, CURRENT_PATH), 'utf8');
      sha = sha || git(opts.repo, ['rev-parse', '--short=9', 'HEAD']).trim();
    }
  } else {
    throw new Error('pass --repo <tallrig checkout> [--ref gcom/Main] or --stdin --sha <commit>');
  }

  const retired = parseRetiredBlock(markdown);

  if (opts.check) {
    const current = JSON.parse(fs.readFileSync(opts.out, 'utf8'));
    const same = JSON.stringify(current.retired) === JSON.stringify(retired);
    process.stdout.write(same ? `retired list matches ${current.source}\n` : `retired list differs from Tallrig @${sha} — re-run without --check\n`);
    return same ? 0 : 1;
  }

  const synced = new Date().toISOString().slice(0, 10);
  fs.mkdirSync(path.dirname(opts.out), { recursive: true });
  fs.writeFileSync(opts.out, renderConfig(retired, { sha, synced }));
  process.stdout.write(`wrote ${path.relative(REPO_ROOT, opts.out)}: ${retired.length} ids from Tallrig @${sha}\n`);
  return 0;
}

if (require.main === module) {
  try {
    process.exit(main());
  } catch (err) { // error-ok — CLI boundary: print the reason and exit non-zero
    process.stderr.write(`sync-retired-names: ${err && err.message ? err.message : err}\n`);
    process.exit(1);
  }
}

module.exports = { parseRetiredBlock, renderConfig, SOURCE_PREFIX, CURRENT_PATH };
