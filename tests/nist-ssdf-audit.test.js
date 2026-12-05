'use strict';

const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { makeTempDir } = require('./helpers/tmp-dir');
const { DISCLAIMER, NIST_SSDF_PREDICATE_TYPE, auditNistSsdf, FRAMEWORK_NAME, SSDF_PRACTICES, toSarif, renderMarkdown, signNistSsdfReport, verifyNistSsdfEnvelope } = require('../src/core/nist-ssdf-audit');

const CLI = path.join(__dirname, '..', 'bin', 'gatetest-ssdf-audit.js');
const roots = [];
const proven = (ruleId) => ({ rules: [{ ruleId, module: 'nistSsdf', tp: 100, fp: 0, controlPairs: 1 }] });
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
  '.github/workflows/ci.yml': 'name: ci\njobs:\n  verify:\n    steps:\n      - name: Checkout\n        uses: actions/checkout@b4ffde65f46336ab88eb53be808477a3936bae11\n      - name: Run unit tests and SAST\n        continue-on-error: false\n        run: npm test\n      - name: Static analysis\n        uses: github/codeql-action/analyze@b4ffde65f46336ab88eb53be808477a3936bae11\n      - name: Notify chat channel\n        continue-on-error: true\n        run: echo done\n',
  'scripts/bootstrap.sh': 'curl -fsSL https://example.invalid/tool.tar.gz -o tool.tar.gz\nsha256sum -c tool.tar.gz.sha256\n',
  'security-triage.yml': 'vuln_alerts: true\nadvisory_triage: enabled\nseverity_threshold: high\n',
};

const prac = (rep, id) => rep.ssdfPractices.find((p) => p.practice === id);

