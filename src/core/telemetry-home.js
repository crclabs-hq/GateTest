'use strict';
/**
 * Where the flywheel's local telemetry lives — one definition for every
 * writer and every reader (fix-telemetry, session-telemetry, the playback
 * engine's fix-events, the stdio MCP server's tool log, the pattern-miner).
 *
 * Why it exists (measured 2026-10-25): the nightly trainer on the Gluecron
 * runner reported `totally-novel-rule` 532 attempts, `rule-A` 95,
 * `novel-rule-x` 95, `no-such-rule` 95, `test-rule-key` 95 as its top rule
 * keys. Those are test fixtures (tests/try-fix.test.js,
 * tests/flywheel-playback-engine.test.js). The test suite runs on the same
 * runner account as the trainer, and every test that exercised a fix path
 * appended to ~/.gatetest/telemetry/fix-attempts.jsonl: the store the
 * trainer reads. One run of those test files writes 84 records; 1596 = 84 × 19.
 *
 * Resolution, first match wins:
 *   1. GATETEST_TELEMETRY_DIR: an explicit directory (scripts/run-tests.js
 *      sets a fresh one per test file and removes it afterwards).
 *   2. Inside a test process (`node --test` stamps NODE_TEST_CONTEXT on
 *      every test process and anything it spawns that keeps the env): a
 *      directory under the OS temp dir, never the account's home.
 *   3. Otherwise ~/.gatetest, the production store.
 */

const os = require('os');
const path = require('path');

/**
 * The test-process fallback directory's name: per user, so two accounts on
 * one machine (a shared /tmp) never write into each other's directory, and
 * one account cannot pre-create another's (review of PR 7018).
 */
function testDirName() {
  let who = null;
  if (typeof process.getuid === 'function') who = String(process.getuid());
  else {
    try { who = os.userInfo().username; } catch { /* error-ok — no passwd entry; fall back below */ }
  }
  return `gatetest-test-telemetry-${String(who || 'unknown').replace(/[^A-Za-z0-9_.-]/g, '_')}`;
}

function telemetryDir(env = process.env) {
  const explicit = env && typeof env.GATETEST_TELEMETRY_DIR === 'string' ? env.GATETEST_TELEMETRY_DIR.trim() : '';
  if (explicit) return path.resolve(explicit);
  if (env && env.NODE_TEST_CONTEXT) return path.join(os.tmpdir(), testDirName(), '.gatetest');
  return path.join(os.homedir(), '.gatetest');
}

module.exports = { telemetryDir, testDirName };
