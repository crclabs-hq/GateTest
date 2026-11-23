'use strict';
/**
 * tests/helpers/repo-files.js — the repository's own files for tests that
 * judge the tree. Control pair (Doctrine #3): the real shape that broke
 * (a reviewer's git worktree left inside the checkout, `<repo>/rv-np3/`,
 * made a root-walking test read a second copy of the tree) and the files
 * that must still be judged (tracked, and a new untracked one).
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { makeTempDir } = require('./helpers/tmp-dir');
const { repoFiles, selectFiles } = require('./helpers/repo-files');

// Filler content for the files that must or must not be listed (built from parts so this file is not itself a hit).
const TRIP = `const m = 'FALLBACK_' + 'MODEL'; // ${'api.anthropic'}.com\n`;

function git(cwd, args) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) if (!k.startsWith('GIT_')) env[k] = v;
  const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args],
    { cwd, encoding: 'utf8', env });
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout;
}

function write(root, rel, text) {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), text);
}

function buildRepo() {
  const parent = makeTempDir('gt-repofiles-');
  const root = path.join(parent, 'repo');
  fs.mkdirSync(root);
  git(root, ['init', '-q']);
  write(root, '.gitignore', 'ignored.js\nnode_modules/\n');
  write(root, 'src/a.js', 'a\n');
  write(root, 'docs/b.md', 'b\n');
  write(root, 'srcs/c.js', 'c\n');
  git(root, ['add', '-A']);
  git(root, ['commit', '-q', '-m', 'seed']);
  write(root, 'src/new-untracked.js', 'new\n');   // a file a developer just added: judged
  write(root, 'ignored.js', TRIP);                 // ignored: not ours
  write(root, 'node_modules/x/index.js', TRIP);    // ignored: not ours
  git(root, ['worktree', 'add', '-q', '--detach', path.join(root, 'rv-np3')]);
  write(root, 'rv-np3/extra-in-worktree.js', TRIP); // untracked inside the nested worktree
  git(parent, ['clone', '-q', root, path.join(root, 'nested-clone')]);
  write(root, 'nested-clone/only-in-clone.js', TRIP);
  return { parent, root };
}

test('git source: tracked + untracked-not-ignored, nothing from a nested worktree or clone', () => {
  const { root } = buildRepo();
  const r = repoFiles(root);
  assert.equal(r.source, 'git');
  // positive control: the files that must be judged are there
  for (const must of ['.gitignore', 'src/a.js', 'docs/b.md', 'src/new-untracked.js']) {
    assert.ok(r.files.includes(must), `${must} must be judged`);
  }
  // the ignored files are not ours
  assert.ok(!r.files.includes('ignored.js'));
  assert.ok(!r.files.some((f) => f.startsWith('node_modules/')));
  // the nested worktree and the nested clone are not ours, tracked or not
  const leaked = r.files.filter((f) => f.startsWith('rv-np3/') || f.startsWith('nested-clone/'));
  assert.deepEqual(leaked, []);
  // the proof the copy really holds a file that would trip a walker
  assert.ok(fs.existsSync(path.join(root, 'rv-np3', 'src', 'a.js')), 'control: the worktree is a full second copy');
  assert.ok(fs.existsSync(path.join(root, 'nested-clone', 'src', 'a.js')), 'control: the clone is a full second copy');
});

test('selectFiles narrows by prefix, extension and directory segment', () => {
  const { root } = buildRepo();
  assert.deepEqual(selectFiles({ root, under: 'src', exts: new Set(['.js']) }), ['src/a.js', 'src/new-untracked.js']);
  // segments, not substrings: skipping "src" must keep the file under "srcs"
  assert.deepEqual(selectFiles({ root, skipDirs: new Set(['src']), exts: new Set(['.js']) }), ['srcs/c.js']);
});

test('walk fallback: a non-repository copy excludes the nested directories too and says so', () => {
  const { root, parent } = buildRepo();
  const copy = path.join(parent, 'tarball');
  fs.mkdirSync(copy);
  for (const rel of ['src/a.js', 'src/new-untracked.js', 'docs/b.md', 'srcs/c.js', 'node_modules/x/index.js']) {
    write(copy, rel, fs.readFileSync(path.join(root, rel), 'utf8'));
  }
  // nested worktree-shaped and clone-shaped directories: each holds a .git entry
  write(copy, 'rv-np3/extra.js', TRIP);
  fs.writeFileSync(path.join(copy, 'rv-np3', '.git'), 'gitdir: /nowhere\n');
  write(copy, 'nested-clone/only.js', TRIP);
  fs.mkdirSync(path.join(copy, 'nested-clone', '.git'));
  const r = repoFiles(copy);
  assert.equal(r.source, 'walk');
  assert.deepEqual(r.files, ['docs/b.md', 'src/a.js', 'src/new-untracked.js', 'srcs/c.js']);
});

test('a subdirectory of a repository is not mistaken for a repository (walk, not the parent index)', () => {
  const { root } = buildRepo();
  const sub = path.join(root, 'src');
  assert.equal(repoFiles(sub).source, 'walk');
});

test('the real repository: reports its source, lists known files, and lists no nested copy', () => {
  const r = repoFiles();
  assert.ok(['git', 'walk'].includes(r.source));
  assert.ok(r.files.includes('tests/helpers/repo-files.js'));
  assert.ok(r.files.includes('package.json'));
  assert.ok(!r.files.some((f) => /(^|\/)node_modules\//.test(f)));
});