describe('nist-ssdf-audit control pairs (NIST SP 800-218 SSDF)', () => {
  it('passes a hardened repo only because every practice has file:line evidence', () => {
    const dir = plant(HARDENED_REPO);
    const a = auditNistSsdf({ dir }); const b = auditNistSsdf({ dir });
    assert.equal(a.verdict, 'PASSED'); assert.equal(a.exitCode, 0); assert.deepEqual(a.findings, []);
    assert.equal(a.evidenceDigestSha256, b.evidenceDigestSha256);
    assert.deepEqual(a.ssdfPractices.map((p) => [p.practice, p.status, p.findings]), [
      ['PO.1', 'PASSED', 0], ['PS.1', 'PASSED', 0], ['PW.4', 'PASSED', 0], ['PW.7', 'PASSED', 0], ['PW.8', 'PASSED', 0], ['RV.1', 'PASSED', 0],
    ]);
    assert.ok(a.ssdfPractices.every((p) => p.evidenceCount >= 1 && /:\d+$/.test(p.evidenceAt)));
  });

  it('findings are ADVISORY without proven standing; BLOCKED only with a proven ledger entry', () => {
    const files = { 'policy.yml': 'security_scan: false\ndisable_security_checks: true\n', 'Dockerfile': 'FROM alpine:latest\n' };
    const rep = auditNistSsdf({ dir: plant(files) });
    assert.equal(rep.verdict, 'ADVISORY'); assert.equal(rep.exitCode, 0);
    assert.ok(rep.findings.length >= 3 && rep.findings.every((f) => f.severity === 'ADVISORY'));
    const blocked = auditNistSsdf({ dir: plant(files), ledger: proven('ssdf-po-1-security-gates-disabled') });
    assert.equal(blocked.verdict, 'BLOCKED'); assert.equal(blocked.exitCode, 1);
    assert.deepEqual([...new Set(blocked.findings.filter((f) => f.severity === 'BLOCKED').map((f) => f.ruleId))], ['ssdf-po-1-security-gates-disabled']);
  });

  it('PO.1 and PS.1 control pairs: fire on disabled controls, quiet and PASSED when enforced', () => {
    const poBad = auditNistSsdf({ dir: plant({ 'policy.yml': 'security_scan: false\ndisable_security_checks: true\nssdf_waive_all: true\n' }) });
    assert.equal(poBad.findings.filter((f) => f.ruleId === 'ssdf-po-1-security-gates-disabled').length, 3); assert.equal(prac(poBad, 'PO.1').status, 'ADVISORY');
    const poGood = auditNistSsdf({ dir: plant({ 'policy.yml': HARDENED_REPO['ssdf-policy.yml'] }) });
    assert.equal(poGood.findings.length, 0); assert.equal(prac(poGood, 'PO.1').status, 'PASSED'); assert.notEqual(poGood.verdict, 'PASSED');
    const psBad = auditNistSsdf({ dir: plant({ 'repo.json': '{"require_signed_commits":false,"branch_protection":false,"allow_force_push":true}\n' }) });
    assert.ok(psBad.findings.some((f) => f.ruleId === 'ssdf-ps-1-unprotected-source-integrity')); assert.equal(prac(psBad, 'PS.1').status, 'ADVISORY');
    const psGood = auditNistSsdf({ dir: plant({ 'repo.yml': HARDENED_REPO['repo-governance.yml'] }) });
    assert.equal(psGood.findings.length, 0); assert.equal(prac(psGood, 'PS.1').status, 'PASSED');
  });

  it('PW.4, PW.7 and PW.8 control pairs: unpinned artifacts / skipped checks fire, pinned / enforced stay quiet', () => {
    const pw4Bad = auditNistSsdf({ dir: plant({ Dockerfile: 'FROM alpine:latest\n', '.github/workflows/b.yml': 'steps:\n  - uses: org/build@main\n  - uses: org/sign@master\n', 'install.sh': 'curl -sSfL https://example.invalid/i.sh | sh\nwget -qO- https://example.invalid/r.sh | bash\n' }) });
    assert.equal(pw4Bad.findings.filter((f) => f.ruleId === 'ssdf-pw-4-unpinned-external-artifact').length, 5); assert.equal(prac(pw4Bad, 'PW.4').status, 'ADVISORY');
    const pw4Good = auditNistSsdf({ dir: plant({ Dockerfile: HARDENED_REPO.Dockerfile, 'scripts/bootstrap.sh': HARDENED_REPO['scripts/bootstrap.sh'] }) });
    assert.equal(pw4Good.findings.length, 0); assert.equal(prac(pw4Good, 'PW.4').status, 'PASSED');
    const pw7Bad = auditNistSsdf({ dir: plant({ '.github/workflows/sec.yml': 'steps:\n  - name: Run SAST security scan\n    continue-on-error: true\n    run: npm run sast\n', 'ci.yml': 'skip_sast: true\nskip_tests: true\n' }) });
    assert.equal(pw7Bad.findings.filter((f) => f.ruleId === 'ssdf-pw-7-suppressed-ci-verification').length, 2);
    assert.equal(pw7Bad.findings.filter((f) => f.ruleId === 'ssdf-pw-8-executable-tests-skipped').length, 1);
    const pw7Good = auditNistSsdf({ dir: plant({ '.github/workflows/ci.yml': HARDENED_REPO['.github/workflows/ci.yml'] }) });
    assert.equal(pw7Good.findings.length, 0); assert.equal(prac(pw7Good, 'PW.7').status, 'PASSED'); assert.equal(prac(pw7Good, 'PW.8').status, 'PASSED');
  });

  it('RV.1 control pair: weak triage and alerts-off are ADVISORY, enabled reads PASSED for RV.1', () => {
    assert.equal(prac(auditNistSsdf({ dir: plant({ 'security.yml': 'advisory_triage: disabled\nseverity_threshold: none\n' }) }), 'RV.1').status, 'ADVISORY');
    const off = auditNistSsdf({ dir: plant({ 'security.yml': 'vuln_alerts: false\n' }) });
    assert.equal(off.verdict, 'ADVISORY'); assert.equal(off.exitCode, 0);
    assert.equal(auditNistSsdf({ dir: plant({ 'security.yml': 'vuln_alerts: false\n' }), ledger: proven('ssdf-rv-1-vuln-triage-disabled') }).exitCode, 1);
    const good = auditNistSsdf({ dir: plant({ 'security.yml': HARDENED_REPO['security-triage.yml'] }) });
    assert.equal(prac(good, 'RV.1').status, 'PASSED'); assert.equal(good.findings.length, 0);
  });

  it('evidence gate: no signals is NOT CHECKED (never PASSED), partial coverage is ADVISORY, evidence counts items not files', () => {
    const none = auditNistSsdf({ dir: plant({ 'a.yml': 'name: x\n', 'b.json': '{"a":1}', 'c.sh': 'echo hi\n' }) });
    assert.equal(none.verdict, 'NOT CHECKED'); assert.equal(none.exitCode, 2); assert.equal(none.inspectedFiles.length, 3);
    assert.ok(none.ssdfPractices.every((p) => p.status === 'NOT CHECKED' && p.evidenceCount === 0 && /no evidence for this control found in the files read/.test(p.reason)));
    const one = auditNistSsdf({ dir: plant({ 'a.yml': 'security_scan: true\n', 'b.yml': 'x: 1\n', 'c.yml': 'y: 2\n' }) });
    assert.equal(prac(one, 'PO.1').evidenceCount, 1); assert.equal(prac(one, 'PO.1').evidenceAt, 'a.yml:1');
    assert.equal(one.verdict, 'ADVISORY'); assert.match(one.markdown, /PARTIAL/);
  });

  it('citations: PW.8 covers tests, no invented OMB section mapping remains', () => {
    assert.ok(SSDF_PRACTICES.some((p) => p.practice === 'PW.8' && /^Test Executable Code/.test(p.title)));
    assert.ok(SSDF_PRACTICES.every((p) => p.ombSection === undefined));
    assert.ok(!/OMB/.test(FRAMEWORK_NAME));
  });

  it('enforces four-state honesty (NOT CHECKED on empty dir, symlink dir); a symlinked file is NOT CHECKED for that file only', () => {
    assert.equal(auditNistSsdf({ dir: plant({}) }).verdict, 'NOT CHECKED');
    const base = plant({ 'real.yml': 'security_scan: true\n' });
    const linkDir = path.join(makeTempDir('gt-ssdf-link-'), 'symdir');
    roots.push(path.dirname(linkDir));
    fs.symlinkSync(base, linkDir);
    const symDirRes = auditNistSsdf({ dir: linkDir });
    assert.equal(symDirRes.verdict, 'NOT CHECKED'); assert.equal(symDirRes.exitCode, 2);
    assert.ok(symDirRes.notChecked.some((n) => n.reason === 'symlink-refused'));
    fs.symlinkSync(path.join(base, 'real.yml'), path.join(base, 'linked.yml'));
    const symFileRes = auditNistSsdf({ dir: base });
    assert.ok(symFileRes.notChecked.some((n) => n.reason === 'symlink-refused'));
    assert.equal(prac(symFileRes, 'PO.1').status, 'PASSED'); assert.equal(symFileRes.verdict, 'ADVISORY');
  });

  it('not an attestation: disclaimer on markdown, JSON, SARIF, DSSE and --help; SARIF, Ed25519 DSSE and CLI exit codes', () => {
    const kp = crypto.generateKeyPairSync('ed25519', { publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
    const other = crypto.generateKeyPairSync('ed25519', { publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
    const goodDir = plant(HARDENED_REPO);
    const keyDir = plant({ 'priv.pem': kp.privateKey, 'pub.pem': kp.publicKey, 'bad.yml': 'security_scan: false\n' });
    const report = auditNistSsdf({ dir: goodDir });
    assert.ok(NIST_SSDF_PREDICATE_TYPE.includes('/technical-evidence/') && !/attest/i.test(NIST_SSDF_PREDICATE_TYPE));
    assert.equal(report.disclaimer, DISCLAIMER); assert.ok(report.markdown.includes(DISCLAIMER));
    assert.equal(toSarif(report).version, '2.1.0'); assert.equal(toSarif(report).runs[0].properties.disclaimer, DISCLAIMER);
    assert.match(renderMarkdown(report), /NIST SP 800-218 SSDF Technical Evidence Report/);
    assert.ok(!/attest|Type II|conformity/i.test(report.markdown.replace(DISCLAIMER, '')));
    const env = signNistSsdfReport(report, kp.privateKey);
    const ok = verifyNistSsdfEnvelope(env, kp.publicKey);
    assert.equal(ok.verified, true); assert.equal(ok.statement.predicateType, NIST_SSDF_PREDICATE_TYPE); assert.equal(ok.statement.predicate.disclaimer, DISCLAIMER);
    assert.equal(verifyNistSsdfEnvelope(env, other.publicKey).verified, false);
    const tampered = { ...env, payload: Buffer.from(Buffer.from(env.payload, 'base64').toString('utf8').replace('PASSED', 'ADVISORY')).toString('base64') };
    assert.equal(verifyNistSsdfEnvelope(tampered, kp.publicKey).verified, false);
    const help = runCli(['--help']); assert.equal(help.status, 0); assert.ok(help.stdout.includes(DISCLAIMER));
    assert.equal(runCli(['--unknown']).status, 2);
    const outPath = path.join(keyDir, 'ssdf-report.json'); const sarifPath = path.join(keyDir, 'ssdf.sarif.json');
    assert.equal(runCli(['--dir', goodDir, '--sign-key', path.join(keyDir, 'priv.pem'), '--out', outPath, '--sarif', sarifPath, '--json']).status, 0);
    assert.equal(runCli(['--verify', outPath, '--pubkey', path.join(keyDir, 'pub.pem'), '--json']).status, 0);
    const badSigPath = path.join(keyDir, 'tampered.json');
    fs.writeFileSync(badSigPath, fs.readFileSync(outPath, 'utf8').replace('"sig": "', '"sig": "AA'), 'utf8');
    assert.equal(runCli(['--verify', badSigPath, '--pubkey', path.join(keyDir, 'pub.pem')]).status, 1);
    assert.equal(runCli(['--file', path.join(keyDir, 'bad.yml')]).status, 0);
    assert.equal(runCli(['--dir', plant({})]).status, 2);
  });
});
