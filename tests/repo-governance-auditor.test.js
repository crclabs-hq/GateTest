'use strict';

const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { makeTempDir } = require('./helpers/tmp-dir');
const {
  REPO_GOV_PREDICATE_TYPE, auditRepoGovernance, toSarif, renderMarkdown,
  signRepoGovernanceReport, verifyRepoGovernanceEnvelope,
} = require('../src/core/repo-governance-auditor');

const CLI = path.join(__dirname, '..', 'bin', 'gatetest-repo-governance.js');
const temps = [];
function mkRepo(files) {
  const dir = makeTempDir('gt-repo-gov-'); temps.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
  return dir;
}
function genKeypair() {
  return crypto.generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
}
const STRONG_BP = JSON.stringify({
  allow_force_pushes: false, allow_deletions: false, required_approving_review_count: 2,
  required_status_checks: { strict: true, contexts: ['ci/merge-gate'] }, required_signatures: true,
});
const HARDENED = {
  'src/index.js': 'module.exports = 42;\n',
  'CODEOWNERS': '* @sec-team\n',
  'SECURITY.md': '# Security Policy\nReport issues via security contact.\n',
  '.gitmodules': '[submodule "lib"]\n\tpath = lib\n\turl = https://git.internal/org/lib.git\n',
  '.gatetest/branch-protection.json': STRONG_BP,
};
afterEach(() => { for (const d of temps.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

describe('repo-governance-auditor controls', () => {
  it('passes hardened repository with deterministic SHA-256 digest', () => {
    const dir = mkRepo(HARDENED);
    const r1 = auditRepoGovernance(dir, { strict: true, requireSignedCommits: true });
    const r2 = auditRepoGovernance(dir, { strict: true, requireSignedCommits: true });
    assert.equal(r1.verdict, 'PASSED');
    assert.equal(r1.exitCode, 0);
    assert.equal(r1.findings.length, 0);
    assert.equal(r1.governanceDigestSha256, r2.governanceDigestSha256);
    assert.match(renderMarkdown(r1), /PASSED/);
  });

  it('blocks committed binaries (.jar/.exe) and cleartext http/git .gitmodules URLs', () => {
    const dir = mkRepo({
      ...HARDENED,
      'lib/vendor.jar': Buffer.from([0x50, 0x4b, 0x03, 0x04]),
      'tools/helper.exe': Buffer.from('MZ'),
      '.gitmodules': '[submodule "a"]\n\turl = git://insecure.host/org/a.git\n[submodule "b"]\n\turl = http://insecure.host/org/b.git\n',
    });
    const res = auditRepoGovernance(dir);
    assert.equal(res.verdict, 'BLOCKED');
    assert.equal(res.exitCode, 1);
    const ids = res.findings.map((f) => f.ruleId);
    assert.equal(ids.filter((id) => id === 'security:repo-committed-binary-artifact').length, 2);
    assert.equal(ids.filter((id) => id === 'security:repo-insecure-gitmodules-url').length, 2);
  });

  it('blocks weak branch protection (force push, deletions, 0 reviews, missing checks, unsigned)', () => {
    const dir = mkRepo({ ...HARDENED, '.gatetest/branch-protection.json': JSON.stringify({
      allow_force_pushes: true, allow_deletions: true, required_approving_review_count: 0,
      required_status_checks: null, required_signatures: false,
    }) });
    const res = auditRepoGovernance(dir, { requireSignedCommits: true });
    assert.equal(res.verdict, 'BLOCKED');
    assert.equal(res.findings.filter((f) => f.ruleId === 'security:repo-weak-branch-protection').length, 5);
  });

  it('returns ADVISORY on missing SECURITY.md/CODEOWNERS and escalates CODEOWNERS under strict', () => {
    const dir = mkRepo({ 'src/app.js': 'const x = 1;\n', 'CODEOWNERS': '# comment only\n' });
    const adv = auditRepoGovernance(dir);
    assert.equal(adv.verdict, 'ADVISORY');
    assert.equal(adv.exitCode, 0);
    assert.deepEqual(adv.findings.map((f) => f.ruleId).sort(), ['security:repo-missing-codeowners', 'security:repo-missing-security-policy']);
    const strictRes = auditRepoGovernance(dir, { strict: true });
    assert.equal(strictRes.verdict, 'BLOCKED');
    assert.equal(strictRes.exitCode, 1);
  });

  it('returns NOT CHECKED on empty directory and refuses symlinked target directory', () => {
    assert.equal(auditRepoGovernance(mkRepo({})).verdict, 'NOT CHECKED');
    const real = mkRepo(HARDENED); const sym = path.join(mkRepo({}), 'link-repo');
    fs.symlinkSync(real, sym);
    const symRes = auditRepoGovernance(sym);
    assert.equal(symRes.verdict, 'NOT CHECKED');
    assert.equal(symRes.reason, 'symlink-refused');
    assert.equal(symRes.exitCode, 2);
  });

  it('emits SARIF 2.1.0 and signs/verifies Ed25519 DSSE envelopes with tamper rejection', () => {
    const dir = mkRepo({ ...HARDENED, 'dist.tar.gz': 'archive' });
    const { publicKey, privateKey } = genKeypair();
    const report = auditRepoGovernance(dir);
    const sarif = toSarif(report);
    assert.equal(sarif.version, '2.1.0');
    assert.equal(sarif.runs[0].results[0].ruleId, 'security:repo-committed-binary-artifact');
    const env = signRepoGovernanceReport(report, privateKey, { issuedAt: '2026-11-28T00:00:00Z' });
    const ok = verifyRepoGovernanceEnvelope(env, publicKey);
    assert.equal(ok.verified, true);
    assert.equal(ok.statement.predicateType, REPO_GOV_PREDICATE_TYPE);
    const tampered = { ...env, payload: Buffer.from(JSON.stringify({ tampered: true })).toString('base64') };
    assert.equal(verifyRepoGovernanceEnvelope(tampered, publicKey).verified, false);
  });

  it('CLI exits 0/1/2 cleanly and supports --branch-protection, --out, --sarif, --sign-key, --verify', () => {
    const dir = mkRepo({ 'src/a.js': '1;\n', 'CODEOWNERS': '* @team\n', 'SECURITY.md': 'Report.\n' });
    const work = mkRepo({ 'bp.json': STRONG_BP });
    const { publicKey, privateKey } = genKeypair();
    const [privP, pubP, outP, sarifP, bpP] = ['priv.pem', 'pub.pem', 'r.json', 'r.sarif', 'bp.json'].map((f) => path.join(work, f));
    fs.writeFileSync(privP, privateKey); fs.writeFileSync(pubP, publicKey);
    const pass = spawnSync(process.execPath, [CLI, '--dir', dir, '--branch-protection', bpP, '--strict', '--require-signed-commits', '--sign-key', privP, '--out', outP, '--sarif', sarifP, '--json'], { encoding: 'utf8' });
    assert.equal(pass.status, 0, pass.stderr);
    assert.equal(JSON.parse(fs.readFileSync(sarifP, 'utf8')).version, '2.1.0');
    assert.equal(JSON.parse(execFileSync(process.execPath, [CLI, '--verify', outP, '--pubkey', pubP, '--json'], { encoding: 'utf8' })).verified, true);
    assert.equal(spawnSync(process.execPath, [CLI, '--dir', mkRepo({ ...HARDENED, 'a.exe': 'MZ' })], { encoding: 'utf8' }).status, 1);
    assert.equal(spawnSync(process.execPath, [CLI, '--dir', mkRepo({})], { encoding: 'utf8' }).status, 2);
  });
});
