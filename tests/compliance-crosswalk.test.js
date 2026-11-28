'use strict';

const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { makeTempDir, removeTempDir, tempDirEnv } = require('./helpers/tmp-dir');
const { DSSE_PAYLOAD_TYPE, IN_TOTO_STATEMENT_TYPE, dssePae, generateAttestationKeypair } = require('../src/core/merge-attestation');
const { FRAMEWORKS, INVALID_SIG_RULE, aggregateCrosswalk, renderCsv, renderMarkdown, signCrosswalkAttestation, verifyCrosswalkAttestation } = require('../src/core/compliance-crosswalk');

const BIN = path.join(__dirname, '..', 'bin', 'gatetest-crosswalk.js');
const temps = [];
afterEach(() => { for (const d of temps.splice(0)) removeTempDir(d); });
const tmpDir = () => { const d = makeTempDir('gt-xwalk-'); temps.push(d); return d; };

function signEvidence(predicate, kp) {
  const buf = Buffer.from(JSON.stringify({ _type: IN_TOTO_STATEMENT_TYPE, subject: [{ name: 'evidence', digest: { sha256: 'a'.repeat(64) } }], predicateType: 'https://gatetest.io/attestation/evidence/v1', predicate }), 'utf8');
  return { payloadType: DSSE_PAYLOAD_TYPE, payload: buf.toString('base64'), signatures: [{ keyid: kp.keyId, sig: crypto.sign(null, dssePae(DSSE_PAYLOAD_TYPE, buf), crypto.createPrivateKey(kp.privateKeyPem)).toString('base64') }] };
}

function runCli(args) {
  const env = { ...process.env, ...tempDirEnv(tmpDir()) };
  try { return { status: 0, stdout: execFileSync(process.execPath, [BIN, ...args], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }), stderr: '' }; }
  catch (err) { return { status: err.status, stdout: String(err.stdout || ''), stderr: String(err.stderr || '') }; }
}

