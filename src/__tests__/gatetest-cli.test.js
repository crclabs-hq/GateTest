'use strict';

// CLI tests for bin/gatetest.js. The file runs at import time and exports
// nothing, so it is exercised as a subprocess.
//
// NOT COVERED: the signed evidence bundle and its offline verify (GT-C.18).
// That code was in the truncated part of the source these tests were written
// from, so its command names, flags and exit codes were not known. These tests
// cover only the CLI's help text and usage errors, and do not stand in for
// tests of the new feature.

const { describe, test, expect, beforeEach, afterEach } = require('bun:test');
const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const CLI = path.resolve(__dirname, '../../bin/gatetest.js');
const TIMEOUT_MS = 60000;

let workDir;

function runCli(args) {
  // Drop GateTest, AI and CI-host credentials so a developer's or runner's
  // environment cannot change the outcome or cause an outbound call.
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) => !/^(GATETEST_|ANTHROPIC_|GITHUB_|GH_|GLUECRON_|MERJAX_)/.test(key) // retired-ok: compatibility env prefix
    )
  );
  const result = spawnSync('node', [CLI, ...args], {
    cwd: workDir,
    env,
    encoding: 'utf8',
    timeout: 45000,
  });
  if (result.error) throw result.error;
  return {
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
    output: result.stdout + result.stderr,
  };
}

beforeEach(() => {
  workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gatetest-cli-'));
});

afterEach(() => {
  fs.rmSync(workDir, { recursive: true, force: true });
});

describe('gatetest --help', () => {
  test('exits 0 and prints the usage text', () => {
    const { status, output } = runCli(['--help']);

    expect(status).toBe(0);
    expect(output).toContain('GateTest - Advanced QA Gate System');
    expect(output).toContain('gatetest verify-report <file>');
    expect(output).toContain('--report-only-until <YYYY-MM-DD>');
  }, TIMEOUT_MS);
});

describe('gatetest usage errors', () => {
  test('a missing --project directory exits 2 and is not created', () => {
    const missing = path.join(workDir, 'does-not-exist');

    const { status, stderr } = runCli(['--project', missing]);

    expect(status).toBe(2);
    expect(stderr).toContain('[GateTest] Error:');
    expect(stderr).toContain('Nothing was scanned.');
    expect(fs.existsSync(missing)).toBe(false);
  }, TIMEOUT_MS);

  test('an unknown --module name exits 2 and names it', () => {
    const { status, output } = runCli(['--project', workDir, '--module', 'noSuchModuleXyz']);

    expect(status).toBe(2);
    expect(output).toContain('noSuchModuleXyz');
  }, TIMEOUT_MS);

  test('an unknown --suite name exits 2 and names it', () => {
    const { status, output } = runCli(['--project', workDir, '--suite', 'noSuchSuiteXyz']);

    expect(status).toBe(2);
    expect(output).toContain('noSuchSuiteXyz');
  }, TIMEOUT_MS);

  test('an invalid --report-only-until date exits 2', () => {
    const { status } = runCli(['--project', workDir, '--report-only-until', 'not-a-date']);

    expect(status).toBe(2);
  }, TIMEOUT_MS);
});
