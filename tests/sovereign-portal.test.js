'use strict';

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');

const {
  PORTAL_CSP,
  sanitizeRepoSlug,
  buildCompliancePortal,
  writeCompliancePortal,
} = require('../src/core/sovereign-portal');
const { createMergeAttestation } = require('../src/core/merge-attestation');
const { buildCraTechnicalAnnex, signCraAnnex } = require('../src/core/cra-annex-builder');

const CLI_PATH = path.resolve(__dirname, '..', 'bin', 'gatetest-portal.js');
const COMMIT_SHA = 'a'.repeat(40);

function generateEd25519PemPair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  return {
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  };
}

function writeRepoBundle(repoDir, keys, opts = {}) {
  fs.mkdirSync(repoDir, { recursive: true });
  const verdict = opts.verdict || 'PASSED';
  const findings = opts.findings || [];
  const productName = opts.productName || path.basename(repoDir);

  fs.writeFileSync(path.join(repoDir, 'report.json'), JSON.stringify({
    gatetest: { gateStatus: verdict, timestamp: '2026-11-28T00:00:00Z' },
    findings,
  }));

  const mergeDsse = createMergeAttestation(
    { passed: verdict === 'PASSED', gateStatus: verdict, results: [] },
    keys.privateKeyPem,
    { repo: `acme/${path.basename(repoDir)}`, commitSha: COMMIT_SHA },
  );
  if (opts.tamperSignature) {
    const sigBuf = Buffer.from(mergeDsse.signatures[0].sig, 'base64');
    sigBuf[0] ^= 0x01;
    mergeDsse.signatures[0].sig = sigBuf.toString('base64');
  }
  fs.writeFileSync(path.join(repoDir, 'attestation.ed25519.json'), JSON.stringify(mergeDsse));

  const sbom = {
    bomFormat: 'CycloneDX',
    specVersion: '1.6',
    components: [{ name: 'acorn', version: '8.14.0' }, { name: 'zod', version: '3.24.0' }],
  };
  fs.writeFileSync(path.join(repoDir, 'sbom.cdx.json'), JSON.stringify(sbom));

  const craAnnex = buildCraTechnicalAnnex({
    productName,
    productVersion: '1.2.0',
    repo: `acme/${path.basename(repoDir)}`,
    commitSha: COMMIT_SHA,
    sbom,
    vex: { bomFormat: 'CycloneDX', specVersion: '1.6', vulnerabilities: [] },
    sca: { checked: true, findings: [] },
    blockingFindings: 0,
    attestationsVerified: 1,
    secretFindings: 0,
    securityTxtPresent: true,
    securityMdPresent: true,
    updateDiffAudited: true,
  }, { generatedAt: '2026-11-28T00:00:00.000Z' });
  fs.writeFileSync(path.join(repoDir, 'cra-annex.dsse.json'), JSON.stringify(signCraAnnex(craAnnex, keys.privateKeyPem)));

  if (opts.writePerRepoPubkey) {
    fs.writeFileSync(path.join(repoDir, 'public.pem'), keys.publicKeyPem);
  }
}

