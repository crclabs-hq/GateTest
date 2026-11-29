'use strict';

const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync, spawnSync } = require('node:child_process');
const { SELF_DECLARED_NOTE, MANIFEST_SCHEMA_HELP, atomicWriteNoFollow, DISCLAIMER, NIS2_PREDICATE_TYPE, MANIFEST_NAME_LIST, auditNis2Readiness, signNis2Envelope, verifyNis2Envelope } = require('../src/core/nis2-readiness-audit');

const CLI = path.join(__dirname, '..', 'bin', 'gatetest-nis2-audit.js');
const NOW = '2026-11-28T12:00:00.000Z';
const proven = (ruleId) => ({ rules: [{ ruleId, module: 'nis2Readiness', tp: 100, fp: 0, controlPairs: 1 }] });
const tmpDirs = [];

function makeDir(files = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-nis2-test-'));
  tmpDirs.push(dir);
  for (const [rel, val] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, typeof val === 'string' ? val : JSON.stringify(val, null, 2));
  }
  return dir;
}

const compliant = (overrides = {}) => ({
  entityType: 'essential', earlyWarningHours: 24, incidentNotificationHours: 72, finalReportDays: 30,
  mfaRequired: true, phishingResistantAdminMfa: true, sbomRequired: true, supplierAssessmentIntervalDays: 180,
  minTlsVersion: '1.3', encryptionAtRest: true, keyRotationDays: 90, lastManagementTrainingAt: '2026-09-01T00:00:00.000Z',
  ...overrides,
});

