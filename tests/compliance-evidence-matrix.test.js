'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { makeTempDir, tempDirEnv } = require('./helpers/tmp-dir');
const { DSSE_PAYLOAD_TYPE, IN_TOTO_STATEMENT_TYPE, dssePae, keyIdForPublicKey } = require('../src/core/merge-attestation');
const { SUPPORTED_FRAMEWORKS, buildComplianceEvidenceMatrix, neutralizeCsvCell, renderCsv, renderMarkdown, signComplianceMatrix, verifyComplianceMatrixEnvelope } = require('../src/core/compliance-evidence-matrix');

const CLI = path.join(__dirname, '..', 'bin', 'gatetest-compliance-matrix.js');
const makeKeypair = () => crypto.generateKeyPairSync('ed25519', { publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
const runCli = (args) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', env: { ...process.env, ...tempDirEnv(makeTempDir('gt-cm-cli-')) } });

function makeSignedDsse(privateKey, publicKey) {
  const payload = Buffer.from(JSON.stringify({ _type: IN_TOTO_STATEMENT_TYPE, subject: [{ name: 'release', digest: { sha256: '0'.repeat(64) } }], predicateType: 'https://gatetest.io/attestation/merge-verdict/v1', predicate: { verdict: 'PASSED' } }), 'utf8');
  return { payloadType: DSSE_PAYLOAD_TYPE, payload: payload.toString('base64'), signatures: [{ keyid: keyIdForPublicKey(publicKey), sig: crypto.sign(null, dssePae(DSSE_PAYLOAD_TYPE, payload), crypto.createPrivateKey(privateKey)).toString('base64') }] };
}

function writeCleanBundle(dir, kp, sarifResults = [], sarifName = 'scan.sarif.json') {
  fs.writeFileSync(path.join(dir, sarifName), JSON.stringify({ version: '2.1.0', runs: [{ tool: { driver: { name: 'gatetest', rules: [] } }, results: sarifResults }] }));
  fs.writeFileSync(path.join(dir, 'sbom.cdx.json'), JSON.stringify({ bomFormat: 'CycloneDX', specVersion: '1.5', components: [{ type: 'library', name: 'pkg-a', version: '1.0.0' }] }));
  fs.writeFileSync(path.join(dir, 'aibom.cdx.json'), JSON.stringify({ bomFormat: 'CycloneDX', specVersion: '1.5', components: [{ type: 'machine-learning-model', name: 'local-classifier', version: '1.0.0' }] }));
  fs.writeFileSync(path.join(dir, 'release.dsse.json'), JSON.stringify(makeSignedDsse(kp.privateKey, kp.publicKey)));
}

describe('compliance-evidence-matrix (control pairs)', () => {
  it('full clean bundle yields PASSED with VERIFIED controls across all 7 frameworks', () => {
    const dir = makeTempDir('gt-cm-clean-');
    const kp = makeKeypair();
    writeCleanBundle(dir, kp);
    const matrix = buildComplianceEvidenceMatrix(dir, { publicKeyPem: kp.publicKey });
    assert.equal(matrix.verdict, 'PASSED');
    assert.equal(matrix.summary.gapCount, 0);
    assert.equal(matrix.summary.notCheckedCount, 0);
    assert.equal(new Set(matrix.controls.map((c) => c.framework)).size, SUPPORTED_FRAMEWORKS.length);
    assert.ok(matrix.controls.every((c) => c.status === 'VERIFIED' && c.evidenceSha256.length >= 1));
    assert.match(renderMarkdown(matrix), /\| SOC2 \| CC6\.1 \|.*\| VERIFIED \|/);
  });

  it('blocking SARIF finding yields BLOCKED with GAP controls; warning-only yields ADVISORY', () => {
    const kp = makeKeypair();
    const dirBlock = makeTempDir('gt-cm-block-');
    writeCleanBundle(dirBlock, kp, [{ ruleId: 'security:sql-injection', level: 'error', message: { text: 'Unsanitized SQL query' } }]);
    const blocked = buildComplianceEvidenceMatrix(dirBlock, { publicKeyPem: kp.publicKey });
    assert.equal(blocked.verdict, 'BLOCKED');
    const byId = new Map(blocked.controls.map((c) => [`${c.framework}:${c.controlId}`, c.status]));
    assert.equal(byId.get('PCI-DSS-4.0:6.2.4'), 'GAP');
    assert.equal(byId.get('ISO27001:A.8.28'), 'GAP');
    assert.equal(byId.get('EU-AI-ACT:Art-11-AIBOM'), 'VERIFIED');

    const dirAdv = makeTempDir('gt-cm-adv-');
    writeCleanBundle(dirAdv, kp, [{ ruleId: 'security:cors-wildcard', level: 'warning', message: { text: 'Wildcard CORS header' } }]);
    const adv = buildComplianceEvidenceMatrix(dirAdv, { publicKeyPem: kp.publicKey });
    assert.equal(adv.verdict, 'ADVISORY');
    assert.equal(adv.controls.find((c) => c.controlId === 'A.8.9').status, 'ADVISORY');
  });

  it('partial bundle (SARIF only) marks SBOM/AIBOM/DSSE controls honestly NOT CHECKED', () => {
    const dir = makeTempDir('gt-cm-partial-');
    fs.writeFileSync(path.join(dir, 'scan.sarif.json'), JSON.stringify({ version: '2.1.0', runs: [{ tool: { driver: { name: 'gatetest' } }, results: [] }] }));
    const matrix = buildComplianceEvidenceMatrix(dir);
    assert.equal(matrix.verdict, 'NOT CHECKED');
    assert.equal(matrix.controls.find((c) => c.controlId === 'CC6.1').status, 'VERIFIED');
    assert.equal(matrix.controls.find((c) => c.controlId === '6.3.2').status, 'NOT CHECKED');
    assert.equal(matrix.controls.find((c) => c.controlId === 'Art-11-AIBOM').status, 'NOT CHECKED');
    assert.equal(matrix.controls.find((c) => c.controlId === 'PO.3').status, 'NOT CHECKED');
  });

  it('neutralizes CSV formula injection (=, +, -, @) while leaving benign cells intact', () => {
    assert.equal(neutralizeCsvCell("=CMD|' /C calc'!A0"), `"'=CMD|' /C calc'!A0"`);
    assert.equal(neutralizeCsvCell('+1+1'), `"'${'+1+1'}"`);
    assert.equal(neutralizeCsvCell('-2+3'), `"'${'-2+3'}"`);
    assert.equal(neutralizeCsvCell('@SUM(A1:A2)'), `"'${'@SUM(A1:A2)'}"`);
    assert.equal(neutralizeCsvCell('VERIFIED'), 'VERIFIED');
    const dir = makeTempDir('gt-cm-csv-');
    const kp = makeKeypair();
    writeCleanBundle(dir, kp, [], '=CMD(calc).sarif.json');
    const csv = renderCsv(buildComplianceEvidenceMatrix(dir, { publicKeyPem: kp.publicKey }));
    assert.ok(csv.includes(`"'=CMD(calc).sarif.json"`), 'Formula filename neutralized in CSV');
    assert.ok(!/(?:^|,)"?=/m.test(csv), 'Zero unneutralized formula cells');
  });

  it('empty dir and symlink dir fail closed as NOT CHECKED', () => {
    const emptyDir = makeTempDir('gt-cm-empty-');
    assert.equal(buildComplianceEvidenceMatrix(emptyDir).verdict, 'NOT CHECKED');
    const linkDir = path.join(makeTempDir('gt-cm-sym-'), 'link');
    fs.symlinkSync(emptyDir, linkDir);
    const res = buildComplianceEvidenceMatrix(linkDir);
    assert.equal(res.verdict, 'NOT CHECKED');
    assert.match(res.reason, /Symlink/i);
  });

  it('signs and verifies Ed25519 DSSE envelope and rejects tampered payload or wrong key', () => {
    const dir = makeTempDir('gt-cm-dsse-');
    const kp = makeKeypair();
    writeCleanBundle(dir, kp);
    const env = signComplianceMatrix(buildComplianceEvidenceMatrix(dir, { publicKeyPem: kp.publicKey }), kp.privateKey);
    assert.equal(verifyComplianceMatrixEnvelope(env, kp.publicKey).verified, true);
    assert.equal(verifyComplianceMatrixEnvelope(env, makeKeypair().publicKey).verified, false);
    const decoded = JSON.parse(Buffer.from(env.payload, 'base64').toString('utf8'));
    decoded.predicate.verdict = 'BLOCKED';
    assert.equal(verifyComplianceMatrixEnvelope({ ...env, payload: Buffer.from(JSON.stringify(decoded)).toString('base64') }, kp.publicKey).verified, false);
  });

  it('CLI returns exit codes 0 (PASSED/verify), 1 (BLOCKED/tampered), and 2 (NOT CHECKED/bad args)', () => {
    const dir = makeTempDir('gt-cm-e2e-');
    const out = makeTempDir('gt-cm-out-');
    const kp = makeKeypair();
    const [pub, priv, envPath, csvPath, mdPath] = ['pub.pem', 'priv.pem', 'matrix.dsse.json', 'matrix.csv', 'matrix.md'].map((f) => path.join(out, f));
    fs.writeFileSync(pub, kp.publicKey);
    fs.writeFileSync(priv, kp.privateKey);
    writeCleanBundle(dir, kp);

    const okRun = runCli(['--dir', dir, '--pubkey', pub, '--sign-key', priv, '--csv', csvPath, '--markdown', mdPath, '--out', envPath, '--json']);
    assert.equal(okRun.status, 0, okRun.stderr);
    assert.equal(JSON.parse(okRun.stdout).verdict, 'PASSED');
    assert.ok(fs.existsSync(csvPath) && fs.existsSync(mdPath) && fs.existsSync(envPath));
    assert.equal(runCli(['--verify', envPath, '--pubkey', pub]).status, 0);

    const env = JSON.parse(fs.readFileSync(envPath, 'utf8'));
    env.signatures[0].sig = Buffer.alloc(64, 1).toString('base64');
    fs.writeFileSync(envPath, JSON.stringify(env));
    assert.equal(runCli(['--verify', envPath, '--pubkey', pub]).status, 1);

    writeCleanBundle(dir, kp, [{ ruleId: 'security:auth-bypass', level: 'error', message: { text: 'Missing auth check' } }]);
    assert.equal(runCli(['--dir', dir, '--pubkey', pub]).status, 1);
    assert.equal(runCli(['--dir', makeTempDir('gt-cm-empty2-')]).status, 2);
    assert.equal(runCli(['--unknown']).status, 2);
  });
});
