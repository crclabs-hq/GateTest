'use strict';

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto'), fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { spawnSync } = require('node:child_process');
const { DR_BACKUP_PREDICATE_TYPE, auditDrBackupEvidence, toSarif, renderMarkdown, signDrVerificationReport, verifyDrVerificationEnvelope } = require('../src/core/dr-backup-verifier');

const CLI = path.resolve(__dirname, '../bin/gatetest-dr-audit.js'), NOW = '2026-11-28T10:00:00Z', tmpDirs = [];
const mkTmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-dr-backup-')); tmpDirs.push(d); return d; };
const writeJson = (root, rel, obj) => { const p = path.join(root, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, `${JSON.stringify(obj, null, 2)}\n`, 'utf8'); return p; };
const runCli = (args) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', timeout: 15000 });
const genKeypair = () => crypto.generateKeyPairSync('ed25519', { publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
after(() => { for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true }); });

const GOOD_POLICY = { encrypted: true, encryption: 'aes-256-gcm', verifyChecksum: true, offsiteCopy: true, sameHostAsPrimary: false, immutable: true, retentionDays: 90, targetRtoMinutes: 60, targetRpoMinutes: 15 };
const GOOD_DRILL = { executedAt: '2026-11-10T08:00:00Z', outcome: 'passed', restoredVerified: true, measuredRtoMinutes: 35, measuredRpoMinutes: 10 };

describe('dr-backup-verifier: control pairs for all 5 rollback-honesty rules', () => {
  it('quiet control: encrypted off-site immutable policy + fresh passing drill within SLA -> PASSED', () => {
    const dir = mkTmp();
    writeJson(dir, 'ops/backup-policy.json', GOOD_POLICY);
    writeJson(dir, 'ops/restore-drill-2026-11.json', GOOD_DRILL);
    const report = auditDrBackupEvidence({ dir, now: NOW });
    assert.equal(report.verdict, 'PASSED');
    assert.deepEqual(report.findings, []);
    assert.equal(report.artifacts.length, 2);
    assert.match(report.digest, /^[0-9a-f]{64}$/);
    assert.equal(auditDrBackupEvidence({ dir, now: NOW }).digest, report.digest);
  });

  it('rule 1 (unencrypted-or-unverified-backup): BLOCKED on encryption none, verifyChecksum false, sameHostAsPrimary', () => {
    const dir = mkTmp();
    writeJson(dir, 'backup-policy.json', { ...GOOD_POLICY, encrypted: false, encryption: 'none', verifyChecksum: false, sameHostAsPrimary: true });
    writeJson(dir, 'dr-drill-latest.json', GOOD_DRILL);
    const report = auditDrBackupEvidence({ dir, now: NOW });
    assert.equal(report.verdict, 'BLOCKED');
    const [hit] = report.findings.filter((f) => f.ruleId === 'rollback-honesty:unencrypted-or-unverified-backup');
    assert.ok(hit && /encryption/i.test(hit.message) && /checksum/i.test(hit.message) && /off-site/i.test(hit.message));
  });

  it('rule 2 (failed-or-missing-restore-drill): BLOCKED on failed/unverified drill or policy with zero drills', () => {
    const missingDir = mkTmp(), failedDir = mkTmp();
    writeJson(missingDir, 'dr-policy.json', GOOD_POLICY);
    const missingRep = auditDrBackupEvidence({ dir: missingDir, now: NOW });
    assert.equal(missingRep.verdict, 'BLOCKED');
    assert.equal(missingRep.findings.filter((f) => f.ruleId === 'rollback-honesty:failed-or-missing-restore-drill').length, 1);
    writeJson(failedDir, 'backup-policy.json', GOOD_POLICY);
    writeJson(failedDir, 'restore-drill-01.json', { ...GOOD_DRILL, outcome: 'failed', restoredVerified: false });
    const failedRep = auditDrBackupEvidence({ dir: failedDir, now: NOW });
    assert.equal(failedRep.verdict, 'BLOCKED');
    assert.equal(failedRep.findings.filter((f) => f.ruleId === 'rollback-honesty:failed-or-missing-restore-drill').length, 1);
  });

  it('rule 3 (stale-restore-drill): BLOCKED when latest passing drill > 90d; quiet within window', () => {
    const dir = mkTmp();
    writeJson(dir, 'backup-policy.json', GOOD_POLICY);
    writeJson(dir, 'dr-drill-old.json', { ...GOOD_DRILL, executedAt: '2026-07-01T00:00:00Z' });
    const staleRep = auditDrBackupEvidence({ dir, now: NOW });
    assert.equal(staleRep.verdict, 'BLOCKED');
    assert.equal(staleRep.findings.filter((f) => f.ruleId === 'rollback-honesty:stale-restore-drill').length, 1);
    assert.equal(auditDrBackupEvidence({ dir, now: NOW, maxDrillAgeDays: 180 }).verdict, 'PASSED');
  });

  it('rule 4 (rto-or-rpo-sla-breach): BLOCKED when measured RTO or RPO exceeds policy target', () => {
    const dir = mkTmp();
    writeJson(dir, 'backup-policy.json', GOOD_POLICY);
    writeJson(dir, 'restore-drill-slow.json', { ...GOOD_DRILL, measuredRtoMinutes: 95, measuredRpoMinutes: 25 });
    const report = auditDrBackupEvidence({ dir, now: NOW });
    assert.equal(report.verdict, 'BLOCKED');
    const [hit] = report.findings.filter((f) => f.ruleId === 'rollback-honesty:rto-or-rpo-sla-breach');
    assert.ok(hit && /RTO 95m > target 60m/.test(hit.message) && /RPO 25m > target 15m/.test(hit.message));
  });

  it('rule 5 (missing-backup-immutability-lock): ADVISORY when immutable omitted or retentionDays < 30', () => {
    const dir = mkTmp();
    writeJson(dir, 'backup-policy.json', { ...GOOD_POLICY, immutable: false, retentionDays: 14 });
    writeJson(dir, 'restore-drill-ok.json', GOOD_DRILL);
    const report = auditDrBackupEvidence({ dir, now: NOW });
    assert.equal(report.verdict, 'ADVISORY');
    assert.equal(report.findings.length, 1);
    assert.equal(report.findings[0].ruleId, 'rollback-honesty:missing-backup-immutability-lock');
  });
});

