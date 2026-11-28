'use strict';

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');

const {
  BOARD_BRIEF_PREDICATE_TYPE, computePortfolioGrade, buildBoardAuditBrief, writeBoardAuditBrief, verifyBoardAuditBriefDsse,
} = require('../src/core/board-audit-brief');
const { PORTAL_CSP } = require('../src/core/sovereign-portal');
const { createMergeAttestation } = require('../src/core/merge-attestation');
const { buildCraTechnicalAnnex, signCraAnnex } = require('../src/core/cra-annex-builder');

const CLI_PATH = path.resolve(__dirname, '..', 'bin', 'gatetest-board-brief.js');
const COMMIT_SHA = 'b'.repeat(40);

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
  fs.writeFileSync(path.join(repoDir, 'report.json'), JSON.stringify({
    gatetest: { gateStatus: verdict, timestamp: '2026-11-28T00:00:00Z' },
    findings: opts.findings || [],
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
  const sbom = { bomFormat: 'CycloneDX', specVersion: '1.6', components: [{ name: 'acorn', version: '8.14.0' }, { name: 'zod', version: '3.24.0' }] };
  fs.writeFileSync(path.join(repoDir, 'sbom.cdx.json'), JSON.stringify(sbom));
  fs.writeFileSync(path.join(repoDir, 'aibom.cdx.json'), JSON.stringify({ bomFormat: 'CycloneDX', specVersion: '1.6', components: [{ name: 'local-embed-v1', type: 'machine-learning-model' }] }));
  const craAnnex = buildCraTechnicalAnnex({
    productName: opts.productName || path.basename(repoDir), productVersion: '2.0.0', repo: `acme/${path.basename(repoDir)}`, commitSha: COMMIT_SHA,
    sbom, vex: { bomFormat: 'CycloneDX', specVersion: '1.6', vulnerabilities: [] }, sca: { checked: true, findings: [] },
    blockingFindings: verdict === 'BLOCKED' ? 1 : 0, attestationsVerified: 1, secretFindings: 0,
    securityTxtPresent: true, securityMdPresent: true, updateDiffAudited: true,
  }, { generatedAt: '2026-11-28T00:00:00.000Z' });
  fs.writeFileSync(path.join(repoDir, 'cra-annex.dsse.json'), JSON.stringify(signCraAnnex(craAnnex, keys.privateKeyPem)));
  if (opts.writePerRepoPubkey) fs.writeFileSync(path.join(repoDir, 'public.pem'), keys.publicKeyPem);
}

describe('board-audit-brief: executive CISO & board security briefing generator', () => {
  const tempDirs = [];
  const mkDir = (prefix) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix)); tempDirs.push(d); return d; };
  after(() => { for (const d of tempDirs) fs.rmSync(d, { recursive: true, force: true }); });

  it('positive 2-repo signed Ed25519 control: computes Grade A, 100% sig coverage, print-ready HTML, MD, JSON, and valid DSSE', () => {
    const reposDir = mkDir('gt-board-pos-repos-');
    const outDir = path.join(mkDir('gt-board-pos-out-'), 'brief');
    const sharedKeys = generateEd25519PemPair();
    const betaKeys = generateEd25519PemPair();
    const boardKeys = generateEd25519PemPair();
    writeRepoBundle(path.join(reposDir, 'core-api'), sharedKeys);
    writeRepoBundle(path.join(reposDir, 'payments-svc'), betaKeys, { writePerRepoPubkey: true });

    const briefA = buildBoardAuditBrief(reposDir, {
      publicKeyPem: sharedKeys.publicKeyPem, privateKeyPem: boardKeys.privateKeyPem,
      title: 'Q4 CISO Board Security Brief', org: 'Acme Sovereign Corp', generatedAt: '2026-11-28T07:00:00.000Z',
    });
    const briefB = buildBoardAuditBrief(reposDir, {
      publicKeyPem: sharedKeys.publicKeyPem, title: 'Q4 CISO Board Security Brief', org: 'Acme Sovereign Corp', generatedAt: '2026-11-28T07:05:00.000Z',
    });

    assert.equal(briefA.grade, 'A');
    assert.equal(briefA.verdict, 'PASSED');
    assert.equal(briefA.summary.totalRepos, 2);
    assert.equal(briefA.summary.signatureCoveragePct, 100);
    assert.equal(briefA.summary.craCoveragePct, 100);
    assert.equal(briefA.summary.totalSbomComponents, 4);
    assert.equal(briefA.summary.totalAibomComponents, 2);
    assert.equal(briefA.briefDigestSha256, briefB.briefDigestSha256);

    const written = writeBoardAuditBrief(briefA, outDir);
    const html = fs.readFileSync(written.htmlPath, 'utf8');
    const md = fs.readFileSync(written.markdownPath, 'utf8');
    const json = JSON.parse(fs.readFileSync(written.jsonPath, 'utf8'));
    const dsse = JSON.parse(fs.readFileSync(written.dssePath, 'utf8'));

    assert.ok(html.includes(`<meta http-equiv="Content-Security-Policy" content="${PORTAL_CSP}">`));
    assert.ok(html.includes('@media print'));
    assert.ok(!/<script\b/i.test(html), 'zero <script> tags allowed');
    assert.ok(!/localhost|127\.0\.0\.1|https?:\/\//i.test(html), 'zero localhost or external URLs allowed');
    assert.ok(md.includes('`A`') && md.includes(briefA.briefDigestSha256));
    assert.equal(json.grade, 'A');
    assert.equal(json.briefDigestSha256, briefA.briefDigestSha256);

    const verified = verifyBoardAuditBriefDsse(dsse, boardKeys.publicKeyPem);
    assert.equal(verified.ok, true);
    assert.equal(verified.statement.predicateType, BOARD_BRIEF_PREDICATE_TYPE);
    assert.equal(verified.statement.subject[0].digest.sha256, briefA.briefDigestSha256);

    const tampered = structuredClone(dsse);
    const sigBuf = Buffer.from(tampered.signatures[0].sig, 'base64');
    sigBuf[0] ^= 0xff;
    tampered.signatures[0].sig = sigBuf.toString('base64');
    assert.equal(verifyBoardAuditBriefDsse(tampered, boardKeys.publicKeyPem).ok, false);
  });

  it('negative and mixed portfolio control: grading tiers, blocked Grade F, and NOT CHECKED on empty/missing reposDir', () => {
    assert.equal(computePortfolioGrade({ totalRepos: 0 }), 'NOT CHECKED');
    assert.equal(computePortfolioGrade({ totalRepos: 2, passed: 2, blocked: 0, notChecked: 0, signatureCoveragePct: 100 }), 'A');
    assert.equal(computePortfolioGrade({ totalRepos: 5, passed: 4, blocked: 0, advisory: 1, notChecked: 0, signatureCoveragePct: 100 }), 'B');
    assert.equal(computePortfolioGrade({ totalRepos: 2, passed: 1, blocked: 0, notChecked: 1, signatureCoveragePct: 50 }), 'C');
    assert.equal(computePortfolioGrade({ totalRepos: 4, passed: 3, blocked: 1, notChecked: 0, signatureCoveragePct: 100 }), 'D');
    assert.equal(computePortfolioGrade({ totalRepos: 2, passed: 1, blocked: 1, notChecked: 0, signatureCoveragePct: 100 }), 'F');

    const mixedDir = mkDir('gt-board-mixed-');
    const keys = generateEd25519PemPair();
    writeRepoBundle(path.join(mixedDir, 'good-svc'), keys, { verdict: 'PASSED' });
    writeRepoBundle(path.join(mixedDir, 'bad-svc'), keys, { verdict: 'BLOCKED', tamperSignature: true });

    const mixed = buildBoardAuditBrief(mixedDir, { publicKeyPem: keys.publicKeyPem });
    assert.equal(mixed.grade, 'F');
    assert.equal(mixed.verdict, 'BLOCKED');
    assert.equal(mixed.summary.blocked, 1);

    const emptyBrief = buildBoardAuditBrief(mkDir('gt-board-empty-'));
    assert.equal(emptyBrief.grade, 'NOT CHECKED');
    assert.equal(emptyBrief.verdict, 'NOT CHECKED');
    const missingBrief = buildBoardAuditBrief(path.join(mkDir('gt-board-miss-'), 'nope'));
    assert.equal(missingBrief.ok, false);
    assert.equal(missingBrief.verdict, 'NOT CHECKED');
  });

  it('adversarial security control: escapes XSS in --org/--title and refuses symlinked --out and --sign-key', () => {
    const reposDir = mkDir('gt-board-sec-repos-');
    const keys = generateEd25519PemPair();
    const xss = '<script>alert("xss")</script>';
    writeRepoBundle(path.join(reposDir, 'svc-one'), keys);

    const brief = buildBoardAuditBrief(reposDir, { publicKeyPem: keys.publicKeyPem, title: `Brief ${xss}`, org: `Org ${xss}` });
    assert.ok(!/<script\b/i.test(brief.htmlBrief));
    assert.ok(brief.htmlBrief.includes('&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;'));

    const realOut = mkDir('gt-board-sec-realout-');
    const linkOut = path.join(mkDir('gt-board-sec-linkout-'), 'out-link');
    fs.symlinkSync(realOut, linkOut);
    assert.throws(() => writeBoardAuditBrief(brief, linkOut), /symlink/i);

    const keyDir = mkDir('gt-board-sec-key-');
    const realKey = path.join(keyDir, 'priv.pem');
    const linkKey = path.join(keyDir, 'priv-link.pem');
    fs.writeFileSync(realKey, keys.privateKeyPem);
    fs.symlinkSync(realKey, linkKey);
    assert.throws(() => buildBoardAuditBrief(reposDir, { publicKeyPem: keys.publicKeyPem, privateKeyPath: linkKey }), /symlink/i);
  });

  it('end-to-end CLI test: generates signed brief, respects --fail-on-blocked, and exits 2 on NOT CHECKED / symlinked --out', () => {
    const reposDir = mkDir('gt-board-cli-repos-');
    const outDir = path.join(mkDir('gt-board-cli-out-'), 'out');
    const keyDir = mkDir('gt-board-cli-keys-');
    const keys = generateEd25519PemPair();
    const pubPath = path.join(keyDir, 'pub.pem');
    const privPath = path.join(keyDir, 'priv.pem');
    fs.writeFileSync(pubPath, keys.publicKeyPem);
    fs.writeFileSync(privPath, keys.privateKeyPem);
    writeRepoBundle(path.join(reposDir, 'svc-a'), keys);

    const okRun = spawnSync(process.execPath, [
      CLI_PATH, '--repos-dir', reposDir, '--out', outDir, '--pubkey', pubPath, '--sign-key', privPath,
      '--title', 'Board Audit', '--org', 'Acme Corp', '--json',
    ], { encoding: 'utf8' });
    assert.equal(okRun.status, 0, okRun.stderr);
    const parsed = JSON.parse(okRun.stdout);
    assert.equal(parsed.grade, 'A');
    assert.equal(parsed.verdict, 'PASSED');
    assert.equal(parsed.signed, true);
    for (const f of ['board-brief.html', 'board-brief.md', 'board-brief.json', 'board-brief.dsse.json']) {
      assert.ok(fs.existsSync(path.join(outDir, f)), `missing ${f}`);
    }

    writeRepoBundle(path.join(reposDir, 'svc-b'), keys, { verdict: 'BLOCKED' });
    const blockedRun = spawnSync(process.execPath, [
      CLI_PATH, '--repos-dir', reposDir, '--out', outDir, '--pubkey', pubPath, '--fail-on-blocked', '--json',
    ], { encoding: 'utf8' });
    assert.equal(blockedRun.status, 1);
    assert.equal(JSON.parse(blockedRun.stdout).grade, 'F');

    const emptyRun = spawnSync(process.execPath, [CLI_PATH, '--repos-dir', mkDir('gt-board-cli-empty-'), '--out', path.join(outDir, 'empty'), '--json'], { encoding: 'utf8' });
    assert.equal(emptyRun.status, 2);
    assert.equal(JSON.parse(emptyRun.stdout).verdict, 'NOT CHECKED');

    const linkOut = path.join(mkDir('gt-board-cli-link-'), 'symlink-out');
    fs.symlinkSync(outDir, linkOut);
    const symRun = spawnSync(process.execPath, [CLI_PATH, '--repos-dir', reposDir, '--out', linkOut, '--pubkey', pubPath, '--json'], { encoding: 'utf8' });
    assert.equal(symRun.status, 2);
    assert.match(JSON.parse(symRun.stdout).error, /symlink/i);
  });
});
