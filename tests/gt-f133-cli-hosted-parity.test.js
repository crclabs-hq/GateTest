'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { GateTest } = require('../src');
const { HOSTED_UNSAFE_MODULES } = require('../src/core/hosted-mode');
const { orderForHosted } = require('../src/core/hosted-priority');
const { normalizeFindingsForParity, compareCliAndHosted } = require('../src/core/cli-hosted-parity');
const { runBenchmark, probeExternalTool } = require('../scripts/benchmark-wallclock');
const { makeTempDir } = require('./helpers/tmp-dir');

function buildParityFixture() {
  const dir = makeTempDir('gt-f133-parity-');
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'gt-f133-fixture', version: '1.0.0' }, null, 2));
  const fakeAwsKey = ['AK', 'IA', 'IOSFODNN7EXAMPLE'].join('');
  const fakeGhToken = ['ghp', '_', 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8'].join('');
  fs.writeFileSync(path.join(dir, 'src', 'config.js'), `module.exports = {\n  awsKey: '${fakeAwsKey}',\n  ghToken: '${fakeGhToken}',\n};\n`);
  fs.writeFileSync(
    path.join(dir, 'src', 'db.js'),
    'function getUser(db, req) {\n  const sql = "SELECT * FROM users WHERE id = " + req.params.id;\n  return db.query(sql);\n}\nmodule.exports = { getUser };\n',
  );
  fs.writeFileSync(path.join(dir, 'src', 'clean.js'), 'function add(a, b) {\n  return a + b;\n}\nmodule.exports = { add };\n');
  return dir;
}