describe('dr-backup-verifier: honesty, SARIF 2.1.0, Ed25519 DSSE & CLI exit codes', () => {
  it('returns NOT CHECKED for empty dir, missing dir, and symlinked policy file', () => {
    const empty = mkTmp(), symDir = mkTmp();
    assert.equal(auditDrBackupEvidence({ dir: empty, now: NOW }).verdict, 'NOT CHECKED');
    assert.equal(auditDrBackupEvidence({ dir: path.join(empty, 'missing'), now: NOW }).verdict, 'NOT CHECKED');
    fs.symlinkSync(writeJson(mkTmp(), 'real-policy.json', GOOD_POLICY), path.join(symDir, 'backup-policy.json'));
    const symRep = auditDrBackupEvidence({ dir: symDir, now: NOW });
    assert.equal(symRep.verdict, 'NOT CHECKED');
    assert.equal(symRep.notChecked[0].code, 'SYMLINK_REJECTED');
  });

  it('emits SARIF 2.1.0, Markdown, and Ed25519 DSSE sign/verify with tamper & wrong-key rejection', () => {
    const dir = mkTmp();
    writeJson(dir, 'backup-policy.json', GOOD_POLICY);
    writeJson(dir, 'restore-drill-ok.json', GOOD_DRILL);
    const report = auditDrBackupEvidence({ dir, now: NOW }), sarif = toSarif(report);
    assert.equal(sarif.version, '2.1.0');
    assert.equal(sarif.runs[0].tool.driver.rules.length, 5);
    assert.match(renderMarkdown(report), /Verdict.*`PASSED`/);
    const { publicKey, privateKey } = genKeypair();
    const env = signDrVerificationReport(report, privateKey), verified = verifyDrVerificationEnvelope(env, publicKey);
    assert.ok(verified.ok && verified.verdict === 'PASSED' && verified.statement.predicateType === DR_BACKUP_PREDICATE_TYPE);
    assert.equal(verifyDrVerificationEnvelope({ ...env, payload: Buffer.from('{"tampered":true}').toString('base64') }, publicKey).ok, false);
    assert.equal(verifyDrVerificationEnvelope(env, genKeypair().publicKey).ok, false);
  });

  it('CLI exits 0 (PASSED/ADVISORY/verified), 1 (BLOCKED/tampered), and 2 (NOT CHECKED/symlink/invalid args)', () => {
    const dir = mkTmp(), outDir = mkTmp(), { publicKey, privateKey } = genKeypair();
    const privPath = path.join(outDir, 'priv.pem'), pubPath = path.join(outDir, 'pub.pem');
    fs.writeFileSync(privPath, privateKey); fs.writeFileSync(pubPath, publicKey);
    const envPath = path.join(outDir, 'dr.dsse.json'), sarifPath = path.join(outDir, 'dr.sarif.json');
    assert.equal(runCli(['--dir', dir, '--now', NOW]).status, 2);
    assert.equal(runCli(['--bogus']).status, 2);
    const symFile = path.join(outDir, 'sym-policy.json');
    const advPol = writeJson(outDir, 'backup-policy.json', { ...GOOD_POLICY, immutable: false }), advDrill = writeJson(outDir, 'dr-drill.json', GOOD_DRILL);
    fs.symlinkSync(advPol, symFile);
    assert.equal(runCli(['--file', symFile, '--now', NOW]).status, 2);
    assert.equal(runCli(['--file', advPol, '--file', advDrill, '--now', NOW]).status, 0);
    writeJson(dir, 'backup-policy.json', GOOD_POLICY); writeJson(dir, 'restore-drill-nov.json', GOOD_DRILL);
    const okRun = runCli(['--dir', dir, '--now', NOW, '--sign-key', privPath, '--out', envPath, '--sarif', sarifPath, '--json']);
    assert.ok(okRun.status === 0 && JSON.parse(okRun.stdout).verdict === 'PASSED' && JSON.parse(fs.readFileSync(sarifPath, 'utf8')).version === '2.1.0');
    assert.equal(runCli(['--verify', envPath, '--pubkey', pubPath, '--json']).status, 0);
    const envObj = JSON.parse(fs.readFileSync(envPath, 'utf8'));
    envObj.signatures[0].sig = Buffer.alloc(64, 9).toString('base64');
    fs.writeFileSync(envPath, JSON.stringify(envObj));
    assert.equal(runCli(['--verify', envPath, '--pubkey', pubPath]).status, 1);
    writeJson(dir, 'backup-policy.json', { ...GOOD_POLICY, encrypted: false });
    assert.equal(runCli(['--dir', dir, '--now', NOW]).status, 1);
  });
});
