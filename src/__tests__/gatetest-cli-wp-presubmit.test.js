const { describe, test, expect, beforeAll, afterAll } = require('bun:test');
const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

// bin/gatetest.js runs at import time and exports nothing, so it is tested as a process.
const CLI = path.resolve(__dirname, '../../bin/gatetest.js');
const TIMEOUT_MS = 30000;

let workDir;

function runCli(args) {
  return spawnSync('node', [CLI, ...args], {
    cwd: workDir,
    encoding: 'utf8',
    timeout: TIMEOUT_MS,
    env: { ...process.env, NO_COLOR: '1' },
  });
}

beforeAll(() => {
  workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gatetest-cli-'));
});

afterAll(() => {
  fs.rmSync(workDir, { recursive: true, force: true });
});

describe('gatetest --help', () => {
  test('lists the wp-presubmit command with its target and verdicts', () => {
    const result = runCli(['--help']);

    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(/gatetest wp-presubmit <dir\|zip>/);
    expect(result.stdout).toContain('WordPress.org pre-submit check');
    expect(result.stdout).toContain('PASSED/BLOCKED/ADVISORY/NOT CHECKED');
  }, TIMEOUT_MS);
});

describe('gatetest wp-presubmit', () => {
  test('does not exit successfully for a target that does not exist', () => {
    const missing = path.join(workDir, 'no-such-plugin');

    const result = runCli(['wp-presubmit', missing]);

    expect(result.error).toBeUndefined();
    expect(typeof result.status).toBe('number');
    expect(result.status).not.toBe(0);
    expect(fs.existsSync(missing)).toBe(false);
  }, TIMEOUT_MS);
});

describe('gatetest usage errors', () => {
  test('rejects a missing --project directory without creating it', () => {
    const missing = path.join(workDir, 'no-such-project');

    const result = runCli(['--project', missing]);

    expect(result.status).toBe(2);
    expect(result.stderr).toContain('[GateTest] Error:');
    expect(result.stderr).toContain('Nothing was scanned.');
    expect(fs.existsSync(missing)).toBe(false);
  }, TIMEOUT_MS);

  test('fails and names an unknown --module', () => {
    const result = runCli(['--module', 'definitelyNotAModule', '--project', workDir]);

    expect(result.error).toBeUndefined();
    expect(result.status).not.toBe(0);
    expect(result.stdout + result.stderr).toContain('definitelyNotAModule');
  }, TIMEOUT_MS);
});
