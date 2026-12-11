'use strict';

const { describe, test, before, after } = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

// bin/gatetest.js runs at import time and exports nothing, so it is exercised
// as a subprocess.
const CLI = path.resolve(__dirname, '..', 'bin', 'gatetest.js');
const TIMEOUT_MS = 60000;

let projectDir;

function runCli(args) {
  return spawnSync('node', [CLI, ...args], {
    cwd: projectDir,
    encoding: 'utf8',
    timeout: TIMEOUT_MS - 5000,
  });
}

before(() => {
  projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gatetest-eu-readiness-'));
  fs.writeFileSync(
    path.join(projectDir, 'package.json'),
    JSON.stringify({ name: 'eu-readiness-fixture', version: '1.0.0', private: true })
  );
});

after(() => {
  fs.rmSync(projectDir, { recursive: true, force: true });
});

describe('gatetest eu-readiness', () => {
  test('is listed in --help and labelled as not legal advice', { timeout: TIMEOUT_MS }, () => {
    const result = runCli(['--help']);
    assert.strictEqual(result.status, 0);
    assert.ok(result.stdout.includes('gatetest eu-readiness [dir]'));
    assert.ok(result.stdout.includes('EU CRA + AI Act readiness signals (not legal advice)'));
  });

  test('runs against a directory argument and reports on both regulations', { timeout: TIMEOUT_MS }, () => {
    const result = runCli(['eu-readiness', projectDir]);
    const output = `${result.stdout}${result.stderr}`;
    assert.strictEqual(result.error, undefined);
    assert.strictEqual(result.signal, null);
    assert.ok(!output.includes('Cannot find module'));
    assert.ok(output.includes('CRA'));
    assert.ok(output.includes('AI Act'));
  });
});
