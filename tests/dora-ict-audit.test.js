'use strict';

const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { makeTempDir } = require('./helpers/tmp-dir');
const { generateAttestationKeypair } = require('../src/core/merge-attestation');
const { auditDoraResilience, signDoraEnvelope, verifyDoraEnvelope } = require('../src/core/dora-ict-audit');

const BIN = path.join(__dirname, '..', 'bin', 'gatetest-dora-audit.js');
const NOW = '2026-11-28T12:00:00Z';
const temps = [];
afterEach(() => { for (const d of temps.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });
const tmpDir = () => { const d = makeTempDir('gt-dora-'); temps.push(d); return d; };

function compliantManifest(overrides = {}) {
  return {
    services: [{ name: 'core-settlement', criticality: 'critical', rtoMinutes: 60, rpoMinutes: 15 }, { name: 'reporting-portal', criticality: 'important', rtoMinutes: 720, rpoMinutes: 120 }],
    lastResilienceTestAt: '2026-09-15T08:00:00Z',
    incidentReporting: { initialNotificationHours: 4, intermediateReportHours: 72, finalReportDays: 30 },
    thirdPartyProviders: [{ name: 'sovereign-cloud-eu', criticality: 'critical', exitStrategyDocumented: true, contractualAuditRights: true }, { name: 'status-page-vendor', criticality: 'standard', exitStrategyDocumented: false, contractualAuditRights: false }],
    auditLog: { retentionDays: 730 },
    ...overrides,
  };
}

function writeJson(dir, rel, obj) {
  const full = path.join(dir, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, JSON.stringify(obj, null, 2));
  return full;
}

function runCli(args) {
  try { return { status: 0, stdout: execFileSync(process.execPath, [BIN, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }), stderr: '' }; }
  catch (err) { return { status: err.status, stdout: String(err.stdout || ''), stderr: String(err.stderr || '') }; }
}

describe('dora-ict-audit control pairs', () => {
  it('passes compliant dora.json (0 findings), discovers docs/dora.json, and ignores excluded dirs', () => {
    const dir = tmpDir(); const docsDir = tmpDir();
    writeJson(dir, 'dora.json', compliantManifest());
    writeJson(dir, 'node_modules/dora.json', { services: [{ name: 'ignored', criticality: 'critical', rtoMinutes: 9999 }] });
    const r1 = auditDoraResilience(dir, { now: NOW });
    assert.equal(r1.verdict, 'PASSED');
    assert.equal(r1.exitCode, 0);
    assert.deepEqual(r1.findings, []);
    assert.equal(r1.reportDigestSha256, auditDoraResilience(dir, { now: NOW }).reportDigestSha256);
    writeJson(docsDir, 'docs/dora.json', compliantManifest({ services: [{ name: 'edge-gw', criticality: 'critical', rtoMinutes: 240, rpoMinutes: 60 }, { name: 'ops-ui', criticality: 'important', rtoMinutes: 1440 }] }));
    assert.equal(auditDoraResilience(docsDir, { now: NOW }).verdict, 'PASSED');
  });

  it('blocks RTO/RPO SLA breaches (DORA Art. 11) for critical and important tiers', () => {
    const d1 = tmpDir(); const d2 = tmpDir();
    writeJson(d1, 'dora.json', compliantManifest({ services: [{ name: 'payments', criticality: 'critical', rtoMinutes: 300, rpoMinutes: 15 }] }));
    const r1 = auditDoraResilience(d1, { now: NOW });
    assert.equal(r1.verdict, 'BLOCKED');
    assert.ok(r1.findings.some((f) => f.ruleId === 'dora-rto-rpo-sla-breach' && f.severity === 'BLOCKED'));
    writeJson(d2, 'resilience.json', compliantManifest({ services: [{ name: 'ledger', criticality: 'critical', rtoMinutes: 60, rpoMinutes: 90 }, { name: 'batch', criticality: 'important', rtoMinutes: 1500 }, { name: 'missing-sla', criticality: 'critical' }] }));
    const r2 = auditDoraResilience(d2, { now: NOW });
    assert.equal(r2.verdict, 'BLOCKED');
    assert.equal(r2.findings.filter((f) => f.ruleId === 'dora-rto-rpo-sla-breach').length, 3);
  });

  it('blocks overdue, missing, or unparseable resilience tests (DORA Art. 24-26)', () => {
    for (const badDate of [undefined, 'not-a-date', '2025-01-01T00:00:00Z']) {
      const dir = tmpDir();
      writeJson(dir, 'dora-policy.json', compliantManifest({ lastResilienceTestAt: badDate }));
      const r = auditDoraResilience(dir, { now: NOW });
      assert.equal(r.verdict, 'BLOCKED');
      assert.ok(r.findings.some((f) => f.ruleId === 'dora-resilience-test-overdue'));
    }
    const tightDir = tmpDir();
    writeJson(tightDir, 'dora.json', compliantManifest({ lastResilienceTestAt: '2026-09-15T08:00:00Z' }));
    assert.equal(auditDoraResilience(tightDir, { now: NOW, maxTestAgeDays: 30 }).verdict, 'BLOCKED');
  });

  it('blocks noncompliant incident SLAs (Art. 19) and missing critical third-party exit plans (Art. 28)', () => {
    for (const badInc of [undefined, { initialNotificationHours: 6, intermediateReportHours: 72, finalReportDays: 30 }, { initialNotificationHours: 4, intermediateReportHours: 96, finalReportDays: 30 }, { initialNotificationHours: 4, intermediateReportHours: 72, finalReportDays: 45 }]) {
      const dir = tmpDir();
      writeJson(dir, 'dora.json', compliantManifest({ incidentReporting: badInc }));
      const r = auditDoraResilience(dir, { now: NOW });
      assert.equal(r.verdict, 'BLOCKED');
      assert.ok(r.findings.some((f) => f.ruleId === 'dora-incident-sla-noncompliant'));
    }
    const provDir = tmpDir();
    writeJson(provDir, 'ict-providers.json', { thirdPartyProviders: [{ name: 'core-idp', criticality: 'critical', exitStrategyDocumented: false, contractualAuditRights: true }, { name: 'core-db', criticality: 'critical', exitStrategyDocumented: true }] });
    const pr = auditDoraResilience(provDir, { now: NOW });
    assert.equal(pr.verdict, 'BLOCKED');
    assert.equal(pr.findings.filter((f) => f.ruleId === 'dora-thirdparty-no-exit-plan').length, 2);
  });

  it('emits ADVISORY on short audit-log retention (Art. 10/17) and NOT CHECKED on empty dir or symlink', () => {
    const advDir = tmpDir(); const symDir = tmpDir();
    writeJson(advDir, 'dora.json', compliantManifest({ auditLog: { retentionDays: 180 } }));
    const adv = auditDoraResilience(advDir, { now: NOW });
    assert.equal(adv.verdict, 'ADVISORY');
    assert.equal(adv.exitCode, 0);
    assert.ok(adv.findings.some((f) => f.ruleId === 'dora-audit-log-retention-short' && f.severity === 'ADVISORY'));
    assert.equal(auditDoraResilience(tmpDir(), { now: NOW }).verdict, 'NOT CHECKED');
    fs.symlinkSync(writeJson(tmpDir(), 'outside.json', compliantManifest()), path.join(symDir, 'dora.json'));
    const symRes = auditDoraResilience(symDir, { now: NOW });
    assert.equal(symRes.verdict, 'NOT CHECKED');
    assert.ok(symRes.notChecked.some((n) => n.reason === 'symlink-refused'));
  });

  it('round-trips Ed25519 DSSE signing/verification, rejects tampering, and enforces CLI exit codes 0/1/2', () => {
    const dir = tmpDir(); const ioDir = tmpDir(); const badDir = tmpDir();
    const kp = generateAttestationKeypair(); const otherKp = generateAttestationKeypair();
    writeJson(dir, 'dora.json', compliantManifest());
    const report = auditDoraResilience(dir, { now: NOW });
    const env = signDoraEnvelope(report, kp.privateKeyPem);
    const verified = verifyDoraEnvelope(env, kp.publicKeyPem);
    assert.equal(verified.verified, true);
    assert.equal(verifyDoraEnvelope(env, otherKp.publicKeyPem).verified, false);
    const tampered = { ...env, payload: Buffer.from(JSON.stringify({ ...verified.statement, predicate: { ...report, verdict: 'BLOCKED' } })).toString('base64') };
    assert.equal(verifyDoraEnvelope(tampered, kp.publicKeyPem).verified, false);

    const [privPath, pubPath, outPath] = ['priv.pem', 'pub.pem', 'out.json'].map((f) => path.join(ioDir, f));
    fs.writeFileSync(privPath, kp.privateKeyPem); fs.writeFileSync(pubPath, kp.publicKeyPem);
    const okCli = runCli(['--dir', dir, '--now', NOW, '--sign-key', privPath, '--out', outPath, '--json']);
    assert.equal(okCli.status, 0, okCli.stderr);
    assert.equal(JSON.parse(okCli.stdout).verdict, 'PASSED');
    const verCli = runCli(['--verify-envelope', outPath, '--verify-pub', pubPath, '--json']);
    assert.equal(verCli.status, 0, verCli.stderr);
    assert.equal(JSON.parse(verCli.stdout).verified, true);
    writeJson(badDir, 'dora.json', compliantManifest({ lastResilienceTestAt: '2024-01-01T00:00:00Z' }));
    assert.equal(runCli(['--dir', badDir, '--now', NOW, '--max-test-age-days', '365', '--json']).status, 1);
    assert.equal(runCli(['--unknown-flag']).status, 2);
  });
});
