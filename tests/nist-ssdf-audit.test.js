'use strict';

const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { makeTempDir } = require('./helpers/tmp-dir');
const { NIST_SSDF_PREDICATE_TYPE, auditNistSsdf, toSarif, renderMarkdown, signNistSsdfReport, verifyNistSsdfEnvelope } = require('../src/core/nist-ssdf-audit');

const CLI = path.join(__dirname, '..', 'bin', 'gatetest-ssdf-audit.js');
const roots = [];
function plant(files) {
  const dir = makeTempDir('gt-ssdf-');
  roots.push(dir);
  for (const [rel, body] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, body, 'utf8');
  }
  return dir;
}
function runCli(args) {
  try { return { status: 0, stdout: execFileSync(process.execPath, [CLI, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }), stderr: '' }; }
  catch (err) { return { status: err.status, stdout: String(err.stdout || ''), stderr: String(err.stderr || '') }; }
}
afterEach(() => { for (const r of roots.splice(0)) fs.rmSync(r, { recursive: true, force: true }); });

const HARDENED_REPO = {
  'ssdf-policy.yml': 'security_scan: true\ndisable_security_checks: false\nssdf_waive_all: false\n# security_scan: false\n',
  'repo-governance.yml': 'require_signed_commits: true\nbranch_protection: true\nallow_force_push: false\n',
  Dockerfile: 'FROM node:20.18-alpine@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef\nWORKDIR /app\n',
  '.github/workflows/ci.yml': 'name: ci\njobs:\n  verify:\n    steps:\n      - name: Checkout\n        uses: actions/checkout@b4ffde65f46336ab88eb53be808477a3936bae11\n      - name: Run unit tests and SAST\n        continue-on-error: false\n        run: npm test\n      - name: Notify chat channel\n        continue-on-error: true\n        run: echo done\n',
  'scripts/bootstrap.sh': 'curl -fsSL https://example.invalid/tool.tar.gz -o tool.tar.gz\nsha256sum -c tool.tar.gz.sha256\n',
  'security-triage.yml': 'vuln_alerts: true\nadvisory_triage: enabled\nseverity_threshold: high\n',
};

