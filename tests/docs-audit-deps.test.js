'use strict';
// =============================================================================
// docs-audit-deps — the docs audit's one parser is installed to the repo
// lockfile's own hashes (review of PR 7176: a bare `npm install js-yaml@x`
// checks only the registry's packument and leaves argparse floating).
// Pure: no network; the `npm ci` refusal of a wrong hash was measured by hand
// and is recorded in the PR.
// =============================================================================

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { lockClosure, prefixFiles, main } = require('../scripts/ops/docs-audit-deps');

const ROOT = path.resolve(__dirname, '..');
const realLock = JSON.parse(fs.readFileSync(path.join(ROOT, 'package-lock.json'), 'utf8'));

describe('docs-audit-deps: a lockfile holding only the closure, copied from ours', () => {
  it('js-yaml brings argparse, each with the version, resolved URL and integrity from package-lock.json', () => {
    const { packages } = lockClosure(realLock, ['js-yaml']);
    assert.deepEqual(Object.keys(packages).sort(), ['node_modules/argparse', 'node_modules/js-yaml']);
    for (const [key, entry] of Object.entries(packages)) {
      const ours = realLock.packages[key];
      assert.equal(entry.version, ours.version);
      assert.equal(entry.resolved, ours.resolved);
      assert.equal(entry.integrity, ours.integrity);
      assert.equal(entry.dev, undefined, 'a dev flag would make npm ci skip it in a prod-style prefix');
    }
  });

  it('the prefix lockfile pins the root dependency to the exact locked version', () => {
    const { pkg, lock } = prefixFiles(realLock, ['js-yaml']);
    const v = realLock.packages['node_modules/js-yaml'].version;
    assert.deepEqual(pkg.dependencies, { 'js-yaml': v });
    assert.deepEqual(lock.packages[''].dependencies, { 'js-yaml': v });
    assert.equal(lock.lockfileVersion, 3);
  });

  it('control: a package, or a dependency of one, without an integrity entry is reported missing, never installed loose', () => {
    const lock = { packages: { 'node_modules/a': { version: '1.0.0', integrity: 'sha512-x', dependencies: { b: '^1' } }, 'node_modules/b': { version: '1.0.0' } } };
    assert.deepEqual(lockClosure(lock, ['a']), { missing: 'b' });
    assert.deepEqual(lockClosure(lock, ['nope']), { missing: 'nope' });
  });

  it('main writes both files, and says NOT CHECKED (exit 2) for an unknown package', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'docs-audit-deps-'));
    try {
      assert.equal(main([dir, 'js-yaml']), 0);
      const written = JSON.parse(fs.readFileSync(path.join(dir, 'package-lock.json'), 'utf8'));
      assert.ok(written.packages['node_modules/js-yaml'].integrity.startsWith('sha512-'));
      assert.equal(main([path.join(dir, 'x'), 'no-such-package-in-our-lock']), 2);
      assert.equal(main([]), 2);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
