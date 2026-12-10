'use strict';

const { describe, test, expect, beforeAll, afterAll } = require('bun:test');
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

beforeAll(() => {
  projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gatetest-eu-readiness-'));
  fs.writeFileSync(
    path.join(projectDir, 'package.json'),
    JSON.stringify({ name: 'eu-readiness-fixture', version: '1.0.0', private: true })
  );
});

afterAll(() => {
  fs.rmSync(projectDir, { recursive: true, force: true });
});

describe('gatetest eu-readiness', () => {
  test('is listed in --help and labelled as not legal advice', () => {
    const result = runCli(['--help']);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('gatetest eu-readiness [dir]');
    expect(result.stdout).toContain('EU CRA + AI Act readiness signals (not legal advice)');
  }, TIMEOUT_MS);

  test('runs against a directory argument and reports on both regulations', () => {
    const result = runCli(['eu-readiness', projectDir]);
    const output = `${result.stdout}${result.stderr}`;

    expect(result.error).toBeUndefined();
    expect(result.signal).toBeNull();
    expect(output).not.toContain('Cannot find module');
    expect(output).toContain('CRA');
    expect(output).toContain('AI Act');
  }, TIMEOUT_MS);
});
