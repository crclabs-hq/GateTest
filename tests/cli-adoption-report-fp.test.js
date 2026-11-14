'use strict';
/**
 * Adoption audit defect 4: `report-fp` printed a GitHub issue URL on a
 * repository that answers 404. It points at the site's public support page,
 * built from src/core/site-url.js, and prints the fields to submit.
 */
const { test } = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const { siteUrl } = require('../src/core/site-url');

const BIN = path.join(__dirname, '..', 'bin', 'gatetest.js');
const run = (...a) => spawnSync(process.execPath, [BIN, 'report-fp', ...a], { env: { PATH: process.env.PATH, GATETEST_NO_TELEMETRY: '1' }, encoding: 'utf8' });

test('report-fp points at the public support page, never github.com', () => {
  const r = run('secrets:apiKey', '--reason', 'placeholder');
  assert.strictEqual(r.status, 0, r.stderr);
  assert.ok(r.stdout.includes(siteUrl('/support')), r.stdout);
  assert.doesNotMatch(r.stdout, /github\.com/);
  assert.match(r.stdout, /Finding:\s+secrets:apiKey/);
});

test('report-fp --json carries the support URL and the fields', () => {
  const j = JSON.parse(run('secrets:apiKey', '--reason', 'x', '--json').stdout);
  assert.ok(j.url.startsWith(siteUrl('/support')));
  assert.strictEqual(j.ruleId, 'secrets:apiKey');
});
