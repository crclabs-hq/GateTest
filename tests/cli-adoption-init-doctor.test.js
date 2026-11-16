'use strict';
/**
 * Adoption audit defects 3 and 6, with the real CLI on temp directories.
 *   3. --init writes the config the loader reads (.gatetest.json); --doctor
 *      says "no config file" when there is none and names the file it read.
 *   6. A missing optional prerequisite (the AI key) never fails the doctor and
 *      no retired host appears in its hints.
 */
const { test } = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { makeTempDir } = require('./helpers/tmp-dir');

const BIN = path.join(__dirname, '..', 'bin', 'gatetest.js');
const ENV = { PATH: process.env.PATH, GATETEST_NO_TELEMETRY: '1', TMPDIR: process.env.TMPDIR };
const cli = (dir, ...args) => spawnSync(process.execPath, [BIN, '--project', dir, ...args], { env: ENV, encoding: 'utf8' });

test('--doctor: no config file is said plainly; a missing AI key is optional and exits 0', () => {
  const dir = makeTempDir('gt-doctor-');
  const r = cli(dir, '--doctor', '--doctor-quick');
  assert.strictEqual(r.status, 0, r.stdout.slice(-400));
  assert.match(r.stdout, /no config file found/);
  assert.doesNotMatch(r.stdout, /every key is recognised/);
  assert.match(r.stdout, /ANTHROPIC_API_KEY is not set.*\[optional\]/);
  assert.doesNotMatch(r.stdout + r.stderr, /vercel/i);
});

test('--init writes .gatetest.json; the doctor then reads that file', () => {
  const dir = makeTempDir('gt-init-');
  assert.strictEqual(cli(dir, '--init').status, 0);
  assert.ok(fs.existsSync(path.join(dir, '.gatetest.json')), '.gatetest.json scaffolded');
  assert.ok(!fs.existsSync(path.join(dir, '.gatetest', 'config.json')), 'no second config location');
  const r = cli(dir, '--doctor', '--doctor-quick');
  assert.match(r.stdout, /\.gatetest\.json: every key is recognised/);
  assert.strictEqual(cli(dir, '--init').status, 0, 'idempotent');
});

test('control: a required prerequisite still fails the doctor (unparseable config)', () => {
  const dir = makeTempDir('gt-doctor-bad-');
  fs.writeFileSync(path.join(dir, '.gatetest.json'), '{ nope');
  const r = cli(dir, '--doctor', '--doctor-quick');
  assert.strictEqual(r.status, 1);
  assert.match(r.stdout, /could not be parsed/);
});
