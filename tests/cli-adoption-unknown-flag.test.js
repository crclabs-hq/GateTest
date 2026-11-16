'use strict';
/**
 * Adoption audit defect 2: a mistyped flag in CI (`--strcit`) must be a usage
 * error (exit 2) with the nearest suggestion, on every CI host, not only
 * where `CI` is set (Jenkins, TeamCity and Azure set no CI). On an interactive
 * run it stays a warning (a wrapper's stray token must not cost the scan).
 */
const { test } = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const { isCiEnvironment } = require('../src/core/ci-hosts');

const BIN = path.join(__dirname, '..', 'bin', 'gatetest.js');
const CLEAN = { PATH: process.env.PATH, GATETEST_NO_TELEMETRY: '1' };
const run = (extra) => spawnSync(process.execPath, [BIN, '--strcit', '--list'], { env: { ...CLEAN, ...extra }, encoding: 'utf8' });

test('isCiEnvironment: CI, host markers; not false/0/empty', () => {
  assert.equal(isCiEnvironment({ CI: 'true' }), true);
  assert.equal(isCiEnvironment({ JENKINS_URL: 'http://j' }), true);
  assert.equal(isCiEnvironment({ GITLAB_CI: 'true' }), true);
  assert.equal(isCiEnvironment({ CI: 'false' }), false);
  assert.equal(isCiEnvironment({ CI: '0' }), false);
  assert.equal(isCiEnvironment({}), false);
});

test('interactive run: unknown flag warns with a suggestion and continues (control)', () => {
  const r = run({});
  assert.equal(r.status, 0);
  assert.match(r.stderr, /Did you mean "--strict"/);
});

test('CI run (CI=1 and Jenkins-style marker): unknown flag exits 2 with the suggestion', () => {
  for (const env of [{ CI: '1' }, { JENKINS_URL: 'http://j' }, { GITHUB_ACTIONS: 'true' }]) {
    const r = run(env);
    assert.equal(r.status, 2, JSON.stringify(env));
    assert.match(r.stderr, /Did you mean "--strict"/);
  }
});
