'use strict';

// =============================================================================
// A ROLLUP IS NEVER STRONGER THAN ITS STRONGEST CONSTITUENT
// =============================================================================
// `security:sql-injection-scan` and `security:secrets-scan` are pathless
// counts. Measured on the real-world corpus (verdicts on main a4056b18,
// 2026-10-24):
//
//   prisma  security:sql-injection-scan  "Found 7 potential SQL injection
//           pattern(s)" BLOCKED — six of the seven were test-file hits at
//           confidence 0.6 (wouldBlock false). The rollup inherited neither
//           severity nor confidence: no file, so it scored 1.0 as an error.
//   django  security:secrets-scan  17 of 18 constituents were test-file
//           WARNINGS; the rollup stayed an error and took confidence 1.0
//           from the one blocking finding.
//
// UPDATE 2026-10-31: a rollup is also a NOTE (`rollup: true`, filed as info by the
// runner), so it never blocks in addition to the findings it counts.
// The rule: the rollup takes severity and confidence from ONE constituent —
// the strongest by severity, then confidence — so it blocks exactly when a
// constituent blocks. The positive controls are the half that matters.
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

describe('security:sql-injection-scan — inherits from its strongest constituent', () => {
  it('does not block when every constituent is a soft test-file hit (prisma, verdict #93)', async () => {
    const r = await scan({ 'test/utils/src/db.js': SQLI, 'test/integration/q.test.js': SQLI });
    assert.strictEqual(r.sql.length, 2);
    assert.ok(r.sql.every((c) => !isBlockingCheck(c)), 'constituents are soft');
    assert.strictEqual(r.sqlRollup.passed, false, 'the rollup still reports the count');
    assert.ok(!isBlockingCheck(r.sqlRollup), `rollup blocked: ${r.sqlRollup.severity} @ ${r.sqlRollup.confidence}`);
    assert.strictEqual(r.sqlRollup.confidence, Math.max(...r.sql.map((c) => c.confidence)));
  });

  it('POSITIVE CONTROL: one confident constituent among soft ones still blocks the rollup', async () => {
    const r = await scan({ 'src/db.js': SQLI, 'test/utils/src/db.js': SQLI });
    const strong = r.sql.find((c) => c.file === 'src/db.js');
    assert.ok(strong && isBlockingCheck(strong), 'the src finding blocks');
    assert.strictEqual(isBlockingCheck(r.sqlRollup), false, 'the rollup is a note: the src finding is the one blocking unit');
    assert.strictEqual(r.sqlRollup.severity, 'info');
    assert.strictEqual(r.sqlRollup.confidence, strong.confidence);
  });

  it('POSITIVE CONTROL: a single application-code injection blocks per-file and rolled up', async () => {
    const r = await scan({ 'lib/users.js': SQLI });
    assert.strictEqual(r.sql.length, 1);
    assert.ok(isBlockingCheck(r.sql[0]));
    assert.strictEqual(isBlockingCheck(r.sqlRollup), false, 'one defect is one blocking unit, not two');
  });
});

describe('security:secrets-scan — inherits severity as well as confidence', () => {
  it('is a warning when every constituent is a warning (django, verdict #91)', async () => {
    const r = await scan({ 'tests/auth/test_tokens.js': PASSWORD });
    assert.strictEqual(r.secrets.length, 1);
    assert.strictEqual(r.secrets[0].severity, 'warning');
    assert.strictEqual(r.secretsRollup.passed, false, 'the rollup still reports the count');
    assert.strictEqual(r.secretsRollup.severity, 'info');
    assert.ok(!isBlockingCheck(r.secretsRollup));
  });

  it('POSITIVE CONTROL: one real secret in application code keeps the rollup an error that blocks', async () => {
    const r = await scan({ 'tests/auth/test_tokens.js': PASSWORD, 'src/config.js': PASSWORD });
    const strong = r.secrets.find((c) => c.file === 'src/config.js');
    assert.ok(strong && isBlockingCheck(strong));
    assert.strictEqual(r.secretsRollup.severity, 'info');
    assert.strictEqual(r.secretsRollup.confidence, strong.confidence);
    assert.strictEqual(isBlockingCheck(r.secretsRollup), false, 'one defect is one blocking unit, not two');
  });
});

describe('_strongestLiveConstituent — one constituent, never a max of each field', () => {
  const sec = new SecurityModule();
  const checks = (list) => ({ checks: list.map((c, i) => ({ name: `security:secret:f.js:${i + 1}`, passed: false, ...c })) });

  it('an error at 0.6 beside a warning at 1.0 is an error at 0.6 — it does not block', () => {
    const s = sec._strongestLiveConstituent(checks([
      { severity: 'error', confidence: 0.6 },
      { severity: 'warning', confidence: 1 },
    ]), 'security:secret:');
    assert.deepStrictEqual(s, { severity: 'error', confidence: 0.6 });
    assert.ok(!isBlockingCheck({ passed: false, ...s }));
  });

  it('warnings only, however confident, give a warning', () => {
    const s = sec._strongestLiveConstituent(checks([{ severity: 'warning', confidence: 0.95 }]), 'security:secret:');
    assert.deepStrictEqual(s, { severity: 'warning', confidence: 0.95 });
    assert.ok(!isBlockingCheck({ passed: false, ...s }));
  });

  it('POSITIVE CONTROL: the most confident error wins among errors', () => {
    const s = sec._strongestLiveConstituent(checks([
      { severity: 'error', confidence: 0.6 },
      { severity: 'error', confidence: 0.9 },
      { severity: 'warning', confidence: 1 },
    ]), 'security:secret:');
    assert.deepStrictEqual(s, { severity: 'error', confidence: 0.9 });
    assert.ok(isBlockingCheck({ passed: false, ...s }));
  });

  it('a suppressed constituent does not lend its strength', () => {
    const s = sec._strongestLiveConstituent(checks([
      { severity: 'error', confidence: 1, suppressed: true },
      { severity: 'warning', confidence: 0.6 },
    ]), 'security:secret:');
    assert.deepStrictEqual(s, { severity: 'warning', confidence: 0.6 });
  });

  it('none live: null, and a stub result with no checks array: null', () => {
    assert.strictEqual(sec._strongestLiveConstituent({ checks: [] }, 'security:secret:'), null);
    assert.strictEqual(sec._strongestLiveConstituent({}, 'security:secret:'), null);
  });
});
