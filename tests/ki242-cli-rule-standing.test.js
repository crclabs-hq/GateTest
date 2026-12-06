'use strict';

// =============================================================================
// KI 242 (GT-S.12 / GT-F.133) — ADR-021 Stage 2 CLI rule-standing enforcement.
//
// Plain CLI (`bin/gatetest.js`) enforces `rule-standing.json` by default,
// matching hosted scans:
//   - Positive controls: proven rules (`python:eval`, `dockerfile:no-user`,
//     `ci-security:branch-pin`) still block locally (exit 1, BLOCKED).
//   - Negative controls: unproven rules (`hardcodedUrl`), field-demoted rules
//     (`demoted: true`), and below-0.80 rules do not block locally (exit 0,
//     advisory warning or not-checked effect).
//   - Opt-out controls: `--no-enforce-standing` and `GATETEST_ENFORCE_STANDING=0`
//     disable standing loudly (never silent).
//   - Fail-closed controls: missing or corrupt `rule-standing.json` fails
//     closed (`NOT_CHECKED`, exit 3), never silently `PASSED`.
// =============================================================================

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { makeTempDir } = require('./helpers/tmp-dir');

const ROOT = path.join(__dirname, '..');
const BIN = path.join(ROOT, 'bin', 'gatetest.js');

function runCli(args, envExtra = {}) {
  const env = { ...process.env, GATETEST_NO_TELEMETRY: '1', NO_COLOR: '1' };
  delete env.GATETEST_ENFORCE_STANDING;
  delete env.GATETEST_STANDING_LEDGER;
  Object.assign(env, envExtra);
  const r = spawnSync(process.execPath, [BIN, ...args], {
    cwd: ROOT,
    env,
    encoding: 'utf8',
    timeout: 45000,
  });
  return { status: r.status, stdout: String(r.stdout || ''), stderr: String(r.stderr || '') };
}

function writeFiles(files) {
  const dir = makeTempDir('gt-ki242-');
  for (const [rel, body] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, body);
  }
  return dir;
}

function readJsonReport(cliResult) {
  const envelope = JSON.parse(cliResult.stdout.trim());
  const report = JSON.parse(fs.readFileSync(envelope.report, 'utf8'));
  return { envelope, report };
}

function writeLedger(rules) {
  const dir = makeTempDir('gt-ki242-ledger-');
  const file = path.join(dir, 'rule-standing.json');
  fs.writeFileSync(file, JSON.stringify({ schemaVersion: 1, counts: {}, rules }));
  return file;
}

