'use strict';
/**
 * Adoption audit defect 5, with the real CLI:
 *   - verify-report on a missing file says "file not found" even with no key;
 *   - a signing key under 16 characters warns at scan time (the report is
 *     unsigned) and `verify-report --key <short>` says the key is too short;
 *   - control: a 16+ character key signs and verifies, with no warning.
 */
const { test } = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { makeTempDir } = require('./helpers/tmp-dir');

const BIN = path.join(__dirname, '..', 'bin', 'gatetest.js');
const BASE = { PATH: process.env.PATH, GATETEST_NO_TELEMETRY: '1', TMPDIR: process.env.TMPDIR };
const cli = (env, ...args) => spawnSync(process.execPath, [BIN, ...args], { env: { ...BASE, ...env }, encoding: 'utf8' });

function scan(key) {
  const dir = makeTempDir('gt-vr-');
  fs.writeFileSync(path.join(dir, 'a.js'), 'const a = 1;\n');
  const r = cli({ GATETEST_REPORT_SIGNING_KEY: key }, '--project', dir, '--module', 'security');
  const report = path.join(dir, '.gatetest', 'reports', 'gatetest-report-latest.json');
  return { r, report };
}

test('verify-report: a missing file is "file not found", checked before the key', () => {
  const r = cli({}, 'verify-report', path.join(makeTempDir('gt-vr-'), 'nope.json'));
  assert.strictEqual(r.status, 2);
  assert.match(r.stderr, /file not found/);
  assert.doesNotMatch(r.stderr, /no key/);
});

test('short signing key: warns at scan time, report is unsigned, verify-report names the minimum', () => {
  const { r, report } = scan('short');
  assert.match(r.stderr, /too short.*minimum is 16/);
  assert.match(r.stderr, /UNSIGNED/);
  assert.ok(fs.existsSync(report), 'report written');
  assert.strictEqual(JSON.parse(fs.readFileSync(report, 'utf8')).signature.signature, null);
  const v = cli({}, 'verify-report', report, '--key', 'short');
  assert.strictEqual(v.status, 2);
  assert.match(v.stderr, /too short.*minimum is 16/);
});

test('control: a 16+ character key signs, verifies, and warns about nothing', () => {
  const key = 'a-long-enough-signing-key';
  const { r, report } = scan(key);
  assert.doesNotMatch(r.stderr, /too short/);
  const v = cli({}, 'verify-report', report, '--key', key);
  assert.strictEqual(v.status, 0, v.stdout + v.stderr);
  assert.match(v.stdout, /^VERIFIED/);
});
