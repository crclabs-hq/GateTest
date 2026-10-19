// The [pr-size-ok] trailer must be found however long the PR's commit range
// is. Before 2026-10-19 the check read every commit body into execSync's
// default 1 MB buffer; past that it threw, and the catch returned false, so a
// PR carrying the trailer was blocked anyway (measured: 1.3 MB of messages).
'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const PrSizeModule = require('../src/modules/pr-size');

function git(dir, ...args) {
  return execFileSync('git', args, {
    cwd: dir, encoding: 'utf8',
    env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' },
  });
}

function repoWithRange({ bodyBytes, commits, trailerOn }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-prsize-'));
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'commit', '-q', '--allow-empty', '-m', 'base');
  git(dir, 'checkout', '-q', '-b', 'feature');
  const filler = 'x'.repeat(bodyBytes);
  for (let i = 0; i < commits; i++) {
    const msg = `commit ${i}\n\n${filler}${i === trailerOn ? '\n\n[pr-size-ok]' : ''}`;
    git(dir, 'commit', '-q', '--allow-empty', '-m', msg);
  }
  return dir;
}

const check = (dir) => new PrSizeModule()._hasOversizeBypass(dir, { baseBranch: 'main' }, {});

test('finds the trailer when the range holds more than 1 MB of commit messages', () => {
  // 30 commits x 40 KB = 1.2 MB of bodies; the trailer is on the oldest commit.
  const dir = repoWithRange({ bodyBytes: 40000, commits: 30, trailerOn: 0 });
  try {
    assert.strictEqual(check(dir), true);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('control: the same large range without the trailer is not a bypass', () => {
  const dir = repoWithRange({ bodyBytes: 40000, commits: 30, trailerOn: -1 });
  try {
    assert.strictEqual(check(dir), false);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('control: a lookalike without the brackets is not a bypass', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-prsize-'));
  try {
    git(dir, 'init', '-q', '-b', 'main');
    git(dir, 'commit', '-q', '--allow-empty', '-m', 'base');
    git(dir, 'checkout', '-q', '-b', 'feature');
    git(dir, 'commit', '-q', '--allow-empty', '-m', 'mention pr-size-ok without brackets');
    assert.strictEqual(check(dir), false);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a base ref holding shell syntax is passed to git as data, never run', () => {
  const dir = repoWithRange({ bodyBytes: 10, commits: 1, trailerOn: 0 });
  const marker = path.join(dir, 'pwned');
  try {
    const result = new PrSizeModule()._hasOversizeBypass(dir, {}, { against: `main$(touch ${marker})` });
    assert.strictEqual(result, false, 'an unknown ref is no bypass');
    assert.strictEqual(fs.existsSync(marker), false, 'the substitution must not execute');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
