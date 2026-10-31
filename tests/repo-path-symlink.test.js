'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { makeTempDir } = require('./helpers/tmp-dir');
const { repoRelative } = require('../src/core/repo-path');

function fixture() {
  const base = makeTempDir('repo-path-link-');
  const real = path.join(base, 'real');
  fs.mkdirSync(path.join(real, 'tests'), { recursive: true });
  fs.writeFileSync(path.join(real, 'tests', 'a.test.js'), '');
  const link = path.join(base, 'link');
  let linked = true;
  try { fs.symlinkSync(real, link, 'dir'); } catch { linked = false; } // error-ok — no symlink right on this host
  return { base, real, link, linked };
}

test('repoRelative: a symlinked root against the real path of a file inside it stays repo-relative', (t) => {
  const f = fixture();
  t.after(() => fs.rmSync(f.base, { recursive: true, force: true }));
  if (!f.linked) return t.skip('cannot create a symlink here');
  assert.equal(repoRelative(f.link, path.join(f.real, 'tests', 'a.test.js')), 'tests/a.test.js');
});

test('control: the same spelling on both sides is unchanged', (t) => {
  const f = fixture();
  t.after(() => fs.rmSync(f.base, { recursive: true, force: true }));
  assert.equal(repoRelative(f.real, path.join(f.real, 'tests', 'a.test.js')), 'tests/a.test.js');
});

test('control: a file really outside the root still reports ../', (t) => {
  const f = fixture();
  t.after(() => fs.rmSync(f.base, { recursive: true, force: true }));
  fs.writeFileSync(path.join(f.base, 'outside.js'), '');
  assert.equal(repoRelative(f.real, path.join(f.base, 'outside.js')), '../outside.js');
  assert.equal(repoRelative(f.real, path.join(f.base, 'missing.js')), '../missing.js');
});
