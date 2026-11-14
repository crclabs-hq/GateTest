'use strict';
/**
 * `gatetest --init` never overwrites a config, in every starting state:
 *   empty dir            -> creates .gatetest.json
 *   .gatetest.json       -> bytes preserved
 *   legacy only          -> legacy file left alone and NO .gatetest.json is
 *                           written (the loader still reads the legacy file;
 *                           writing a root file would silently change which
 *                           config wins)
 *   both                 -> neither changed
 *   read-only directory  -> non-zero exit and a clear message
 */
const { test } = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { makeTempDir } = require('./helpers/tmp-dir');

const BIN = path.join(__dirname, '..', 'bin', 'gatetest.js');
const init = (dir) => spawnSync(process.execPath, [BIN, '--project', dir, '--init'], {
  env: { PATH: process.env.PATH, GATETEST_NO_TELEMETRY: '1', TMPDIR: process.env.TMPDIR },
  encoding: 'utf8',
});
const MINE = '{"modules":{"security":{"severity":"warn"}}}\n';
const LEGACY = '{"thresholds":{"legacy":true}}\n';

test('empty directory: creates .gatetest.json', () => {
  const dir = makeTempDir('gt-init-empty-');
  const r = init(dir);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.ok(fs.existsSync(path.join(dir, '.gatetest.json')));
  assert.match(r.stdout, /\.gatetest\.json/);
});

test('existing .gatetest.json: bytes preserved', () => {
  const dir = makeTempDir('gt-init-root-');
  fs.writeFileSync(path.join(dir, '.gatetest.json'), MINE);
  assert.strictEqual(init(dir).status, 0);
  assert.strictEqual(fs.readFileSync(path.join(dir, '.gatetest.json'), 'utf8'), MINE);
});

test('legacy .gatetest/config.json only: left alone, no .gatetest.json written', () => {
  const dir = makeTempDir('gt-init-legacy-');
  fs.mkdirSync(path.join(dir, '.gatetest'));
  fs.writeFileSync(path.join(dir, '.gatetest', 'config.json'), LEGACY);
  const r = init(dir);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(fs.readFileSync(path.join(dir, '.gatetest', 'config.json'), 'utf8'), LEGACY);
  assert.ok(!fs.existsSync(path.join(dir, '.gatetest.json')));
  assert.match(r.stdout, /config\.json/);
});

test('both present: neither changed', () => {
  const dir = makeTempDir('gt-init-both-');
  fs.mkdirSync(path.join(dir, '.gatetest'));
  fs.writeFileSync(path.join(dir, '.gatetest', 'config.json'), LEGACY);
  fs.writeFileSync(path.join(dir, '.gatetest.json'), MINE);
  assert.strictEqual(init(dir).status, 0);
  assert.strictEqual(fs.readFileSync(path.join(dir, '.gatetest', 'config.json'), 'utf8'), LEGACY);
  assert.strictEqual(fs.readFileSync(path.join(dir, '.gatetest.json'), 'utf8'), MINE);
});

test('read-only directory: non-zero exit with a clear message, nothing created', (t) => {
  if (typeof process.getuid === 'function' && process.getuid() === 0) return t.skip('root ignores directory permissions');
  const dir = makeTempDir('gt-init-ro-');
  fs.chmodSync(dir, 0o555);
  try {
    const r = init(dir);
    assert.notStrictEqual(r.status, 0);
    assert.match(r.stderr, /--init could not write to/);
    assert.deepStrictEqual(fs.readdirSync(dir), []);
  } finally {
    fs.chmodSync(dir, 0o755);
  }
});
