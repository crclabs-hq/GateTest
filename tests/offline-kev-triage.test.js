'use strict';

const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { makeTempDir } = require('./helpers/tmp-dir');
const { generateAttestationKeypair } = require('../src/core/merge-attestation');
const { RULE_IDS, triageOfflineKev, renderMarkdown, signTriageReport, verifyTriageEnvelope } = require('../src/core/offline-kev-triage');

const BIN = path.join(__dirname, '..', 'bin', 'gatetest-kev-triage.js');
const NOW = '2026-11-28T12:00:00Z';
const FRESH_GEN = '2026-11-25T12:00:00Z';
const STALE_GEN = '2026-11-01T12:00:00Z';
const temps = [];

afterEach(() => { for (const d of temps.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });
const tmpDir = () => { const d = makeTempDir('gt-kev-'); temps.push(d); return d; };
const writeJson = (dir, name, obj) => { const p = path.join(dir, name); fs.writeFileSync(p, JSON.stringify(obj)); return p; };
const hasRule = (report, ruleId) => report.findings.some((f) => f.ruleId === ruleId);
const runCli = (args) => {
  try { return { status: 0, stdout: execFileSync(process.execPath, [BIN, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }), stderr: '' }; }
  catch (err) { return { status: err.status, stdout: String(err.stdout || ''), stderr: String(err.stderr || '') }; }
};

const baseCatalog = (generatedAt = FRESH_GEN) => ({
  generated_at: generatedAt,
  advisories: [
    { id: 'ADV-2026-0001', package: 'alpha-http', affected_versions: ['>=1.0.0 <1.4.0'], severity: 'critical', kev: true, epss: 0.45, fix_version: '1.4.0' },
    { id: 'ADV-2026-0002', package: 'beta-xml', affected_versions: ['<2.1.0'], severity: 'high', kev: false, epss: 0.84, fix_version: '2.1.0' },
    { id: 'GHSA-demo-0003', package: 'gamma-parse', affected_versions: ['1.2.0'], severity: 'medium', kev: false, epss: 0.12, fix_version: '1.2.1' },
    { id: 'ADV-2026-0004', package: 'delta-low', affected_versions: ['1.0.0'], severity: 'high', kev: false, epss: 0.25, fix_version: '1.0.1' },
  ],
});

describe('offline-kev-triage control pairs', () => {
  it('control pair: kev-active-exploit-present fires vs patched and VEX-exempted controls', () => {
    const sbomHit = { bomFormat: 'CycloneDX', components: [{ name: 'alpha-http', version: '1.2.3', purl: 'pkg:npm/alpha-http@1.2.3' }] };
    const hit = triageOfflineKev({ sbom: sbomHit, catalog: baseCatalog(), now: NOW });
    assert.equal(hit.verdict, 'BLOCKED'); assert.equal(hit.exitCode, 1);
    assert.equal(hasRule(hit, RULE_IDS.ACTIVE_EXPLOIT), true); assert.equal(hasRule(hit, RULE_IDS.HIGH_EPSS), false);
    const patched = triageOfflineKev({ sbom: { bomFormat: 'CycloneDX', components: [{ name: 'alpha-http', version: '1.4.0' }] }, catalog: baseCatalog(), now: NOW });
    assert.equal(patched.verdict, 'PASSED'); assert.equal(patched.exitCode, 0);
    const vexOk = { statements: [{ advisory_id: 'ADV-2026-0001', package: 'alpha-http', status: 'not_affected', justification: 'vulnerable_code_not_in_execute_path' }] };
    const exempted = triageOfflineKev({ sbom: sbomHit, catalog: baseCatalog(), vex: vexOk, now: NOW });
    assert.equal(exempted.verdict, 'PASSED'); assert.equal(exempted.summary.exemptedMatches, 1);
  });

  it('control pair: kev-high-epss-unpatched and kev-medium-advisory-pending vs quiet controls', () => {
    const blocked = triageOfflineKev({ sbom: { components: [{ purl: 'pkg:npm/beta-xml@2.0.5' }] }, catalog: baseCatalog(), now: NOW });
    assert.equal(blocked.verdict, 'BLOCKED'); assert.equal(hasRule(blocked, RULE_IDS.HIGH_EPSS), true);
    const lowEpss = triageOfflineKev({ sbom: { components: [{ name: 'delta-low', version: '1.0.0' }] }, catalog: baseCatalog(), now: NOW });
    assert.equal(lowEpss.verdict, 'PASSED'); assert.equal(hasRule(lowEpss, RULE_IDS.HIGH_EPSS), false);
    const medSbom = { components: [{ name: 'gamma-parse', version: '1.2.0' }] };
    const advisory = triageOfflineKev({ sbom: medSbom, catalog: baseCatalog(), now: NOW });
    assert.equal(advisory.verdict, 'ADVISORY'); assert.equal(advisory.exitCode, 0);
    assert.equal(hasRule(advisory, RULE_IDS.MEDIUM_PENDING), true); assert.match(renderMarkdown(advisory), /GHSA-demo-0003/);
    const medExempt = triageOfflineKev({ sbom: medSbom, catalog: baseCatalog(), vex: { statements: [{ advisory_id: 'GHSA-demo-0003', package: 'gamma-parse', status: 'not_affected', justification: 'inline_mitigations_already_exist' }] }, now: NOW });
    assert.equal(medExempt.verdict, 'PASSED'); assert.equal(hasRule(medExempt, RULE_IDS.MEDIUM_PENDING), false);
  });

  it('control pair: kev-stale-offline-catalog and kev-unjustified-vex-exemption', () => {
    const cleanSbom = { components: [{ name: 'alpha-http', version: '1.4.0' }] };
    assert.equal(hasRule(triageOfflineKev({ sbom: cleanSbom, catalog: baseCatalog(STALE_GEN), now: NOW }), RULE_IDS.STALE_CATALOG), true);
    assert.equal(hasRule(triageOfflineKev({ sbom: cleanSbom, catalog: baseCatalog(FRESH_GEN), now: NOW }), RULE_IDS.STALE_CATALOG), false);
    const badVex = { statements: [{ advisory_id: 'ADV-2026-0001', package: 'alpha-http', status: 'not_affected', justification: '   ' }] };
    const unj = triageOfflineKev({ sbom: { components: [{ name: 'alpha-http', version: '1.2.0' }] }, catalog: baseCatalog(), vex: badVex, now: NOW });
    assert.equal(unj.verdict, 'BLOCKED'); assert.equal(hasRule(unj, RULE_IDS.UNJUSTIFIED_VEX), true); assert.equal(hasRule(unj, RULE_IDS.ACTIVE_EXPLOIT), true);
  });

  it('enforces four-state NOT CHECKED on missing, empty, unreadable, and symlinked inputs', () => {
    const dir = tmpDir();
    const realSbom = writeJson(dir, 'sbom.json', { components: [{ name: 'alpha-http', version: '1.4.0' }] });
    const realCat = writeJson(dir, 'catalog.json', baseCatalog());
    const emptySbom = writeJson(dir, 'empty-sbom.json', { components: [] });
    const zeroFile = path.join(dir, 'zero.json'); fs.writeFileSync(zeroFile, '');
    const symSbom = path.join(dir, 'sym-sbom.json'); fs.symlinkSync(realSbom, symSbom);
    for (const bad of [
      triageOfflineKev({ sbom: path.join(dir, 'missing.json'), catalog: realCat, now: NOW }),
      triageOfflineKev({ sbom: emptySbom, catalog: realCat, now: NOW }),
      triageOfflineKev({ sbom: realSbom, catalog: zeroFile, now: NOW }),
      triageOfflineKev({ sbom: symSbom, catalog: realCat, now: NOW }),
    ]) { assert.equal(bad.verdict, 'NOT CHECKED'); assert.equal(bad.exitCode, 2); assert.ok(bad.notChecked.length > 0); }
  });

  it('signs/verifies Ed25519 DSSE v1 deterministically and enforces CLI exit codes 0 / 1 / 2', () => {
    const dir = tmpDir(); const kp = generateAttestationKeypair(); const otherKp = generateAttestationKeypair();
    const sbomPath = writeJson(dir, 'sbom.json', { components: [{ name: 'alpha-http', version: '1.4.0' }] });
    const blockedSbomPath = writeJson(dir, 'blocked.json', { components: [{ name: 'alpha-http', version: '1.1.0' }] });
    const catPath = writeJson(dir, 'catalog.json', baseCatalog());
    const [privPath, pubPath, otherPubPath, envPath] = ['priv.pem', 'pub.pem', 'other.pem', 'triage.dsse.json'].map((f) => path.join(dir, f));
    fs.writeFileSync(privPath, kp.privateKeyPem); fs.writeFileSync(pubPath, kp.publicKeyPem); fs.writeFileSync(otherPubPath, otherKp.publicKeyPem);
    const r1 = triageOfflineKev({ sbom: sbomPath, catalog: catPath, now: NOW });
    assert.equal(r1.triageDigestSha256, triageOfflineKev({ sbom: sbomPath, catalog: catPath, now: NOW }).triageDigestSha256);
    const env = signTriageReport(r1, kp.privateKeyPem);
    assert.equal(verifyTriageEnvelope(env, kp.publicKeyPem).ok, true);
    assert.equal(verifyTriageEnvelope(env, otherKp.publicKeyPem).ok, false);
    const tampered = { ...env, payload: Buffer.from(JSON.stringify({ _type: 'https://in-toto.io/Statement/v1', predicateType: 'https://gatetest.io/schemas/offline-kev-triage/v1', subject: [{ name: 'x', digest: { sha256: r1.triageDigestSha256 } }], predicate: { ...r1, verdict: 'BLOCKED' } })).toString('base64') };
    assert.equal(verifyTriageEnvelope(tampered, kp.publicKeyPem).ok, false);
    assert.equal(runCli(['--help']).status, 0);
    assert.equal(runCli(['--sbom', sbomPath, '--catalog', catPath, '--now', NOW, '--sign-key', privPath, '--envelope-out', envPath, '--json']).status, 0);
    assert.equal(runCli(['--verify-envelope', envPath, '--verify-pub', pubPath, '--json']).status, 0);
    assert.equal(runCli(['--verify-envelope', envPath, '--verify-pub', otherPubPath]).status, 1);
    assert.equal(runCli(['--sbom', blockedSbomPath, '--catalog', catPath, '--now', NOW]).status, 1);
    assert.equal(runCli(['--sbom', path.join(dir, 'nope.json'), '--catalog', catPath, '--now', NOW]).status, 2);
    assert.equal(runCli(['--unknown-flag']).status, 2);
  });

  it('malformed advisory (affected_versions not an array, missing package) is NOT CHECKED naming it; well-formed control still triages', () => {
    const base = { generated_at: '2026-11-01T00:00:00Z' };
    const good = { id: 'ADV-OK-1', package: 'alpha-http', affected_versions: ['>=1.0.0 <1.4.0'], severity: 'medium', kev: false };
    const sbom = { bomFormat: 'CycloneDX', specVersion: '1.6', components: [{ type: 'library', name: 'alpha-http', version: '1.2.0', purl: 'pkg:npm/alpha-http@1.2.0' }] };
    const run = (advisories) => triageOfflineKev({ sbom, catalog: { ...base, advisories }, now: '2026-11-02T00:00:00Z' });
    assert.equal(run([good]).verdict, 'ADVISORY');
    const bad = run([good, { id: 'ADV-BAD-STR', package: 'alpha-http', affected_versions: '>=1.0.0', severity: 'critical', kev: true }]);
    assert.equal(bad.verdict, 'NOT CHECKED'); assert.equal(bad.exitCode, 2);
    assert.ok(bad.notChecked.some((n) => n.target === 'ADV-BAD-STR' && /affected_versions/.test(n.reason)));
    const noPkg = run([good, { id: 'ADV-NOPKG', affected_versions: ['1.0.0'] }]);
    assert.equal(noPkg.verdict, 'NOT CHECKED'); assert.ok(noPkg.notChecked.some((n) => n.target === 'ADV-NOPKG'));
    assert.equal(run([good, null]).verdict, 'NOT CHECKED');
  });
});