describe('GT-F.133 CLI vs. Hosted Finding Identity Parity', () => {
  it('Control Pair 1 (Live End-to-End Parity): CLI and hosted runs produce identical finding identities at linter speed', async () => {
    const dir = buildParityFixture();
    const sharedModules = ['syntax', 'secrets', 'security', 'codeQuality'];

    const started = Date.now();
    const prevExitCode = process.exitCode;
    let cliReport;
    let hostedReport;
    try {
      cliReport = await new GateTest(dir, { hosted: false, quiet: true }).init().runModules(sharedModules, { suite: null });
      const hostedModules = orderForHosted(sharedModules.filter((m) => !HOSTED_UNSAFE_MODULES.includes(m)));
      hostedReport = await new GateTest(dir, { hosted: true, trust: 'untrusted', quiet: true }).init().runModules(hostedModules, { suite: null });
    } finally {
      process.exitCode = prevExitCode;
    }
    const elapsedMs = Date.now() - started;

    const parity = compareCliAndHosted(cliReport, hostedReport, { projectRoot: dir });
    assert.equal(parity.passed, true, `onlyInCli=${JSON.stringify(parity.onlyInCli)} onlyInHosted=${JSON.stringify(parity.onlyInHosted)}`);
    assert.ok(parity.matched.length >= 2, `expected >= 2 matched findings, got ${parity.matched.length}`);
    assert.deepEqual(parity.onlyInCli, []);
    assert.deepEqual(parity.onlyInHosted, []);
    assert.ok(parity.notCheckedInHosted.some((n) => n.ruleId === 'security:npm-audit:not-checked'), 'hosted npm-audit refusal must surface in notCheckedInHosted');
    assert.ok(parity.matched.every((f) => f.file !== 'src/clean.js'), 'clean neighbor file must produce zero findings');
    assert.ok(elapsedMs < 30_000, `expected linter-speed dual run (<30s), took ${elapsedMs}ms`);
  });

  it('Control Pair 2 (Planted Divergence): fails parity and lists exact onlyInCli / onlyInHosted identities', () => {
    const base = { module: 'security', name: 'sql-injection:src/db.js:3', file: 'src/db.js', line: 3, severity: 'error', blocking: true };
    const extraCli = { module: 'secrets', name: 'hardcoded-secret:src/config.js:2', file: 'src/config.js', line: 2, severity: 'error', blocking: true };
    const extraHosted = { module: 'codeQuality', name: 'eval-usage:src/db.js:5', file: 'src/db.js', line: 5, severity: 'warning', blocking: false };

    const cliDiverge = compareCliAndHosted({ findings: [base, extraCli] }, { findings: [base] });
    assert.equal(cliDiverge.passed, false);
    assert.equal(cliDiverge.matched.length, 1);
    assert.equal(cliDiverge.onlyInCli[0].key, 'secrets|hardcoded-secret|src/config.js|2');
    assert.deepEqual(cliDiverge.onlyInHosted, []);

    const hostedDiverge = compareCliAndHosted({ findings: [base] }, { findings: [base, extraHosted] });
    assert.equal(hostedDiverge.passed, false);
    assert.equal(hostedDiverge.onlyInHosted[0].key, 'codeQuality|eval-usage|src/db.js|5');
    assert.deepEqual(hostedDiverge.onlyInCli, []);
  });

  it('Control Pair 3 (Three-State Honesty): HOSTED_UNSAFE_MODULES findings record in notCheckedInHosted without silent drop', () => {
    const shared = { module: 'secrets', name: 'aws-key:src/config.js:2', file: 'src/config.js', line: 2, severity: 'error', blocking: true };
    const unsafe = { module: 'lint', name: 'no-unused-vars:src/db.js:1', file: 'src/db.js', line: 1, severity: 'warning', blocking: false };
    const cliAudit = { module: 'security', name: 'security:npm-audit:pkg', file: 'package.json', line: 0, severity: 'info', blocking: false };
    const hostedNotChecked = { module: 'security', name: 'security:npm-audit:not-checked', file: '', line: 0, severity: 'info', blocking: false };

    const parity = compareCliAndHosted({ findings: [shared, unsafe, cliAudit] }, { findings: [shared, hostedNotChecked] });
    assert.equal(parity.passed, true);
    assert.equal(parity.matched.length, 1);
    assert.deepEqual(parity.onlyInCli, []);
    assert.deepEqual(parity.onlyInHosted, []);
    assert.equal(parity.notCheckedInHosted.length, 3);
    assert.ok(parity.notCheckedInHosted.every((n) => n.status === 'NOT CHECKED'));
    assert.ok(parity.notCheckedInHosted.some((n) => n.module === 'lint'));
    assert.ok(parity.notCheckedInHosted.some((n) => n.ruleId === 'security:npm-audit:pkg'));

    const filtered = normalizeFindingsForParity({ findings: [shared, unsafe] }, { excludeModules: HOSTED_UNSAFE_MODULES });
    assert.equal(filtered.length, 1);
    assert.equal(filtered[0].module, 'secrets');
  });

  it('Control Pair 4 (Benchmark Metadata): records dated host metadata and honest NOT CHECKED for missing tools/repos', () => {
    const missingBin = probeExternalTool('gt-nonexistent-yardstick-binary-xyz');
    assert.equal(missingBin.status, 'NOT CHECKED');
    assert.equal(missingBin.reason, 'binary not installed');
    assert.equal(missingBin.binary, null);

    const bench = runBenchmark({
      repos: [path.join(makeTempDir('gt-f133-missing-'), 'absent-repo')],
      externalTools: ['gt-nonexistent-yardstick-binary-xyz'],
    });
    assert.match(bench.metadata.date, /^\d{4}-\d{2}-\d{2}T/);
    assert.ok(bench.metadata.gatetestVersion && bench.metadata.gatetestVersion !== 'unknown');
    assert.equal(bench.metadata.nodeVersion, process.version);
    assert.ok(typeof bench.metadata.cpuModel === 'string' && bench.metadata.cpuModel.length > 0);
    assert.ok(Number.isInteger(bench.metadata.cpuCores) && bench.metadata.cpuCores >= 1);
    assert.equal(bench.gatetest[0].status, 'NOT CHECKED');
    assert.equal(bench.externalYardsticks[0].status, 'NOT CHECKED');
    assert.equal(bench.externalYardsticks[0].reason, 'binary not installed');
  });
});
