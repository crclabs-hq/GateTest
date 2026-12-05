'use strict';

const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const { generateAttestationKeypair } = require('../src/core/merge-attestation');
const {
  CRA_NOTIFICATION_PREDICATE_TYPE, NOTIFICATION_STAGES,
  buildCraIncidentDossier, verifyCraIncidentDossier, writeCraIncidentDossier,
} = require('../src/core/cra-incident-dossier');

const CLI_PATH = path.resolve(__dirname, '..', 'bin', 'gatetest-cra-notify.js');
const tempDirs = [];

function mkTempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-cra-art14-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => { for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

const sha256File = (filePath) => crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');

function makeCompleteIncident(stage, extras = {}) {
  return {
    stage,
    product: {
      name: 'acme-gateway', version: '2.4.1', purl: 'pkg:npm/%40acme/gateway@2.4.1',
      vendor: 'Acme Security Systems Ltd', contactEmail: 'psirt@acme.example',
    },
    incident: {
      id: 'INC-2026-0414', detectedAtIso: '2026-06-15T10:00:00Z', activelyExploited: true,
      summary: 'Remote authentication bypass observed in production edge ingress handler.',
      affectedVersions: ['>=2.0.0 <2.4.2'], cweIds: ['CWE-287'], cvssScore: 9.1,
      mitigationSteps: ['Disable legacy token fallback', 'Enforce strict issuer pinning'],
      patchVersion: '2.4.2', crossBorderImpact: 'EU member-state deployments in DE, FR, and NL affected.',
      ...(extras.incident || {}),
    },
    ...(extras.top || {}),
  };
}

describe('EU CRA Article 14 Notification Dossier Builder', () => {
  it('builds and Ed25519-signs complete 24h early-warning, 72h notification, and 14d final dossiers with exact UTC deadlines', () => {
    assert.deepEqual(NOTIFICATION_STAGES, ['early-warning-24h', 'vulnerability-notification-72h', 'final-report-14d']);
    const dir = mkTempDir();
    const sbomPath = path.join(dir, 'sbom.cdx.json');
    const vexPath = path.join(dir, 'vex.cdx.json');
    fs.writeFileSync(sbomPath, JSON.stringify({ bomFormat: 'CycloneDX', specVersion: '1.6', components: [] }));
    fs.writeFileSync(vexPath, JSON.stringify({ bomFormat: 'CycloneDX', specVersion: '1.6', vulnerabilities: [] }));
    const keys = generateAttestationKeypair();

    const early = buildCraIncidentDossier(makeCompleteIncident('early-warning-24h', { top: { sbomPath } }), {
      privateKeyPem: keys.privateKeyPem, generatedAt: '2026-06-15T11:00:00.000Z',
    });
    assert.equal(early.verdict, 'PASSED');
    assert.equal(early.exitCode, 0);
    assert.deepEqual(early.missingFields, []);
    assert.equal(early.deadlines.detectedAtUtc, '2026-06-15T10:00:00.000Z');
    assert.equal(early.deadlines.earlyWarning24hUtc, '2026-06-16T10:00:00.000Z');
    assert.equal(early.deadlines.vulnerabilityNotification72hUtc, '2026-06-18T10:00:00.000Z');
    assert.equal(early.deadlines.finalReport14dUtc, '2026-06-29T10:00:00.000Z');
    assert.equal(early.dossier.evidenceArtifacts.sbom.sha256, sha256File(sbomPath));
    assert.match(early.markdownBrief, /not legal advice/i);
    assert.match(early.markdownBrief, /does not replace qualified legal counsel/i);

    const verifiedEarly = verifyCraIncidentDossier(early.dsse, keys.publicKeyPem);
    assert.equal(verifiedEarly.ok, true);
    assert.equal(verifiedEarly.verified, true);
    assert.equal(verifiedEarly.predicateType, CRA_NOTIFICATION_PREDICATE_TYPE);
    assert.equal(verifiedEarly.stage, 'early-warning-24h');

    const notif72 = buildCraIncidentDossier(makeCompleteIncident('vulnerability-notification-72h', { top: { sbomPath, vexPath } }), { privateKeyPem: keys.privateKeyPem });
    assert.equal(notif72.verdict, 'PASSED');
    assert.equal(notif72.exitCode, 0);
    assert.equal(notif72.dossier.evidenceArtifacts.vex.sha256, sha256File(vexPath));
    assert.equal(verifyCraIncidentDossier(notif72.dsse, keys.publicKeyPem).verified, true);

    const final14 = buildCraIncidentDossier(makeCompleteIncident('final-report-14d', { top: { sbomPath } }), { privateKeyPem: keys.privateKeyPem });
    assert.equal(final14.verdict, 'PASSED');
    assert.equal(verifyCraIncidentDossier(final14.dsse, keys.publicKeyPem).stage, 'final-report-14d');

    const advisory = buildCraIncidentDossier({
      stage: 'early-warning-24h',
      product: { name: 'acme-gateway', version: '2.4.1', vendor: 'Acme Security Systems Ltd' },
      incident: { id: 'INC-2', detectedAtIso: '2026-06-15T10:00:00Z', activelyExploited: false, summary: 'Initial alert.' },
    });
    assert.equal(advisory.verdict, 'ADVISORY');
    assert.equal(advisory.exitCode, 0);
    assert.ok(advisory.advisoryNotes.length >= 2);
  });

  it('enforces four-state honesty: incomplete stage fields map to NOT CHECKED (exitCode 2)', () => {
    const missingMitigation = buildCraIncidentDossier(makeCompleteIncident('vulnerability-notification-72h', { incident: { mitigationSteps: [] } }));
    assert.equal(missingMitigation.verdict, 'NOT CHECKED');
    assert.equal(missingMitigation.readinessState, 'INCOMPLETE');
    assert.equal(missingMitigation.exitCode, 2);
    assert.ok(missingMitigation.missingFields.includes('incident.mitigationSteps'));

    const missingDetectedAt = buildCraIncidentDossier(makeCompleteIncident('early-warning-24h', { incident: { detectedAtIso: '' } }));
    assert.equal(missingDetectedAt.verdict, 'NOT CHECKED');
    assert.equal(missingDetectedAt.exitCode, 2);
    assert.ok(missingDetectedAt.missingFields.includes('incident.detectedAtIso'));
    assert.equal(missingDetectedAt.deadlines.earlyWarning24hUtc, null);

    const missingPatch = buildCraIncidentDossier(makeCompleteIncident('final-report-14d', { incident: { patchVersion: '' } }));
    assert.equal(missingPatch.verdict, 'NOT CHECKED');
    assert.ok(missingPatch.missingFields.includes('incident.patchVersion'));

    const invalidStage = buildCraIncidentDossier(makeCompleteIncident('non-statutory-stage'));
    assert.equal(invalidStage.verdict, 'NOT CHECKED');
    assert.equal(invalidStage.exitCode, 2);
    assert.ok(invalidStage.missingFields.includes('stage'));
  });

  it('rejects tampered DSSE envelopes, wrong keys, and symlinked artifacts or output dirs', () => {
    const dir = mkTempDir();
    const realSbom = path.join(dir, 'real-sbom.json');
    const linkSbom = path.join(dir, 'link-sbom.json');
    fs.writeFileSync(realSbom, '{"bomFormat":"CycloneDX","specVersion":"1.6","components":[]}');
    fs.symlinkSync(realSbom, linkSbom);
    assert.throws(() => buildCraIncidentDossier(makeCompleteIncident('early-warning-24h', { top: { sbomPath: linkSbom } })), (err) => err && err.code === 'ELOOP');

    const keys = generateAttestationKeypair();
    const otherKeys = generateAttestationKeypair();
    const built = buildCraIncidentDossier(makeCompleteIncident('early-warning-24h', { top: { sbomPath: realSbom } }), { privateKeyPem: keys.privateKeyPem });

    const decoded = JSON.parse(Buffer.from(built.dsse.payload, 'base64').toString('utf8'));
    decoded.predicate.incident.summary = 'Tampered post-signing summary';
    const tamperedEnvelope = { ...built.dsse, payload: Buffer.from(JSON.stringify(decoded), 'utf8').toString('base64') };
    assert.equal(verifyCraIncidentDossier(tamperedEnvelope, keys.publicKeyPem).verified, false);
    assert.equal(verifyCraIncidentDossier(built.dsse, otherKeys.publicKeyPem).verified, false);

    const realOut = path.join(dir, 'real-out');
    const linkOut = path.join(dir, 'link-out');
    fs.mkdirSync(realOut);
    fs.symlinkSync(realOut, linkOut);
    assert.throws(() => writeCraIncidentDossier(built, linkOut), (err) => err && err.code === 'ELOOP');
  });

  it('runs end-to-end CLI generate+sign, offline --verify, tampered failure, incomplete exit 2, and symlink refusals', () => {
    const dir = mkTempDir();
    const keys = generateAttestationKeypair();
    const privPath = path.join(dir, 'priv.pem');
    const pubPath = path.join(dir, 'pub.pem');
    const sbomPath = path.join(dir, 'sbom.json');
    const inputPath = path.join(dir, 'incident.json');
    const outDir = path.join(dir, 'out');
    fs.writeFileSync(privPath, keys.privateKeyPem);
    fs.writeFileSync(pubPath, keys.publicKeyPem);
    fs.writeFileSync(sbomPath, '{"bomFormat":"CycloneDX","specVersion":"1.6","components":[]}');
    fs.writeFileSync(inputPath, JSON.stringify(makeCompleteIncident('vulnerability-notification-72h', { top: { sbomPath } })));

    const genJson = JSON.parse(execFileSync(process.execPath, [CLI_PATH, '--input', inputPath, '--out', outDir, '--sign-key', privPath, '--json'], { encoding: 'utf8' }));
    assert.equal(genJson.verdict, 'PASSED');
    assert.equal(genJson.exitCode, 0);
    assert.equal(genJson.signature.signed, true);
    const dssePath = path.join(outDir, 'cra-article14-dossier.dsse.json');
    assert.ok(fs.existsSync(path.join(outDir, 'cra-article14-dossier.json')));
    assert.ok(fs.existsSync(path.join(outDir, 'cra-article14-brief.md')));
    assert.ok(fs.existsSync(dssePath));

    const verJson = JSON.parse(execFileSync(process.execPath, [CLI_PATH, '--verify', dssePath, '--pubkey', pubPath, '--json'], { encoding: 'utf8' }));
    assert.equal(verJson.verified, true);
    assert.equal(verJson.verdict, 'PASSED');

    const badDssePath = path.join(dir, 'tampered.dsse.json');
    const parsedDsse = JSON.parse(fs.readFileSync(dssePath, 'utf8'));
    parsedDsse.signatures[0].sig = Buffer.alloc(64, 7).toString('base64');
    fs.writeFileSync(badDssePath, JSON.stringify(parsedDsse));
    const badVer = spawnSync(process.execPath, [CLI_PATH, '--verify', badDssePath, '--pubkey', pubPath, '--json'], { encoding: 'utf8' });
    assert.equal(badVer.status, 1);
    assert.equal(JSON.parse(badVer.stdout).verified, false);

    const incPath = path.join(dir, 'incomplete.json');
    fs.writeFileSync(incPath, JSON.stringify(makeCompleteIncident('vulnerability-notification-72h', { incident: { mitigationSteps: '' } })));
    const incRun = spawnSync(process.execPath, [CLI_PATH, '--input', incPath, '--json'], { encoding: 'utf8' });
    assert.equal(incRun.status, 2);
    assert.equal(JSON.parse(incRun.stdout).verdict, 'NOT CHECKED');

    const linkInput = path.join(dir, 'link-input.json');
    fs.symlinkSync(inputPath, linkInput);
    const linkInputRun = spawnSync(process.execPath, [CLI_PATH, '--input', linkInput, '--json'], { encoding: 'utf8' });
    assert.equal(linkInputRun.status, 2);
    assert.equal(JSON.parse(linkInputRun.stdout).code, 'ELOOP');

    const linkOut = path.join(dir, 'link-out-cli');
    fs.symlinkSync(outDir, linkOut);
    const linkOutRun = spawnSync(process.execPath, [CLI_PATH, '--input', inputPath, '--out', linkOut, '--json'], { encoding: 'utf8' });
    assert.equal(linkOutRun.status, 2);
    assert.equal(JSON.parse(linkOutRun.stdout).code, 'ELOOP');
  });
});
