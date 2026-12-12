'use strict';
// GT-C.15 — a hostile repo's symlinked .gatetest dir / log file must not redirect the mute log write.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { makeTempDir } = require('./helpers/tmp-dir');
const { load } = require('../src/core/ignore-file');
const { recordMutes, LOG_DIR } = require('../src/core/mute-audit');
const { CHAIN_FILE } = require('../src/core/pentest-audit-chain');

const LINE = 'secrets:apiKey@vendor/** until=2027-01-31 reason="vendored, see #42"';
const NOW = Date.UTC(2026, 11, 1);
function repo() {
  const root = makeTempDir('mute-sym-');
  fs.writeFileSync(path.join(root, '.gatetestignore'), `${LINE}\n`);
  return root;
}
const run = (root) => recordMutes(load(root, [], { now: NOW }), root, { now: NOW });
const files = (d) => fs.readdirSync(d);

describe('gt-c15 mute audit symlink guard', () => {
  it('control: a normal directory is written', () => {
    const root = repo();
    const r = run(root);
    assert.equal(r.ok, true);
    assert.ok(fs.existsSync(path.join(root, LOG_DIR, CHAIN_FILE)));
  });

  it('control: a project root reached through a symlink still works', () => {
    const root = repo();
    const alias = `${makeTempDir('mute-alias-')}/link`;
    fs.symlinkSync(root, alias);
    assert.equal(run(alias).ok, true);
    assert.ok(fs.existsSync(path.join(root, LOG_DIR, CHAIN_FILE)));
  });

  it('refuses a symlinked .gatetest directory and writes nothing outside', () => {
    const root = repo();
    const outside = makeTempDir('mute-out-');
    fs.symlinkSync(outside, path.join(root, '.gatetest'));
    const r = run(root);
    assert.equal(r.ok, false);
    assert.match(r.error, /symlink.*NOT written/);
    assert.deepEqual(files(outside), []);
  });

  it('refuses a symlinked mute-audit directory', () => {
    const root = repo();
    const outside = makeTempDir('mute-out-');
    fs.mkdirSync(path.join(root, '.gatetest'));
    fs.symlinkSync(outside, path.join(root, LOG_DIR));
    const r = run(root);
    assert.equal(r.ok, false);
    assert.match(r.error, /NOT written/);
    assert.deepEqual(files(outside), []);
  });

  it('refuses a symlinked log file and leaves its target untouched', () => {
    const root = repo();
    const outside = makeTempDir('mute-out-');
    const target = path.join(outside, 'victim.txt');
    fs.writeFileSync(target, 'keep');
    fs.mkdirSync(path.join(root, LOG_DIR), { recursive: true });
    fs.symlinkSync(target, path.join(root, LOG_DIR, CHAIN_FILE));
    const r = run(root);
    assert.equal(r.ok, false);
    assert.match(r.error, /symlink.*NOT written/);
    assert.equal(fs.readFileSync(target, 'utf8'), 'keep');
  });
});
