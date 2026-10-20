// Zero work is never a pass (Doctrine #1). Before 2026-10-19:
//   gatetest --module doesNotExist  -> [SKIP] ... GATE: PASSED, 0/0 checks, exit 0
//   gatetest --suite ful            -> silently ran `standard` (47 modules, not full's 89)
//   MCP scan_local modules:[typo]   -> same skip-and-pass through the runner
// and `gatetest --help` typed the full suite's size ("88-module") while the
// suite had 89. Each case below fails on the old code.
'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');

const { GateTest } = require('../src/index');
const { DEFAULT_CONFIG, GateTestConfig, unknownNameError } = require('../src/core/config');

const ROOT = path.resolve(__dirname, '..');
const CLI = path.join(ROOT, 'bin', 'gatetest.js');
const env = { ...process.env, GATETEST_NO_TELEMETRY: '1', GITHUB_ACTIONS: '', CI: '' };

function cli(...args) {
  return spawnSync(process.execPath, [CLI, ...args], { cwd: ROOT, env, encoding: 'utf8', timeout: 60000 });
}

test('getSuite: an unknown suite throws with the valid names; known names and smart still resolve', () => {
  const config = new GateTestConfig(ROOT);
  assert.throws(() => config.getSuite('ful'), (err) => {
    assert.strictEqual(err.code, 'GATETEST_UNKNOWN_NAME');
    assert.ok(err.valid.includes('full') && err.valid.includes('smart'));
    return true;
  });
  assert.throws(() => config.getSuite(undefined), { code: 'GATETEST_UNKNOWN_NAME' });
  assert.deepStrictEqual(config.getSuite('full'), DEFAULT_CONFIG.suites.full);
  assert.deepStrictEqual(config.getSuite('smart'), DEFAULT_CONFIG.suites.quick);
});

test('runModule rejects an unregistered module instead of passing over zero checks', async () => {
  const gt = new GateTest(ROOT, { silent: true }).init();
  await assert.rejects(() => gt.runModule('doesNotExist'), { code: 'GATETEST_UNKNOWN_NAME' });
});

test('the runner blocks the gate on an unregistered module name (the MCP modules:[...] path)', async () => {
  const gt = new GateTest(ROOT, { silent: true }).init();
  // A BLOCKED run sets process.exitCode (bin/gatetest-mcp.mjs preserves it
  // the same way); restore it so this file's own exit reflects its tests.
  const saved = process.exitCode;
  const summary = await gt._run(['doesNotExist']).finally(() => { process.exitCode = saved; });
  assert.strictEqual(summary.gateStatus, 'BLOCKED');
  assert.notStrictEqual(summary.gateStatus, 'PASSED');
});

test('CLI: unknown --module is a usage error (exit 2) with a suggestion, never GATE: PASSED', () => {
  const r = cli('--module', 'secret');
  assert.strictEqual(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stderr, /Unknown module "secret"\. Did you mean: secrets/);
  assert.doesNotMatch(r.stdout, /GATE: PASSED|You're good/);
});

test('CLI: unknown --suite is a usage error (exit 2) listing the suites, never a fallback to standard', () => {
  const r = cli('--suite', 'ful');
  assert.strictEqual(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stderr, /Unknown suite "ful"\. Valid suites: .*\bfull\b/);
  assert.doesNotMatch(r.stdout + r.stderr, /suite standard/);
});

test('unknownNameError suggests near names for long lists and lists short ones in full', () => {
  assert.match(unknownNameError('module', 'secret', ['secrets', 'security', 'syntax', ...'abcdefghijklm'.split('')]).message, /Did you mean: secrets/);
  assert.match(unknownNameError('suite', 'x', ['quick', 'full']).message, /Valid suites: quick, full/);
});

test('help text: the full suite size is generated, never typed', () => {
  const r = cli('--help');
  assert.strictEqual(r.status, 0);
  assert.match(r.stdout, new RegExp(`"full" is the ${DEFAULT_CONFIG.suites.full.length}-module engine`));
  const src = fs.readFileSync(CLI, 'utf8');
  const help = src.slice(src.indexOf('const HELP = `'), src.indexOf('`;', src.indexOf('const HELP = `')));
  assert.doesNotMatch(help, /\b\d{1,3}-module\b/, 'type the count as ${...}, from DEFAULT_CONFIG');
});