describe('nist-ssdf-audit control pairs (NIST SP 800-218 SSDF / OMB M-22-18)', () => {
  it('passes hardened repo with deterministic SHA-256 digest and all 5 ssdfPractices PASSED', () => {
    const dir = plant(HARDENED_REPO);
    const a = auditNistSsdf({ dir });
    const b = auditNistSsdf({ dir });
    assert.equal(a.verdict, 'PASSED');
    assert.equal(a.exitCode, 0);
    assert.deepEqual(a.findings, []);
    assert.equal(a.evidenceDigestSha256, b.evidenceDigestSha256);
    assert.match(a.evidenceDigestSha256, /^[0-9a-f]{64}$/);
    assert.deepEqual(a.ssdfPractices.map((p) => [p.practice, p.status, p.findings]), [
      ['PO.1', 'PASSED', 0], ['PS.1', 'PASSED', 0], ['PW.4', 'PASSED', 0], ['PW.7', 'PASSED', 0], ['RV.1', 'PASSED', 0],
    ]);
  });

  it('PO.1 & PS.1 control pairs: fires on disabled gates/source integrity, quiet when enforced', () => {
    const poBad = auditNistSsdf({ dir: plant({ 'policy.yml': 'security_scan: false\ndisable_security_checks: true\nssdf_waive_all: true\n' }) });
    assert.equal(poBad.verdict, 'BLOCKED');
    assert.equal(poBad.findings.filter((f) => f.ruleId === 'ssdf-po-1-security-gates-disabled').length, 3);
    assert.equal(poBad.ssdfPractices.find((p) => p.practice === 'PO.1').status, 'BLOCKED');
    assert.equal(auditNistSsdf({ dir: plant({ 'policy.yml': HARDENED_REPO['ssdf-policy.yml'] }) }).verdict, 'PASSED');

    const psBad = auditNistSsdf({ dir: plant({ 'repo.json': '{"require_signed_commits":false,"branch_protection":false,"allow_force_push":true}\n' }) });
    assert.equal(psBad.verdict, 'BLOCKED');
    assert.ok(psBad.findings.some((f) => f.ruleId === 'ssdf-ps-1-unprotected-source-integrity'));
    assert.equal(psBad.ssdfPractices.find((p) => p.practice === 'PS.1').status, 'BLOCKED');
    assert.equal(auditNistSsdf({ dir: plant({ 'repo.yml': HARDENED_REPO['repo-governance.yml'] }) }).verdict, 'PASSED');
  });

  it('PW.4 & PW.7 control pairs: fires on unpinned artifacts/suppressed CI checks, quiet on pinned/enforced', () => {
    const pw4Bad = auditNistSsdf({ dir: plant({ Dockerfile: 'FROM alpine:latest\n', '.github/workflows/b.yml': 'steps:\n  - uses: org/build@main\n  - uses: org/sign@master\n', 'install.sh': 'curl -sSfL https://example.invalid/i.sh | sh\nwget -qO- https://example.invalid/r.sh | bash\n' }) });
    assert.equal(pw4Bad.verdict, 'BLOCKED');
    assert.equal(pw4Bad.findings.filter((f) => f.ruleId === 'ssdf-pw-4-unpinned-external-artifact').length, 5);
    assert.equal(pw4Bad.ssdfPractices.find((p) => p.practice === 'PW.4').status, 'BLOCKED');
    assert.equal(auditNistSsdf({ dir: plant({ Dockerfile: HARDENED_REPO.Dockerfile, 'scripts/bootstrap.sh': HARDENED_REPO['scripts/bootstrap.sh'] }) }).verdict, 'PASSED');

    const pw7Bad = auditNistSsdf({ dir: plant({ '.github/workflows/sec.yml': 'steps:\n  - name: Run SAST security scan\n    continue-on-error: true\n    run: npm run sast\n', 'ci.yml': 'skip_sast: true\nskip_tests: true\n' }) });
    assert.equal(pw7Bad.verdict, 'BLOCKED');
    assert.equal(pw7Bad.findings.filter((f) => f.ruleId === 'ssdf-pw-7-suppressed-ci-verification').length, 3);
    assert.equal(pw7Bad.ssdfPractices.find((p) => p.practice === 'PW.7').status, 'BLOCKED');
    assert.equal(auditNistSsdf({ dir: plant({ '.github/workflows/ci.yml': HARDENED_REPO['.github/workflows/ci.yml'] }) }).verdict, 'PASSED');
  });

  it('RV.1 control pair: ADVISORY (exit 0) on weak triage, BLOCKED (exit 1) on vuln_alerts: false, PASSED when enabled', () => {
    const adv = auditNistSsdf({ dir: plant({ 'security.yml': 'advisory_triage: disabled\nseverity_threshold: none\n' }) });
    assert.equal(adv.verdict, 'ADVISORY');
    assert.equal(adv.exitCode, 0);
    assert.equal(adv.ssdfPractices.find((p) => p.practice === 'RV.1').status, 'ADVISORY');
    const blk = auditNistSsdf({ dir: plant({ 'security.yml': 'vuln_alerts: false\n' }) });
    assert.equal(blk.verdict, 'BLOCKED');
    assert.equal(blk.exitCode, 1);
    assert.equal(blk.ssdfPractices.find((p) => p.practice === 'RV.1').status, 'BLOCKED');
    assert.equal(auditNistSsdf({ dir: plant({ 'security.yml': HARDENED_REPO['security-triage.yml'] }) }).verdict, 'PASSED');
  });

  it('enforces four-state honesty (NOT CHECKED on empty dir, symlink dir, symlink file)', () => {
    assert.equal(auditNistSsdf({ dir: plant({}) }).verdict, 'NOT CHECKED');
    const base = plant({ 'real.yml': 'security_scan: true\n' });
    const linkDir = path.join(makeTempDir('gt-ssdf-link-'), 'symdir');
    roots.push(path.dirname(linkDir));
    fs.symlinkSync(base, linkDir);
    const symDirRes = auditNistSsdf({ dir: linkDir });
    assert.equal(symDirRes.verdict, 'NOT CHECKED');
    assert.equal(symDirRes.exitCode, 2);
    assert.ok(symDirRes.notChecked.some((n) => n.reason === 'symlink-refused'));
    fs.symlinkSync(path.join(base, 'real.yml'), path.join(base, 'linked.yml'));
    const symFileRes = auditNistSsdf({ dir: base });
    assert.equal(symFileRes.verdict, 'NOT CHECKED');
    assert.ok(symFileRes.ssdfPractices.every((p) => p.status === 'NOT CHECKED'));
  });

  it('emits SARIF 2.1.0, Markdown, Ed25519 DSSE v1, and enforces CLI exit codes 0 / 1 / 2', () => {
    const kp = crypto.generateKeyPairSync('ed25519', { publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
    const other = crypto.generateKeyPairSync('ed25519', { publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
    const goodDir = plant(HARDENED_REPO);
    const keyDir = plant({ 'priv.pem': kp.privateKey, 'pub.pem': kp.publicKey, 'bad.yml': 'security_scan: false\n' });
    const report = auditNistSsdf({ dir: goodDir });
    assert.equal(toSarif(report).version, '2.1.0');
    assert.match(renderMarkdown(report), /NIST SP 800-218 SSDF \/ OMB M-22-18/);
    const env = signNistSsdfReport(report, kp.privateKey);
    const ok = verifyNistSsdfEnvelope(env, kp.publicKey);
    assert.equal(ok.verified, true);
    assert.equal(ok.statement.predicateType, NIST_SSDF_PREDICATE_TYPE);
    assert.equal(verifyNistSsdfEnvelope(env, other.publicKey).verified, false);
    const tampered = { ...env, payload: Buffer.from(Buffer.from(env.payload, 'base64').toString('utf8').replace('PASSED', 'ADVISORY')).toString('base64') };
    assert.equal(verifyNistSsdfEnvelope(tampered, kp.publicKey).verified, false);
    assert.equal(runCli(['--help']).status, 0);
    assert.equal(runCli(['--unknown']).status, 2);
    const outPath = path.join(keyDir, 'ssdf-report.json');
    const sarifPath = path.join(keyDir, 'ssdf.sarif.json');
    assert.equal(runCli(['--dir', goodDir, '--sign-key', path.join(keyDir, 'priv.pem'), '--out', outPath, '--sarif', sarifPath, '--json']).status, 0);
    assert.equal(runCli(['--verify', outPath, '--pubkey', path.join(keyDir, 'pub.pem'), '--json']).status, 0);
    const badSigPath = path.join(keyDir, 'tampered.json');
    fs.writeFileSync(badSigPath, fs.readFileSync(outPath, 'utf8').replace('"sig": "', '"sig": "AA'), 'utf8');
    assert.equal(runCli(['--verify', badSigPath, '--pubkey', path.join(keyDir, 'pub.pem')]).status, 1);
    assert.equal(runCli(['--file', path.join(keyDir, 'bad.yml')]).status, 1);
    assert.equal(runCli(['--dir', plant({})]).status, 2);
  });
});