describe('sovereign-portal: multi-repo static HTTPS compliance portal', () => {
  const tempDirs = [];
  const mkDir = (prefix) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  };
  after(() => {
    for (const d of tempDirs) fs.rmSync(d, { recursive: true, force: true });
  });

  it('positive control: generates verified multi-repo portal with deterministic digest, strict CSP, and zero JS/localhost', () => {
    const reposDir = mkDir('gt-portal-pos-repos-');
    const outA = path.join(mkDir('gt-portal-pos-outA-'), 'site');
    const outB = path.join(mkDir('gt-portal-pos-outB-'), 'site');
    const sharedKeys = generateEd25519PemPair();
    const betaKeys = generateEd25519PemPair();
    const pubkeyPath = path.join(mkDir('gt-portal-pos-key-'), 'shared.pub.pem');
    fs.writeFileSync(pubkeyPath, sharedKeys.publicKeyPem);

    writeRepoBundle(path.join(reposDir, 'alpha'), sharedKeys);
    writeRepoBundle(path.join(reposDir, 'beta'), betaKeys, { writePerRepoPubkey: true });

    const resA = writeCompliancePortal(reposDir, outA, {
      publicKeyPath: pubkeyPath,
      title: 'Acme Sovereign Compliance',
      generatedAt: '2026-11-28T03:00:00.000Z',
    });
    const resB = writeCompliancePortal(reposDir, outB, {
      publicKeyPath: pubkeyPath,
      title: 'Acme Sovereign Compliance',
      generatedAt: '2026-11-28T03:05:00.000Z',
    });

    assert.equal(resA.verdict, 'PASSED');
    assert.equal(resA.summary.totalRepos, 2);
    assert.equal(resA.summary.passed, 2);
    assert.equal(resA.summary.verifiedSignatures, 2);
    assert.equal(resA.summary.craVerified, 2);
    assert.match(resA.portalDigestSha256, /^[0-9a-f]{64}$/);
    assert.equal(resA.portalDigestSha256, resB.portalDigestSha256, 'portalDigestSha256 must be deterministic');

    const indexHtml = fs.readFileSync(path.join(outA, 'index.html'), 'utf8');
    const alphaHtml = fs.readFileSync(path.join(outA, 'repos', 'alpha', 'index.html'), 'utf8');
    const betaHtml = fs.readFileSync(path.join(outA, 'repos', 'beta', 'index.html'), 'utf8');
    const manifest = JSON.parse(fs.readFileSync(path.join(outA, 'portal-manifest.json'), 'utf8'));

    assert.equal(manifest.schemaVersion, 1);
    assert.equal(manifest.verdict, 'PASSED');
    assert.equal(manifest.portalDigestSha256, resA.portalDigestSha256);
    assert.deepEqual(manifest.repos.map((r) => [r.slug, r.attestationStatus, r.keySource]), [
      ['alpha', 'VERIFIED', 'shared'],
      ['beta', 'VERIFIED', 'repo'],
    ]);

    for (const html of [indexHtml, alphaHtml, betaHtml]) {
      assert.ok(html.includes(`<meta http-equiv="Content-Security-Policy" content="${PORTAL_CSP}">`));
      assert.ok(!/<script\b/i.test(html), 'zero <script> tags allowed');
      assert.ok(!/localhost|127\.0\.0\.1|https?:\/\//i.test(html), 'zero localhost or external URLs allowed');
    }
    assert.ok(indexHtml.includes('./repos/alpha/index.html'));
    assert.ok(indexHtml.includes('./repos/beta/index.html'));
    assert.ok(alphaHtml.includes('../../index.html'));
    assert.ok(betaHtml.includes('../../index.html'));
  });

  it('four-state honesty control: empty/missing reposDir returns NOT CHECKED; missing artifacts stay NOT CHECKED; tampered signature renders INVALID/BLOCKED', () => {
    const missingDir = path.join(mkDir('gt-portal-missing-'), 'does-not-exist');
    const missingPortal = buildCompliancePortal(missingDir);
    assert.equal(missingPortal.ok, false);
    assert.equal(missingPortal.verdict, 'NOT CHECKED');

    const emptyReposDir = mkDir('gt-portal-empty-');
    const emptyPortal = buildCompliancePortal(emptyReposDir);
    assert.equal(emptyPortal.verdict, 'NOT CHECKED');
    assert.equal(emptyPortal.summary.totalRepos, 0);

    const mixedDir = mkDir('gt-portal-mixed-');
    const keys = generateEd25519PemPair();
    fs.mkdirSync(path.join(mixedDir, 'missing-artifacts'), { recursive: true });
    writeRepoBundle(path.join(mixedDir, 'tampered-repo'), keys, { verdict: 'PASSED', tamperSignature: true });

    const mixed = buildCompliancePortal(mixedDir, { publicKeyPem: keys.publicKeyPem });
    assert.equal(mixed.verdict, 'BLOCKED');
    const bySlug = Object.fromEntries(mixed.repos.map((r) => [r.slug, r]));
    assert.equal(bySlug['missing-artifacts'].verdict, 'NOT CHECKED');
    assert.equal(bySlug['tampered-repo'].attestationStatus, 'INVALID');
    assert.equal(bySlug['tampered-repo'].verdict, 'BLOCKED');
    assert.ok(mixed.indexHtml.includes('INVALID'));
    assert.ok(mixed.indexHtml.includes('NOT CHECKED'));
  });

  it('adversarial security control: escapes XSS, validates slugs, and refuses symlinked repos, outDir, and pubkey', () => {
    assert.equal(sanitizeRepoSlug('alpha-01.service_v2'), 'alpha-01.service_v2');
    for (const bad of ['', '..', 'a..b', '../etc', 'foo/bar', 'foo\\bar', 'bad\x00slug', 'UPPER', '.hidden']) {
      assert.equal(sanitizeRepoSlug(bad), null, `expected slug refusal for ${JSON.stringify(bad)}`);
    }

    const reposDir = mkDir('gt-portal-sec-repos-');
    const outsideDir = mkDir('gt-portal-sec-outside-');
    const keys = generateEd25519PemPair();
    const xssPayload = '<script>alert("xss")</script>';

    writeRepoBundle(path.join(reposDir, 'xss-repo'), keys, {
      verdict: 'BLOCKED',
      productName: `prod-${xssPayload}`,
      findings: [{ rule: 'sec:xss', severity: 'error', standing: 'proven', file: 'app.js', line: 9, message: xssPayload }],
    });
    fs.writeFileSync(path.join(outsideDir, 'report.json'), JSON.stringify({ gatetest: { gateStatus: 'PASSED' }, secret: 'SECRET_OUTSIDE_999' }));
    fs.symlinkSync(outsideDir, path.join(reposDir, 'linked-repo'));

    const portal = buildCompliancePortal(reposDir, { publicKeyPem: keys.publicKeyPem, title: `Portal ${xssPayload}` });
    assert.equal(portal.repos.length, 1);
    assert.equal(portal.notChecked.length, 1);
    assert.equal(portal.notChecked[0].name, 'linked-repo');
    assert.match(portal.notChecked[0].reason, /symlink/i);
    assert.ok(!portal.indexHtml.includes('SECRET_OUTSIDE_999'));
    assert.ok(!/<script\b/i.test(portal.indexHtml));
    assert.ok(!/<script\b/i.test(portal.repoPages['xss-repo']));
    assert.ok(portal.indexHtml.includes('&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;'));
    assert.ok(portal.repoPages['xss-repo'].includes('&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;'));

    const realOut = mkDir('gt-portal-sec-realout-');
    const symlinkOut = path.join(mkDir('gt-portal-sec-linkout-'), 'out-link');
    fs.symlinkSync(realOut, symlinkOut);
    assert.throws(() => writeCompliancePortal(reposDir, symlinkOut, { publicKeyPem: keys.publicKeyPem }), /symlink/i);

    const keyDir = mkDir('gt-portal-sec-key-');
    const realKey = path.join(keyDir, 'real.pem');
    const linkKey = path.join(keyDir, 'link.pem');
    fs.writeFileSync(realKey, keys.publicKeyPem);
    fs.symlinkSync(realKey, linkKey);
    assert.throws(() => writeCompliancePortal(reposDir, path.join(realOut, 'clean'), { publicKeyPath: linkKey }), /symlink/i);
  });

  it('end-to-end CLI test: writes portal JSON/HTML, respects --fail-on-blocked, and exits 2 on empty/missing repos-dir', () => {
    const reposDir = mkDir('gt-portal-cli-repos-');
    const outDir = path.join(mkDir('gt-portal-cli-out-'), 'portal');
    const keyPath = path.join(mkDir('gt-portal-cli-key-'), 'pub.pem');
    const keys = generateEd25519PemPair();
    fs.writeFileSync(keyPath, keys.publicKeyPem);
    writeRepoBundle(path.join(reposDir, 'service-a'), keys);

    const okRun = spawnSync(process.execPath, [CLI_PATH, '--repos-dir', reposDir, '--out', outDir, '--pubkey', keyPath, '--json'], { encoding: 'utf8' });
    assert.equal(okRun.status, 0, okRun.stderr);
    const okJson = JSON.parse(okRun.stdout);
    assert.equal(okJson.verdict, 'PASSED');
    assert.equal(okJson.summary.verifiedSignatures, 1);
    assert.ok(fs.existsSync(path.join(outDir, 'index.html')));
    assert.ok(fs.existsSync(path.join(outDir, 'portal-manifest.json')));

    writeRepoBundle(path.join(reposDir, 'service-b'), keys, { verdict: 'PASSED', tamperSignature: true });
    const blockedDefault = spawnSync(process.execPath, [CLI_PATH, '--repos-dir', reposDir, '--out', outDir, '--pubkey', keyPath, '--json'], { encoding: 'utf8' });
    assert.equal(blockedDefault.status, 0, 'default exit is 0 so CI can still publish red dashboards');
    assert.equal(JSON.parse(blockedDefault.stdout).verdict, 'BLOCKED');

    const blockedStrict = spawnSync(process.execPath, [CLI_PATH, '--repos-dir', reposDir, '--out', outDir, '--pubkey', keyPath, '--fail-on-blocked', '--json'], { encoding: 'utf8' });
    assert.equal(blockedStrict.status, 1);

    const emptyDir = mkDir('gt-portal-cli-empty-');
    const emptyRun = spawnSync(process.execPath, [CLI_PATH, '--repos-dir', emptyDir, '--out', path.join(outDir, 'empty'), '--json'], { encoding: 'utf8' });
    assert.equal(emptyRun.status, 2);
    assert.equal(JSON.parse(emptyRun.stdout).verdict, 'NOT CHECKED');

    const missingRun = spawnSync(process.execPath, [CLI_PATH, '--repos-dir', path.join(emptyDir, 'missing'), '--out', path.join(outDir, 'missing'), '--json'], { encoding: 'utf8' });
    assert.equal(missingRun.status, 2);
    assert.equal(JSON.parse(missingRun.stdout).verdict, 'NOT CHECKED');
  });
});
