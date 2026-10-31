'use strict';

// =============================================================================
// A ROLLUP IS A NOTE: THE PER-FILE FINDINGS ARE THE BLOCKING UNITS
// =============================================================================
// `security:sql-injection-scan` and `security:secrets-scan` are pathless
// counts of per-file findings that already count on their own. Until
// 2026-10-31 a rollup inherited its strongest constituent's severity, so it
// blocked IN ADDITION to the findings it summarised: a scan of a large
// TypeScript repo blocked on 6 SQL injections plus an extra "Found 6
// potential SQL injection pattern(s)", and 2 secrets plus an extra "Found 2
// potential secret(s)". One defect, two blocking units.
//
// The rule: a failing rollup carries `rollup: true`, the runner files it as an
// info note, and it never adds a blocker. Whether the gate blocks is decided
// by the per-file findings alone (the positive controls are the half that
// matters).
// =============================================================================

const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const SecurityModule = require('../src/modules/security');
const { TestResult } = require('../src/core/runner');
const { isBlockingCheck } = require('../src/core/confidence');

const SQLI = [
  'function find(db, id) {',
  '  return db.query("SELECT * FROM users WHERE id = " + id);',
  '}',
  'module.exports = { find };',
  '',
].join('\n');
// An identifier-keyed secret: a warning under a test path, an error elsewhere.
// Assembled at run time so no credential-shaped literal sits in this file.
const PASSWORD = `const password = "${['Zq8vLw3n', 'Rt5yKp2x'].join('')}";\n`;

async function scan(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-rollup-strength-'));
  try {
    fs.writeFileSync(path.join(root, 'package.json'), '{"name":"t","version":"1.0.0"}\n');
    for (const [rel, body] of Object.entries(files)) {
      const abs = path.join(root, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, body);
    }
    const result = new TestResult('security', { projectRoot: root });
    result.start();
    await new SecurityModule().run(result, { projectRoot: root });
    const failing = (prefix) => result.checks.filter((c) => !c.passed && c.name.startsWith(prefix));
    return {
      sql: failing('security:sql-injection:'),
      sqlRollup: result.checks.find((c) => c.name === 'security:sql-injection-scan'),
      secrets: failing('security:secret:'),
      secretsRollup: result.checks.find((c) => c.name === 'security:secrets-scan'),
    };
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

describe('security:sql-injection-scan — a note, never a second blocker', () => {
  it('soft test-file hits: nothing blocks, the rollup still reports the count', async () => {
    const r = await scan({ 'test/utils/src/db.js': SQLI, 'test/integration/q.test.js': SQLI });
    assert.strictEqual(r.sql.length, 2);
    assert.ok(r.sql.every((c) => !isBlockingCheck(c)), 'constituents are soft');
    assert.strictEqual(r.sqlRollup.passed, false, 'the rollup still reports the count');
    assert.ok(!isBlockingCheck(r.sqlRollup));
  });

  it('POSITIVE CONTROL: one src injection is ONE blocking unit, not two', async () => {
    const r = await scan({ 'src/db.js': SQLI, 'test/utils/src/db.js': SQLI });
    const strong = r.sql.find((c) => c.file === 'src/db.js');
    assert.ok(strong && isBlockingCheck(strong), 'the src finding blocks');
    assert.strictEqual(r.sqlRollup.rollup, true);
    assert.strictEqual(r.sqlRollup.severity, 'info');
    assert.ok(!isBlockingCheck(r.sqlRollup), 'the rollup is not an extra blocker');
    const blocking = [...r.sql, r.sqlRollup].filter((c) => isBlockingCheck(c));
    assert.strictEqual(blocking.length, 1);
  });
});

describe('security:secrets-scan — a note, never a second blocker', () => {
  it('warning-only constituents: nothing blocks, the rollup still reports the count', async () => {
    const r = await scan({ 'tests/auth/test_tokens.js': PASSWORD });
    assert.strictEqual(r.secrets.length, 1);
    assert.strictEqual(r.secrets[0].severity, 'warning');
    assert.strictEqual(r.secretsRollup.passed, false, 'the rollup still reports the count');
    assert.ok(!isBlockingCheck(r.secretsRollup));
  });

  it('POSITIVE CONTROL: one real secret in application code is ONE blocking unit, not two', async () => {
    const r = await scan({ 'tests/auth/test_tokens.js': PASSWORD, 'src/config.js': PASSWORD });
    const strong = r.secrets.find((c) => c.file === 'src/config.js');
    assert.ok(strong && isBlockingCheck(strong));
    assert.strictEqual(r.secretsRollup.rollup, true);
    assert.ok(!isBlockingCheck(r.secretsRollup));
    const blocking = [...r.secrets, r.secretsRollup].filter((c) => isBlockingCheck(c));
    assert.strictEqual(blocking.length, 1);
  });
});

describe('TestResult — a failing rollup check is a note whatever severity it asks for', () => {
  it('rollup: true forces info and does not block; the same check without the flag still blocks', () => {
    const result = new TestResult('t', {});
    result.start();
    result.addCheck('x:rollup', false, { rollup: true, severity: 'error', message: 'Found 3' });
    result.addCheck('x:plain', false, { severity: 'error', message: 'Found 3' });
    assert.strictEqual(result.checks[0].severity, 'info');
    assert.deepStrictEqual(result.blockingErrorChecks.map((c) => c.name), ['x:plain']);
  });
});