describe('compliance-crosswalk control pairs & 10-framework honesty', () => {
  it('enforces four-state honesty: zero-evidence frameworks stay NOT CHECKED while covered ones PASS', () => {
    const dir = tmpDir();
    fs.writeFileSync(path.join(dir, 'clean.json'), JSON.stringify({ verdict: 'PASSED', results: [{ module: 'secrets', status: 'passed', checks: [{ ruleId: 'security:secret-leak', passed: true, cwe: 'CWE-798' }] }] }));
    const rep = aggregateCrosswalk(dir);
    assert.equal(rep.verdict, 'PASSED'); assert.equal(rep.exitCode, 0);
    assert.equal(Object.keys(rep.frameworks).length, 10);
    assert.equal(rep.frameworks.SOC2.status, 'PASSED');
    assert.equal(rep.frameworks.EU_AI_ACT.status, 'NOT CHECKED');
    assert.equal(rep.frameworks.EU_AI_ACT.evidenceArtifactCount, 0);
    assert.equal(rep.crosswalkDigestSha256, aggregateCrosswalk(dir).crosswalkDigestSha256);
  });

  it('deduplicates findings, skips excluded dirs, sorts highLeverageFindings, and renders RFC-4180 CSV + MD', () => {
    const dir = tmpDir();
    const sqli = { ruleId: 'security:sql-injection', severity: 'BLOCKED', cwe: 'CWE-89', file: 'src/db.js', line: 42, message: 'Unsanitized query, "quoted" input' };
    const ai = { ruleId: 'ai-model-pickle', severity: 'ADVISORY', cwe: 'CWE-1427', file: 'models/net.pkl', line: 1, message: 'Unsafe model format' };
    const auth = { ruleId: 'auth-bypass', severity: 'BLOCKED', cwe: 'CWE-287', file: 'src/auth.js', line: 9, message: 'Missing auth guard' };
    fs.writeFileSync(path.join(dir, 'a-sast.json'), JSON.stringify({ findings: [sqli, ai] }));
    fs.writeFileSync(path.join(dir, 'b-audit.json'), JSON.stringify({ findings: [sqli, auth] }));
    fs.mkdirSync(path.join(dir, 'node_modules'));
    fs.writeFileSync(path.join(dir, 'node_modules', 'skip.json'), JSON.stringify({ findings: [{ ruleId: 'iac-open', severity: 'BLOCKED' }] }));

    const rep = aggregateCrosswalk(dir);
    assert.equal(rep.verdict, 'BLOCKED'); assert.equal(rep.exitCode, 1);
    assert.equal(rep.summary.rawFindingsCount, 4); assert.equal(rep.summary.deduplicatedFindingsCount, 3);
    assert.equal(rep.frameworks.EU_AI_ACT.status, 'ADVISORY'); assert.equal(rep.frameworks.PCI_DSS_4.status, 'BLOCKED');
    assert.deepEqual(rep.highLeverageFindings.map((f) => f.ruleId), ['auth-bypass', 'security:sql-injection', 'ai-model-pickle']);
    assert.ok(rep.highLeverageFindings.every((f) => f.frameworkCount >= 2));
    const csv = renderCsv(rep);
    assert.match(csv, /\r\n/);
    assert.match(csv, /"Unsanitized query, ""quoted"" input"/);
    assert.match(renderMarkdown(rep), /Sovereign 10-Framework Compliance Crosswalk: BLOCKED/);
  });

  it('verifies .dsse.json inputs via Ed25519 PAE and flags invalid signatures as BLOCKED', () => {
    const dir = tmpDir(); const kp = generateAttestationKeypair(); const other = generateAttestationKeypair();
    fs.writeFileSync(path.join(dir, 'good.dsse.json'), JSON.stringify(signEvidence({ verdict: 'PASSED', checks: [{ ruleId: 'audit-log-coverage', passed: true, cwe: 'CWE-778' }] }, kp)));
    const clean = aggregateCrosswalk(dir, { publicKeyPem: kp.publicKeyPem });
    assert.equal(clean.verdict, 'PASSED'); assert.equal(clean.summary.verifiedEnvelopes, 1);
    fs.writeFileSync(path.join(dir, 'tampered.dsse.json'), JSON.stringify(signEvidence({ verdict: 'PASSED', checks: [{ ruleId: 'crypto-tls', passed: true, cwe: 'CWE-327' }] }, other)));
    const blocked = aggregateCrosswalk(dir, { publicKeyPem: kp.publicKeyPem });
    assert.equal(blocked.verdict, 'BLOCKED'); assert.equal(blocked.summary.invalidEnvelopes, 1);
    assert.ok(blocked.deduplicatedFindings.some((f) => f.ruleId === INVALID_SIG_RULE && f.severity === 'BLOCKED'));
  });

  it('refuses empty, missing, and symlink input dirs/files with NOT CHECKED (exit 2)', () => {
    const empty = tmpDir();
    assert.equal(aggregateCrosswalk(empty).verdict, 'NOT CHECKED');
    assert.equal(aggregateCrosswalk(path.join(empty, 'missing')).exitCode, 2);
    const realDir = tmpDir();
    fs.writeFileSync(path.join(realDir, 'ok.json'), JSON.stringify({ verdict: 'PASSED', rulesChecked: ['secret-leak'] }));
    const linkDir = path.join(tmpDir(), 'sym-dir'); fs.symlinkSync(realDir, linkDir);
    assert.equal(aggregateCrosswalk(linkDir).notChecked[0].code, 'symlink-refused');
    const withSymFile = tmpDir(); fs.symlinkSync(path.join(realDir, 'ok.json'), path.join(withSymFile, 'escape.json'));
    assert.equal(aggregateCrosswalk(withSymFile).exitCode, 2);
  });

  it('signs/verifies master DSSE attestation, rejects fake PASSED, and enforces CLI exit codes 0 / 1 / 2', () => {
    const dir = tmpDir(); const outDir = tmpDir(); const kp = generateAttestationKeypair();
    const [pubPath, privPath, dssePath, csvPath, mdPath, outPath] = ['pub.pem', 'priv.pem', 'master.dsse.json', 'x.csv', 'x.md', 'x.json'].map((f) => path.join(outDir, f));
    fs.writeFileSync(pubPath, kp.publicKeyPem); fs.writeFileSync(privPath, kp.privateKeyPem);
    fs.writeFileSync(path.join(dir, 'adv.json'), JSON.stringify({ findings: [{ ruleId: 'ai-prompt-injection', severity: 'ADVISORY', cwe: 'CWE-1427', file: 'agent.js', line: 3, message: 'Advisory prompt guard' }] }));

    assert.equal(runCli(['--help']).status, 0); assert.equal(runCli(['--unknown']).status, 2);
    const advRun = runCli(['--in-dir', dir, '--sign-key', privPath, '--dsse', dssePath, '--csv', csvPath, '--md', mdPath, '--out', outPath, '--json']);
    assert.equal(advRun.status, 0, advRun.stderr); assert.equal(JSON.parse(advRun.stdout).verdict, 'ADVISORY');
    assert.ok(fs.existsSync(csvPath) && fs.existsSync(mdPath) && FRAMEWORKS.length === 10);
    const verOk = runCli(['--verify-envelope', dssePath, '--verify-pub', pubPath, '--json']);
    assert.equal(verOk.status, 0, verOk.stderr); assert.equal(JSON.parse(verOk.stdout).verified, true);

    const env = JSON.parse(fs.readFileSync(dssePath, 'utf8'));
    const badPath = path.join(outDir, 'bad.dsse.json');
    fs.writeFileSync(badPath, JSON.stringify({ ...env, payload: Buffer.from(JSON.stringify({ ...verifyCrosswalkAttestation(env, kp.publicKeyPem).statement, predicate: { verdict: 'PASSED', frameworks: {} } })).toString('base64') }));
    assert.equal(runCli(['--verify-envelope', badPath, '--verify-pub', pubPath]).status, 1);
    const fakeEnv = signCrosswalkAttestation({ ...JSON.parse(fs.readFileSync(outPath, 'utf8')), verdict: 'PASSED', frameworks: Object.fromEntries(FRAMEWORKS.map((f) => [f, { status: 'PASSED', blockedCount: 0, advisoryCount: 0, evidenceArtifactCount: 0, controls: [] }])) }, kp.privateKeyPem);
    assert.equal(verifyCrosswalkAttestation(fakeEnv, kp.publicKeyPem).verified, false);
  });
});