describe('KI 242: plain CLI enforces Doctrine 16 rule standing by default (ADR-021 Stage 2)', () => {
  it('positive control: proven rules (python:eval, tls-security:js-strict-ssl, ci-security:branch-pin) still block locally without flags', () => {
    const pyDir = writeFiles({ 'app.py': 'def run(x):\n    return eval(x)\n' }); // gluecron:allow-static-scan — fixture string
    const pyRep = makeTempDir('gt-ki242-py-');
    const pyRes = runCli(['--project', pyDir, '--report-dir', pyRep, '--module', 'python', '--json']);
    assert.equal(pyRes.status, 1, `proven python:eval must block:\n${pyRes.stdout}\n${pyRes.stderr}`);
    const { envelope: pyEnv, report: pyDoc } = readJsonReport(pyRes);
    assert.equal(pyEnv.passed, false);
    assert.equal(pyEnv.gateStatus, 'BLOCKED');
    assert.equal(pyDoc.summary.standing.enforced, true);
    assert.equal(pyDoc.provenance.ruleStanding.enforcement, 'enforced');

    const tlsDir = writeFiles({ 'src/tls.js': 'const request = require("request");\nmodule.exports = request({ url: "https://example.com", strictSSL: false });\n' });
    const tlsRep = makeTempDir('gt-ki242-tls-');
    const tlsRes = runCli(['--project', tlsDir, '--report-dir', tlsRep, '--module', 'tlsSecurity', '--json']);
    assert.equal(tlsRes.status, 1, `proven tls-security:js-strict-ssl must block:\n${tlsRes.stdout}\n${tlsRes.stderr}`);
    const { envelope: tlsEnv, report: tlsDoc } = readJsonReport(tlsRes);
    assert.equal(tlsEnv.gateStatus, 'BLOCKED');
    assert.equal(tlsDoc.summary.standing.enforced, true);

    const ciDir = writeFiles({
      '.github/workflows/build.yml': 'name: Build\non: push\npermissions:\n  contents: read\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@main\n',
    });
    const ciRep = makeTempDir('gt-ki242-ci-');
    const ciRes = runCli(['--project', ciDir, '--report-dir', ciRep, '--module', 'ciSecurity', '--json']);
    assert.equal(ciRes.status, 1, `proven ci-security:branch-pin must block:\n${ciRes.stdout}\n${ciRes.stderr}`);
    const { envelope: ciEnv, report: ciDoc } = readJsonReport(ciRes);
    assert.equal(ciEnv.gateStatus, 'BLOCKED');
    assert.equal(ciDoc.summary.standing.enforced, true);
  });

  it('negative control: unproven rule (hardcodedUrl) does NOT block locally by default; --no-enforce-standing restores raw error blocking loudly', () => {
    const dir = writeFiles({ 'src/api.js': "export const API = 'http://localhost:3000/api';\n" });
    const rep = makeTempDir('gt-ki242-url-');

    const plain = runCli(['--project', dir, '--report-dir', rep, '--module', 'hardcodedUrl', '--json']);
    assert.equal(plain.status, 0, `unproven rule must not block on plain CLI:\n${plain.stdout}\n${plain.stderr}`);
    const { envelope: plainEnv, report: plainDoc } = readJsonReport(plain);
    assert.equal(plainEnv.passed, true);
    assert.equal(plainEnv.gateStatus, 'PASSED');
    assert.equal(plainEnv.counts.blocking, 0);
    assert.ok(plainEnv.counts.warnings >= 1, 'unproven finding remains visible as advisory warning');
    assert.equal(plainDoc.summary.standing.enforced, true);
    assert.ok(plainDoc.summary.standing.notBlockingWarning >= 1);

    const optOut = runCli(['--project', dir, '--report-dir', rep, '--module', 'hardcodedUrl', '--no-enforce-standing']);
    assert.equal(optOut.status, 1, 'explicit --no-enforce-standing opts out of standing');
    assert.match(optOut.stdout, /Rule standing: NOT enforced/);

    const envOff = runCli(
      ['--project', dir, '--report-dir', rep, '--module', 'hardcodedUrl', '--json'],
      { GATETEST_ENFORCE_STANDING: '0' },
    );
    assert.equal(envOff.status, 1, 'GATETEST_ENFORCE_STANDING=0 opts out of standing');
  });

  it('control pair: a field-demoted rule does NOT block locally, while the same rule without demotion STILL blocks', () => {
    const dir = writeFiles({ 'app.py': 'def run(x):\n    return eval(x)\n' }); // gluecron:allow-static-scan — fixture string
    const rep = makeTempDir('gt-ki242-demote-');

    const demotedLedger = writeLedger([{ ruleId: 'python:eval', module: 'python', tp: 100, fp: 0, controlPairs: 1, demoted: true }]);
    const demotedRes = runCli(
      ['--project', dir, '--report-dir', rep, '--module', 'python', '--json'],
      { GATETEST_STANDING_LEDGER: demotedLedger },
    );
    assert.equal(demotedRes.status, 0, `demoted rule must not block locally:\n${demotedRes.stdout}\n${demotedRes.stderr}`);
    const { envelope: dEnv, report: dDoc } = readJsonReport(demotedRes);
    assert.equal(dEnv.gateStatus, 'PASSED');
    assert.equal(dEnv.counts.blocking, 0);
    assert.ok(dDoc.summary.standing.notBlockingWarning >= 1);

    const standingLedger = writeLedger([{ ruleId: 'python:eval', module: 'python', tp: 100, fp: 0, controlPairs: 1, demoted: false }]);
    const standingRes = runCli(
      ['--project', dir, '--report-dir', rep, '--module', 'python', '--json'],
      { GATETEST_STANDING_LEDGER: standingLedger },
    );
    assert.equal(standingRes.status, 1, `proven rule without demotion must block locally:\n${standingRes.stdout}\n${standingRes.stderr}`);
    const { envelope: sEnv } = readJsonReport(standingRes);
    assert.equal(sEnv.gateStatus, 'BLOCKED');
    assert.ok(sEnv.counts.blocking >= 1);
  });

  it('below-0.80 precision rule is reported as not-checked and does not block locally', () => {
    const dir = writeFiles({
      '.github/workflows/build.yml': 'name: Build\non: push\npermissions:\n  contents: read\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@main\n',
    });
    const rep = makeTempDir('gt-ki242-poor-');
    const poorLedger = writeLedger([{ ruleId: 'ci-security:branch-pin', module: 'ciSecurity', tp: 10, fp: 30, controlPairs: 1 }]);
    const res = runCli(
      ['--project', dir, '--report-dir', rep, '--module', 'ciSecurity', '--json'],
      { GATETEST_STANDING_LEDGER: poorLedger },
    );
    assert.equal(res.status, 0, `below-0.80 rule must not block:\n${res.stdout}\n${res.stderr}`);
    const { envelope, report } = readJsonReport(res);
    assert.equal(envelope.counts.blocking, 0);
    assert.ok(report.summary.standing.notChecked >= 1);
  });

  it('fail-closed control: missing or corrupt rule-standing.json exits NOT_CHECKED (3), never prints --budget, and never leaks file bytes', () => {
    const cleanDir = writeFiles({ 'src/clean.py': 'def add(a, b):\n    return a + b\n' });
    const rep = makeTempDir('gt-ki242-bad-ledger-');

    const missingPath = path.join(makeTempDir('gt-ki242-absent-'), 'missing-standing.json');
    const missingRes = runCli(
      ['--project', cleanDir, '--report-dir', rep, '--module', 'python', '--json'],
      { GATETEST_STANDING_LEDGER: missingPath },
    );
    assert.equal(missingRes.status, 3, `missing ledger must exit 3 (NOT_CHECKED), got ${missingRes.status}:\n${missingRes.stdout}`);
    const { envelope: mEnv, report: mDoc } = readJsonReport(missingRes);
    assert.equal(mEnv.gateStatus, 'NOT_CHECKED');
    assert.equal(mEnv.passed, false);
    assert.equal(mDoc.summary.standing.ledgerStatus, 'not-checked');
    assert.equal(mDoc.provenance.ruleStanding.status, 'not checked');

    const sentinel = 'TOP_SECRET_LEAK_MARKER_999';
    const corruptFile = path.join(makeTempDir('gt-ki242-corrupt-'), 'corrupt.json');
    fs.writeFileSync(corruptFile, `${sentinel} not valid json!!!`);
    const corruptRes = runCli(
      ['--project', cleanDir, '--report-dir', rep, '--module', 'python'],
      { GATETEST_STANDING_LEDGER: corruptFile },
    );
    assert.equal(corruptRes.status, 3, `corrupt ledger must exit 3 (NOT_CHECKED), got ${corruptRes.status}:\n${corruptRes.stdout}`);
    assert.match(corruptRes.stdout, /NOT CHECKED/);
    assert.match(corruptRes.stdout, /invalid JSON/);
    assert.match(corruptRes.stdout, /restore rule-standing\.json/);
    assert.doesNotMatch(corruptRes.stdout, /--budget/, 'missing/corrupt ledger must never blame --budget');
    assert.ok(!corruptRes.stdout.includes(sentinel) && !corruptRes.stderr.includes(sentinel), 'corrupt ledger must never leak leading file bytes');

    const strictRes = runCli(
      ['--project', cleanDir, '--report-dir', rep, '--module', 'python', '--strict'],
      { GATETEST_STANDING_LEDGER: corruptFile },
    );
    assert.equal(strictRes.status, 2, '--strict turns NOT_CHECKED into usage error (exit 2)');
    assert.match(strictRes.stderr, /rule-standing ledger unavailable \(invalid JSON\)/);
    assert.doesNotMatch(strictRes.stderr, /--budget/);
  });

  it('security control: hosted mode ignores GATETEST_STANDING_LEDGER while local mode honours it', () => {
    const standing = require('../src/core/rule-standing');
    const prev = process.env.GATETEST_STANDING_LEDGER;
    const missing = path.join(makeTempDir('gt-ki242-hosted-env-'), 'nonexistent.json');
    process.env.GATETEST_STANDING_LEDGER = missing;
    try {
      standing._resetCache();
      const hostedLoaded = standing.loadLedger(undefined, { hosted: true });
      assert.equal(hostedLoaded.status, 'ok', 'hosted mode must ignore GATETEST_STANDING_LEDGER and load committed ledger');
      const localLoaded = standing.loadLedger(undefined, { hosted: false });
      assert.equal(localLoaded.status, 'not-checked', 'local mode honours GATETEST_STANDING_LEDGER');
      assert.equal(localLoaded.reason, 'rule-standing ledger unavailable (ENOENT)');
    } finally {
      if (prev === undefined) delete process.env.GATETEST_STANDING_LEDGER;
      else process.env.GATETEST_STANDING_LEDGER = prev;
      standing._resetCache();
    }
  });
});
