'use strict';
/**
 * Test runs must never write into the telemetry store the nightly trainer
 * reads (~/.gatetest/...). Measured 2026-10-25: the trainer's top rule keys
 * were test fixtures (`totally-novel-rule` 532, `rule-A` 95, ...), because
 * the suite and the trainer share the runner account's home directory.
 *
 * Each case runs a writer in a child process whose HOME is a temp dir, so
 * a write to the production location is visible (and harmless).
 */
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { makeTempDir } = require('./helpers/tmp-dir');
const { testDirName } = require('../src/core/telemetry-home');

const ROOT = path.join(__dirname, '..');

const WRITERS = {
  'fix-attempts': {
    code: `require(${JSON.stringify(path.join(ROOT, 'src/core/fix-telemetry.js'))}).recordFixAttempt({ layer: 'ast', success: true, issueRuleKey: 'totally-novel-rule' });`,
    rel: path.join('telemetry', 'fix-attempts.jsonl'),
  },
  'session-fixes': {
    code: `require(${JSON.stringify(path.join(ROOT, 'src/core/session-telemetry.js'))}).recordSessionFix({ commitSha: 'a'.repeat(40), subject: 'fix(x): y', module: 'x' });`,
    rel: 'session-fixes.jsonl',
  },
  'fix-events': {
    code: `require(${JSON.stringify(path.join(ROOT, 'src/core/flywheel-playback-engine.js'))}).recordFixEvent({ ruleKey: 'rule-A', module: 'modA', fileExt: '.js', success: true });`,
    rel: path.join('telemetry', 'fix-events.jsonl'),
  },
};

function runWriter(code, extraEnv) {
  const home = makeTempDir('gt-tel-home-');
  const tmp = makeTempDir('gt-tel-tmp-');
  const env = { ...process.env, HOME: home, USERPROFILE: home, TMPDIR: tmp, TMP: tmp, TEMP: tmp };
  delete env.GATETEST_TELEMETRY_DIR;
  delete env.NODE_TEST_CONTEXT;
  Object.assign(env, extraEnv);
  const r = spawnSync(process.execPath, ['-e', code], { env, encoding: 'utf8', timeout: 60_000 });
  assert.strictEqual(r.status, 0, `writer exited ${r.status}: ${r.stderr}`);
  return { home, tmp };
}

for (const [name, w] of Object.entries(WRITERS)) {
  test(`${name}: a write from inside a test process stays out of ~/.gatetest`, () => {
    const { home, tmp } = runWriter(w.code, { NODE_TEST_CONTEXT: 'child-v8' });
    assert.ok(!fs.existsSync(path.join(home, '.gatetest', w.rel)),
      `${name} was written into the home store the trainer reads`);
    assert.ok(fs.existsSync(path.join(tmp, testDirName(), '.gatetest', w.rel)),
      `${name} should land in the test process's per-user temp telemetry dir`);
  });

  test(`${name}: GATETEST_TELEMETRY_DIR wins over everything`, () => {
    const dir = makeTempDir('gt-tel-explicit-');
    const { home } = runWriter(w.code, { NODE_TEST_CONTEXT: 'child-v8', GATETEST_TELEMETRY_DIR: dir });
    assert.ok(fs.existsSync(path.join(dir, w.rel)));
    assert.ok(!fs.existsSync(path.join(home, '.gatetest', w.rel)));
  });

  test(`${name}: outside a test process the production store is unchanged (~/.gatetest)`, () => {
    const { home } = runWriter(w.code, {});
    assert.ok(fs.existsSync(path.join(home, '.gatetest', w.rel)),
      `${name} should still be recorded in ~/.gatetest in production`);
  });
}

test('the stdio MCP server resolves its tool log through the same telemetry dir', () => {
  const src = fs.readFileSync(path.join(ROOT, 'bin', 'gatetest-mcp.mjs'), 'utf8');
  assert.match(src, /telemetryDir\(\)/, 'bin/gatetest-mcp.mjs must use telemetryDir() for mcp-telemetry.jsonl');
  assert.doesNotMatch(src, /os\.homedir\(\),\s*'\.gatetest',\s*'mcp-telemetry\.jsonl'/);
});

test('scripts/run-tests.js gives every test file its own GATETEST_TELEMETRY_DIR', () => {
  const src = fs.readFileSync(path.join(ROOT, 'scripts', 'run-tests.js'), 'utf8');
  assert.match(src, /env\.GATETEST_TELEMETRY_DIR\s*=/);
});

test('the test-process fallback dir is per user, not one shared name', () => {
  const name = testDirName();
  assert.notStrictEqual(name, 'gatetest-test-telemetry');
  if (typeof process.getuid === 'function') assert.strictEqual(name, `gatetest-test-telemetry-${process.getuid()}`);
});