afterEach(() => { for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

describe('EU NIS2 readiness auditor — control pairs for all 5 rules', () => {
  it('passes cleanly on compliant flat nis2.json with deterministic SHA-256', () => {
    const dir = makeDir({ 'nis2.json': compliant() });
    const a = auditNis2Readiness(dir, { now: NOW });
    const b = auditNis2Readiness(dir, { now: NOW });
    assert.equal(a.verdict, 'PASSED'); assert.equal(a.exitCode, 0); assert.equal(a.findings.length, 0);
    assert.equal(a.summary.manifestsAudited, 1); assert.equal(a.reportSha256, b.reportSha256);
    assert.match(a.reportSha256, /^[0-9a-f]{64}$/);
  });

  it('passes on compliant nested docs/nis2.json and skips excluded node_modules/', () => {
    const dir = makeDir({
      'docs/nis2.json': {
        entityType: 'essential',
        incidentReporting: { earlyWarningHours: 12, incidentNotificationHours: 48, finalReportDays: 20 },
        accessControl: { mfaRequired: true, phishingResistantAdminMfa: true },
        supplyChain: { sbomRequired: true, supplierAssessmentIntervalDays: 90 },
        cryptography: { minTlsVersion: 'TLS 1.2', encryptionAtRest: true, keyRotationDays: 180 },
        governance: { lastManagementTrainingAt: '2026-10-15T00:00:00Z' },
      },
      'node_modules/pkg/nis2.json': { mfaRequired: false },
    });
    const res = auditNis2Readiness(dir, { now: NOW });
    assert.equal(res.verdict, 'PASSED');
    assert.equal(res.summary.manifestsAudited, 1);
    assert.equal(res.findings.length, 0);
  });

  it('Art. 23 control pair: fires nis2-incident-24h-72h-sla-breach on >24h/>72h/>30d, quiet on 24/72/30', () => {
    const bad = auditNis2Readiness(makeDir({ 'nis2-policy.json': compliant({ earlyWarningHours: 36, incidentNotificationHours: 96, finalReportDays: 45 }) }), { now: NOW });
    assert.equal(bad.verdict, 'ADVISORY');
    assert.equal(bad.exitCode, 0);
    assert.ok(bad.findings.every((f) => f.severity === 'ADVISORY'));
    const blocked = auditNis2Readiness(makeDir({ 'nis2-policy.json': compliant({ earlyWarningHours: 36 }) }), { now: NOW, ledger: proven('nis2-incident-24h-72h-sla-breach') });
    assert.equal(blocked.verdict, 'BLOCKED'); assert.equal(blocked.exitCode, 1);
    assert.deepEqual(bad.findings.map((f) => f.ruleId), ['nis2-incident-24h-72h-sla-breach']);
    assert.equal(auditNis2Readiness(makeDir({ 'nis2-policy.json': compliant() }), { now: NOW }).verdict, 'PASSED');
  });

  it('Art. 21(2)(j) control pair: fires nis2-mfa-not-enforced when MFA or essential admin MFA missing', () => {
    const bad = auditNis2Readiness(makeDir({ 'nis2.json': compliant({ phishingResistantAdminMfa: false }) }), { now: NOW });
    assert.equal(bad.verdict, 'ADVISORY');
    assert.deepEqual(bad.findings.map((f) => f.ruleId), ['nis2-mfa-not-enforced']);
    assert.equal(auditNis2Readiness(makeDir({ 'nis2.json': compliant({ entityType: 'important', phishingResistantAdminMfa: false }) }), { now: NOW }).verdict, 'PASSED');
  });

  it('Art. 21(2)(d) control pair: fires nis2-supply-chain-vetting-missing when SBOM false or interval > 365', () => {
    const bad = auditNis2Readiness(makeDir({ 'security-governance.json': compliant({ sbomRequired: false, supplierAssessmentIntervalDays: 400 }) }), { now: NOW });
    assert.equal(bad.verdict, 'ADVISORY');
    assert.deepEqual(bad.findings.map((f) => f.ruleId), ['nis2-supply-chain-vetting-missing']);
    assert.equal(auditNis2Readiness(makeDir({ 'security-governance.json': compliant({ sbomRequired: true, supplierAssessmentIntervalDays: 365 }) }), { now: NOW }).verdict, 'PASSED');
  });

  it('Art. 21(2)(h) control pair: fires nis2-crypto-policy-incomplete on TLS 1.1 / unencrypted / rotation > 365', () => {
    const bad = auditNis2Readiness(makeDir({ 'nis2.json': compliant({ minTlsVersion: '1.1', encryptionAtRest: false, keyRotationDays: 730 }) }), { now: NOW });
    assert.equal(bad.verdict, 'ADVISORY');
    assert.deepEqual(bad.findings.map((f) => f.ruleId), ['nis2-crypto-policy-incomplete']);
    assert.equal(auditNis2Readiness(makeDir({ 'nis2.json': compliant({ minTlsVersion: '1.2', encryptionAtRest: true, keyRotationDays: 365 }) }), { now: NOW }).verdict, 'PASSED');
  });

  it('Art. 20 control pair: fires nis2-board-training-overdue as ADVISORY when stale, quiet when fresh', () => {
    const stale = auditNis2Readiness(makeDir({ 'nis2.json': compliant({ lastManagementTrainingAt: '2025-01-01T00:00:00Z' }) }), { now: NOW, maxTrainingAgeDays: 365 });
    assert.equal(stale.verdict, 'ADVISORY');
    assert.equal(stale.exitCode, 0);
    assert.deepEqual(stale.findings.map((f) => f.ruleId), ['nis2-board-training-overdue']);
    assert.equal(auditNis2Readiness(makeDir({ 'nis2.json': compliant({ lastManagementTrainingAt: '2026-10-01T00:00:00Z' }) }), { now: NOW, maxTrainingAgeDays: 365 }).verdict, 'PASSED');
  });
});

describe('NOT CHECKED honesty, symlink defense, Ed25519 DSSE & CLI', () => {
  it('returns NOT CHECKED on empty directory and refuses symlink manifests', () => {
    const emptyRes = auditNis2Readiness(makeDir({}), { now: NOW });
    assert.equal(emptyRes.verdict, 'NOT CHECKED'); assert.equal(emptyRes.exitCode, 2);
    const outside = makeDir({ 'outside.json': compliant() });
    const linkDir = makeDir({});
    fs.symlinkSync(path.join(outside, 'outside.json'), path.join(linkDir, 'nis2.json'));
    const linkRes = auditNis2Readiness(linkDir, { now: NOW });
    assert.equal(linkRes.verdict, 'NOT CHECKED'); assert.equal(linkRes.notChecked.length, 1);
  });

  it('signs with Ed25519 DSSE, verifies with public key, and rejects tampered payload', () => {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519', { publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
    const report = auditNis2Readiness(makeDir({ 'nis2.json': compliant() }), { now: NOW });
    const env = signNis2Envelope(report, privateKey);
    const verified = verifyNis2Envelope(env, publicKey);
    assert.equal(verified.ok, true); assert.equal(verified.status, 'VERIFIED'); assert.equal(verified.verdict, 'PASSED');
    const decoded = JSON.parse(Buffer.from(env.payload, 'base64').toString('utf8'));
    decoded.predicate.verdict = 'BLOCKED';
    const bad = verifyNis2Envelope({ ...env, payload: Buffer.from(JSON.stringify(decoded), 'utf8').toString('base64') }, publicKey);
    assert.equal(bad.ok, false); assert.equal(bad.status, 'INVALID');
  });

  it('CLI end-to-end: audit, sign, verify, ADVISORY exit 0, usage exit 2', () => {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519', { publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
    const work = makeDir({ 'repo/nis2.json': compliant(), 'priv.pem': privateKey, 'pub.pem': publicKey });
    const outPath = path.join(work, 'envelope.dsse.json');
    const signedOut = execFileSync(process.execPath, [CLI, '--dir', path.join(work, 'repo'), '--now', NOW, '--sign-key', path.join(work, 'priv.pem'), '--out', outPath, '--json'], { encoding: 'utf8' });
    assert.equal(JSON.parse(signedOut).payloadType, 'application/vnd.in-toto+json');

    const verifyOut = execFileSync(process.execPath, [CLI, '--verify-envelope', outPath, '--verify-pub', path.join(work, 'pub.pem'), '--json'], { encoding: 'utf8' });
    assert.equal(JSON.parse(verifyOut).ok, true);

    const blocked = spawnSync(process.execPath, [CLI, '--dir', makeDir({ 'nis2.json': compliant({ mfaRequired: false }) }), '--now', NOW, '--json'], { encoding: 'utf8' });
    assert.equal(blocked.status, 0);
    assert.equal(JSON.parse(blocked.stdout).verdict, 'ADVISORY');

    assert.equal(spawnSync(process.execPath, [CLI, '--unknown-flag'], { encoding: 'utf8' }).status, 2);
  });
});

describe('evidence gate, JSONC, disclaimer', () => {
  it('PASSED requires file:line evidence per control; a partial manifest never reads PASSED', () => {
    const full = auditNis2Readiness(makeDir({ 'nis2.json': compliant() }), { now: NOW });
    assert.ok(full.controls.every((c) => c.status === 'PASSED' && c.evidenceCount >= 1 && /^nis2\.json:\d+$/.test(c.evidenceAt)));
    const part = auditNis2Readiness(makeDir({ 'nis2.json': { lastManagementTrainingAt: '2026-10-01T00:00:00Z' } }), { now: NOW });
    assert.notEqual(part.verdict, 'PASSED');
    assert.equal(part.controls.find((c) => c.ruleId === 'nis2-board-training-overdue').status, 'PASSED');
    assert.ok(part.controls.filter((c) => c.status !== 'PASSED').length >= 4);
  });

  it('no manifest: NOT CHECKED with a reason naming the files looked for; JSONC is read, broken JSON is NOT CHECKED for that file only', () => {
    const none = auditNis2Readiness(makeDir({}), { now: NOW });
    assert.equal(none.verdict, 'NOT CHECKED'); assert.ok(none.notChecked.length > 0);
    for (const name of MANIFEST_NAME_LIST) assert.ok(none.notChecked[0].reason.includes(name));
    const dir = makeDir({ 'nis2.json': '// c\n{ "lastManagementTrainingAt": "2026-10-01T00:00:00Z", /* x */ }\n', 'docs/nis2-policy.json': '{ nope' });
    const rep = auditNis2Readiness(dir, { now: NOW });
    assert.deepEqual(rep.notChecked.map((n) => n.file), ['docs/nis2-policy.json']);
    assert.equal(rep.controls.find((c) => c.ruleId === 'nis2-board-training-overdue').status, 'PASSED');
    assert.match(spawnSync(process.execPath, [CLI, '--help'], { encoding: 'utf8' }).stdout, /Manifest schema/);
  });

  it('not an attestation: disclaimer in markdown, JSON, DSSE and --help; predicate type is technical-evidence', () => {
    const { renderMarkdown } = require('../src/core/nis2-readiness-audit');
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519', { publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
    const rep = auditNis2Readiness(makeDir({ 'nis2.json': compliant() }), { now: NOW });
    const md = renderMarkdown(rep);
    assert.ok(NIS2_PREDICATE_TYPE.includes('/technical-evidence/') && !/attest/i.test(NIS2_PREDICATE_TYPE));
    assert.equal(rep.disclaimer, DISCLAIMER); assert.ok(md.includes(DISCLAIMER));
    assert.ok(!/attest|Type II|conformity/i.test(md.replace(DISCLAIMER, '')));
    const env = signNis2Envelope(rep, privateKey);
    assert.equal(JSON.parse(Buffer.from(env.payload, 'base64').toString('utf8')).predicate.disclaimer, DISCLAIMER);
    assert.equal(verifyNis2Envelope(env, publicKey).ok, true);
    assert.ok(spawnSync(process.execPath, [CLI, '--help'], { encoding: 'utf8' }).stdout.includes(DISCLAIMER));
  });
});

describe('absent keys, self-declared note, verifier and symlink targets', () => {
  it('an absent key is NOT CHECKED, not ADVISORY (only a stale training date present)', () => {
    const rep = auditNis2Readiness(makeDir({ 'nis2.json': { lastManagementTrainingAt: '2020-01-01T00:00:00Z' } }), { now: NOW });
    const by = (id) => rep.controls.find((c) => c.ruleId === id).status;
    assert.equal(by('nis2-board-training-overdue'), 'ADVISORY');
    for (const id of ['nis2-incident-24h-72h-sla-breach', 'nis2-mfa-not-enforced', 'nis2-supply-chain-vetting-missing', 'nis2-crypto-policy-incomplete']) assert.equal(by(id), 'NOT CHECKED', id);
    assert.equal(rep.findings.length, 1);
    const none = auditNis2Readiness(makeDir({ 'nis2.json': { entityType: 'essential' } }), { now: NOW });
    assert.equal(none.verdict, 'NOT CHECKED'); assert.ok(none.notChecked.length > 0);
  });

  it('self-declared note is in the help, markdown, JSON and DSSE when a manifest was read; final report runs from the 72h notification', () => {
    const { renderMarkdown } = require('../src/core/nis2-readiness-audit');
    const { privateKey } = crypto.generateKeyPairSync('ed25519', { publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
    const rep = auditNis2Readiness(makeDir({ 'nis2.json': compliant() }), { now: NOW });
    assert.equal(rep.selfDeclaredNote, SELF_DECLARED_NOTE); assert.ok(renderMarkdown(rep).includes(SELF_DECLARED_NOTE));
    assert.ok(MANIFEST_SCHEMA_HELP.includes(SELF_DECLARED_NOTE) && !/proves/.test(MANIFEST_SCHEMA_HELP));
    assert.match(MANIFEST_SCHEMA_HELP, /final report within one month of the submission of the incident notification \(not of awareness\)/);
    assert.equal(JSON.parse(Buffer.from(signNis2Envelope(rep, privateKey).payload, 'base64').toString('utf8')).predicate.selfDeclaredNote, SELF_DECLARED_NOTE);
    assert.ok(!renderMarkdown(auditNis2Readiness(makeDir({}), { now: NOW })).includes(SELF_DECLARED_NOTE));
  });

  it('the verifier rejects a correctly signed predicate that lacks the disclaimer', () => {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519', { publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
    const rep = auditNis2Readiness(makeDir({ 'nis2.json': compliant() }), { now: NOW });
    assert.equal(verifyNis2Envelope(signNis2Envelope(rep, privateKey), publicKey).ok, true);
    const stripped = { ...rep }; delete stripped.disclaimer;
    const res = verifyNis2Envelope(signNis2Envelope(stripped, privateKey), publicKey);
    assert.equal(res.ok, false); assert.match(res.reason, /disclaimer/);
  });

  it('symlink targets are refused without lstat: symlinked root dir, symlinked manifest, symlinked output file', () => {
    const real = makeDir({ 'nis2.json': compliant() });
    const parent = makeDir({});
    const linkRoot = path.join(parent, 'link-root'); fs.symlinkSync(real, linkRoot);
    const rootRes = auditNis2Readiness(linkRoot, { now: NOW });
    assert.equal(rootRes.verdict, 'NOT CHECKED'); assert.match(rootRes.notChecked[0].reason, /symlink directory refused/);
    const victim = path.join(parent, 'victim.json'); fs.writeFileSync(victim, 'keep');
    const linkOut = path.join(parent, 'out.json'); fs.symlinkSync(victim, linkOut);
    assert.throws(() => atomicWriteNoFollow(linkOut, 'x'), /symlink output target/);
    assert.equal(fs.readFileSync(victim, 'utf8'), 'keep');
    const okPath = path.join(parent, 'fresh.json');
    assert.equal(atomicWriteNoFollow(okPath, 'hello').bytes, 5); assert.equal(fs.readFileSync(okPath, 'utf8'), 'hello');
    const file = path.join(parent, 'afile'); fs.writeFileSync(file, 'x');
    assert.equal(auditNis2Readiness(file, { now: NOW }).notChecked[0].reason, 'path is not a directory');
  });
});
