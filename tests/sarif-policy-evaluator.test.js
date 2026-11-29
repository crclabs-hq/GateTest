'use strict';

const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { makeTempDir } = require('./helpers/tmp-dir');
const { generateAttestationKeypair } = require('../src/core/merge-attestation');
const { evaluateSarifPolicy, renderMarkdown, signSarifPolicyReport, verifySarifPolicyEnvelope } = require('../src/core/sarif-policy-evaluator');

const BIN = path.join(__dirname, '..', 'bin', 'gatetest-sarif-policy.js');
const temps = [];
afterEach(() => { for (const d of temps.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });
const tmpDir = () => { const d = makeTempDir('gt-sarif-pol-'); temps.push(d); return d; };
const makeSarif = (toolName, results, rules = []) => ({ version: '2.1.0', runs: [{ tool: { driver: { name: toolName, rules } }, results }] });
const makeFinding = (ruleId, uri, startLine, level = 'warning', suppressions = null) => ({ ruleId, level, message: { text: `Finding ${ruleId}` }, locations: [{ physicalLocation: { artifactLocation: { uri }, region: { startLine } } }], ...(suppressions ? { suppressions } : {}) });
const runCli = (args) => {
  try { return { status: 0, stdout: execFileSync(process.execPath, [BIN, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }), stderr: '' }; }
  catch (err) { return { status: err.status, stdout: String(err.stdout || ''), stderr: String(err.stderr || '') }; }
};

describe('sarif-policy-evaluator control pairs', () => {
  it('merges multi-tool SARIF 2.1.0, deduplicates deterministically, passes clean controls, and round-trips Ed25519 DSSE', () => {
    const dir = tmpDir();
    const kp = generateAttestationKeypair();
    const otherKp = generateAttestationKeypair();
    fs.writeFileSync(path.join(dir, 'scanner-a.sarif'), JSON.stringify(makeSarif('StaticAudit', [
      makeFinding('RULE-100', 'src/app.js', 12, 'warning'),
      makeFinding('RULE-200', 'src/db.js', 44, 'error', [{ kind: 'inSource', justification: 'Parameterized query verified by review' }]),
    ])));
    fs.writeFileSync(path.join(dir, 'scanner-b.sarif.json'), JSON.stringify(makeSarif('DepAudit', [makeFinding('RULE-100', 'src/app.js', 12, 'warning')])));
    const policy = { requiredTools: ['StaticAudit', 'DepAudit'], maxErrors: 0, maxWarnings: 2, bannedRuleIds: ['BANNED-999'] };
    const r1 = evaluateSarifPolicy(dir, { policy, evaluatedAt: '2026-11-28T00:00:00.000Z' });
    const r2 = evaluateSarifPolicy(dir, { policy, evaluatedAt: '2026-11-28T00:00:00.000Z' });
    assert.equal(r1.verdict, 'PASSED');
    assert.equal(r1.exitCode, 0);
    assert.deepEqual([r1.counts.rawResults, r1.counts.deduplicatedResults, r1.counts.duplicatesRemoved, r1.counts.suppressed, r1.counts.activeErrors], [3, 2, 1, 1, 0]);
    assert.equal(r1.evaluationDigestSha256, r2.evaluationDigestSha256);
    assert.equal(r1.mergedSarifSha256, r2.mergedSarifSha256);
    assert.equal(r1.mergedSarif.version, '2.1.0');
    assert.match(renderMarkdown(r1), /SARIF Policy Evaluation: PASSED/);

    const env = signSarifPolicyReport(r1, kp.privateKeyPem);
    const ok = verifySarifPolicyEnvelope(env, kp.publicKeyPem);
    assert.equal(ok.ok, true);
    assert.equal(ok.verdict, 'PASSED');
    assert.equal(verifySarifPolicyEnvelope(env, otherKp.publicKeyPem).ok, false);
    const tampered = { ...env, payload: Buffer.from(JSON.stringify({ ...ok.statement, predicate: { ...ok.statement.predicate, verdict: 'BLOCKED' } })).toString('base64') };
    assert.equal(verifySarifPolicyEnvelope(tampered, kp.publicKeyPem).ok, false);
  });

  it('enforces all five declarative policy rules with positive and control pairs', () => {
    const dir = tmpDir();
    fs.writeFileSync(path.join(dir, 'a.sarif'), JSON.stringify(makeSarif('StaticAudit', [
      makeFinding('SQL-001', 'src/query.js', 9, 'error'),
      makeFinding('SUP-002', 'src/auth.js', 20, 'warning', [{ kind: 'external', justification: '   ' }]),
      makeFinding('WARN-003', 'src/util.js', 5, 'warning'),
      makeFinding('WARN-004', 'src/util.js', 8, 'warning'),
    ])));
    const blocked = evaluateSarifPolicy(dir, { policy: { requiredTools: ['StaticAudit', 'SecretsAudit'], maxErrors: 0, maxWarnings: 1, bannedRuleIds: ['SQL-001'] } });
    assert.equal(blocked.verdict, 'BLOCKED');
    assert.equal(blocked.exitCode, 1);
    const ids = new Set(blocked.violations.map((v) => v.ruleId));
    for (const expected of ['sarif-required-tool-missing', 'sarif-unjustified-suppression', 'sarif-blocking-error-threshold', 'sarif-banned-rule-triggered', 'sarif-warning-threshold-exceeded']) {
      assert.ok(ids.has(expected), `missing ${expected}`);
    }

    const advDir = tmpDir();
    fs.writeFileSync(path.join(advDir, 'w.sarif'), JSON.stringify(makeSarif('StaticAudit', [makeFinding('WARN-1', 'src/a.js', 1, 'warning'), makeFinding('WARN-2', 'src/b.js', 2, 'warning')])));
    const adv = evaluateSarifPolicy(advDir, { policy: { requiredTools: ['StaticAudit'], maxErrors: 0, maxWarnings: 1 } });
    assert.equal(adv.verdict, 'ADVISORY');
    assert.equal(adv.exitCode, 0);
    assert.deepEqual(adv.violations.map((v) => v.ruleId), ['sarif-warning-threshold-exceeded']);
    assert.equal(evaluateSarifPolicy(advDir, { policy: { requiredTools: ['StaticAudit'], maxErrors: 0, maxWarnings: 2 } }).verdict, 'PASSED');
  });

  it('returns NOT CHECKED on empty dir, missing dir, malformed SARIF, and symlink escapes, while skipping walk-excludes', () => {
    const emptyDir = tmpDir();
    fs.mkdirSync(path.join(emptyDir, 'node_modules'), { recursive: true });
    fs.writeFileSync(path.join(emptyDir, 'node_modules', 'ignored.sarif'), JSON.stringify(makeSarif('Ignored', [])));
    assert.equal(evaluateSarifPolicy(emptyDir).verdict, 'NOT CHECKED');
    assert.equal(evaluateSarifPolicy(emptyDir).exitCode, 2);
    assert.equal(evaluateSarifPolicy(path.join(emptyDir, 'missing')).exitCode, 2);

    const badDir = tmpDir();
    fs.writeFileSync(path.join(badDir, 'bad.sarif'), JSON.stringify({ version: '2.0.0', runs: [] }));
    assert.equal(evaluateSarifPolicy(badDir).verdict, 'NOT CHECKED');

    const realDir = tmpDir();
    fs.writeFileSync(path.join(realDir, 'ok.sarif'), JSON.stringify(makeSarif('ToolA', [])));
    const symDir = path.join(tmpDir(), 'linked-dir');
    fs.symlinkSync(realDir, symDir);
    assert.equal(evaluateSarifPolicy(symDir).verdict, 'NOT CHECKED');

    const symFileDir = tmpDir();
    fs.symlinkSync(path.join(realDir, 'ok.sarif'), path.join(symFileDir, 'linked.sarif'));
    assert.equal(evaluateSarifPolicy(symFileDir).verdict, 'NOT CHECKED');
  });

  it('enforces CLI exit codes 0 / 1 / 2 and verifies signed envelopes offline', () => {
    const dir = tmpDir();
    const outDir = tmpDir();
    const kp = generateAttestationKeypair();
    const otherKp = generateAttestationKeypair();
    const [polPath, privPath, pubPath, wrongPubPath, outPath, mergedPath] = ['policy.json', 'priv.pem', 'pub.pem', 'wrong.pem', 'summary.json', 'merged.sarif'].map((f) => path.join(outDir, f));
    fs.writeFileSync(path.join(dir, 'ok.sarif'), JSON.stringify(makeSarif('StaticAudit', [makeFinding('INFO-1', 'src/x.js', 3, 'note')])));
    fs.writeFileSync(polPath, JSON.stringify({ requiredTools: ['StaticAudit'], maxErrors: 0 }));
    fs.writeFileSync(privPath, kp.privateKeyPem);
    fs.writeFileSync(pubPath, kp.publicKeyPem);
    fs.writeFileSync(wrongPubPath, otherKp.publicKeyPem);

    assert.equal(runCli(['--help']).status, 0);
    const ok = runCli(['--in-dir', dir, '--policy', polPath, '--merged-sarif', mergedPath, '--out', outPath, '--sign-key', privPath, '--json']);
    assert.equal(ok.status, 0, ok.stderr);
    assert.equal(JSON.parse(fs.readFileSync(mergedPath, 'utf8')).version, '2.1.0');
    assert.equal(runCli(['--verify-envelope', outPath, '--verify-pub', pubPath, '--json']).status, 0);
    assert.equal(runCli(['--verify-envelope', outPath, '--verify-pub', wrongPubPath, '--json']).status, 1);

    fs.writeFileSync(polPath, JSON.stringify({ requiredTools: ['MissingTool'], maxErrors: 0 }));
    assert.equal(runCli(['--in-dir', dir, '--policy', polPath, '--json']).status, 1);
    assert.equal(runCli(['--in-dir', tmpDir()]).status, 2);
    assert.equal(runCli(['--unknown-flag']).status, 2);
  });

  it('zero ingested runs is NOT CHECKED, not PASSED; merged output keeps one run per source tool', () => {
    const empty = tmpDir();
    fs.writeFileSync(path.join(empty, 'e.sarif'), JSON.stringify({ version: '2.1.0', runs: [] }));
    const r = evaluateSarifPolicy(empty);
    assert.equal(r.verdict, 'NOT CHECKED'); assert.equal(r.exitCode, 2);
    assert.equal(runCli(['--in-dir', empty]).status, 2);
    const dir = tmpDir();
    fs.writeFileSync(path.join(dir, 'a.sarif'), JSON.stringify(makeSarif('ToolA', [makeFinding('A1', 'src/a.js', 3), makeFinding('SHARED', 'src/s.js', 9)], [{ id: 'A1' }, { id: 'SHARED' }])));
    fs.writeFileSync(path.join(dir, 'b.sarif'), JSON.stringify(makeSarif('ToolB', [makeFinding('B1', 'src/b.js', 5), makeFinding('SHARED', 'src/s.js', 9)], [{ id: 'B1' }, { id: 'SHARED' }])));
    const ok = evaluateSarifPolicy(dir);
    assert.notEqual(ok.verdict, 'NOT CHECKED');
    const runs = ok.mergedSarif.runs;
    assert.deepEqual(runs.map((x) => x.tool.driver.name), ['ToolA', 'ToolB']);
    assert.deepEqual(runs[0].results.map((x) => x.ruleId).sort(), ['A1', 'SHARED']);
    assert.deepEqual(runs[1].results.map((x) => x.ruleId).sort(), ['B1', 'SHARED']);
    assert.equal(ok.counts.deduplicatedResults, 3);
  });
});
