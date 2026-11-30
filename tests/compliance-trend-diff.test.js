'use strict';

const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { TREND_PREDICATE_TYPE, compareComplianceSnapshots, compareSnapshotFiles, verifyComplianceTrendDsse } = require('../src/core/compliance-trend-diff');

const CLI = path.join(__dirname, '..', 'bin', 'gatetest-trend.js');
const tmpDirs = [];
const makeTmpDir = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-trend-test-')); tmpDirs.push(d); return d; };
const genKeypair = () => crypto.generateKeyPairSync('ed25519', { publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
const writeJson = (dir, name, obj) => { const p = path.join(dir, name); fs.writeFileSync(p, `${JSON.stringify(obj, null, 2)}\n`, 'utf8'); return p; };

afterEach(() => { for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

describe('compliance-trend-diff core engine', () => {
  it('positive control: 3 improving snapshots (5 -> 2 -> 0) PASS with Ed25519 DSSE sign/verify', () => {
    const { publicKey, privateKey } = genKeypair();
    const snapshots = [
      { label: '2026-09', timestampIso: '2026-09-01T00:00:00Z', verdict: 'BLOCKED', blockingCount: 5, advisoryCount: 2, notCheckedCount: 0, ruleCounts: { 'sqli:raw': 3, 'xss:dom': 2 }, sbomComponentCount: 40, signatureVerified: true },
      { label: '2026-10', timestampIso: '2026-10-01T00:00:00Z', verdict: 'BLOCKED', blockingCount: 2, advisoryCount: 1, notCheckedCount: 0, ruleCounts: { 'xss:dom': 2 }, sbomComponentCount: 42, signatureVerified: true },
      { label: '2026-11', timestampIso: '2026-11-01T00:00:00Z', verdict: 'PASSED', blockingCount: 0, advisoryCount: 0, notCheckedCount: 0, ruleCounts: {}, sbomComponentCount: 45, signatureVerified: true },
    ];
    const res = compareComplianceSnapshots(snapshots, { privateKeyPem: privateKey });
    assert.equal(res.direction, 'IMPROVING'); assert.equal(res.verdict, 'PASSED'); assert.equal(res.exitCode, 0);
    assert.equal(res.blockingDelta, -5); assert.equal(res.notCheckedDelta, 0); assert.equal(res.signatureRegressions, false);
    assert.deepEqual(res.resolvedRules, ['sqli:raw', 'xss:dom']); assert.deepEqual(res.newlyIntroducedRules, []);
    assert.equal(res.periods.length, 2); assert.match(res.trendDigestSha256, /^[0-9a-f]{64}$/);
    assert.ok(res.markdownReport.includes('Snapshot Timeline'));
    const verified = verifyComplianceTrendDsse(res.dsse, publicKey);
    assert.equal(verified.verified, true); assert.equal(verified.statement.predicateType, TREND_PREDICATE_TYPE);
    assert.equal(compareComplianceSnapshots(snapshots).trendDigestSha256, res.trendDigestSha256);
  });

  it('negative controls: blocking regression (0 -> 2) and signature regression (true -> false) are BLOCKED', () => {
    const reg = compareComplianceSnapshots([
      { label: 'base', timestampIso: '2026-10-01T00:00:00Z', verdict: 'PASSED', blockingCount: 0, advisoryCount: 0, notCheckedCount: 0, ruleCounts: {}, signatureVerified: true },
      { label: 'curr', timestampIso: '2026-11-01T00:00:00Z', verdict: 'BLOCKED', blockingCount: 2, advisoryCount: 0, notCheckedCount: 0, ruleCounts: { 'auth:bypass': 2 }, signatureVerified: true },
    ]);
    assert.equal(reg.direction, 'REGRESSING'); assert.equal(reg.verdict, 'BLOCKED'); assert.equal(reg.exitCode, 1);
    assert.equal(reg.blockingDelta, 2); assert.deepEqual(reg.newlyIntroducedRules, ['auth:bypass']);

    const sigReg = compareComplianceSnapshots([
      { label: 'm1', timestampIso: '2026-10-01T00:00:00Z', verdict: 'PASSED', blockingCount: 0, advisoryCount: 0, notCheckedCount: 0, signatureVerified: true },
      { label: 'm2', timestampIso: '2026-11-01T00:00:00Z', verdict: 'PASSED', blockingCount: 0, advisoryCount: 0, notCheckedCount: 0, signatureVerified: false },
    ]);
    assert.equal(sigReg.signatureRegressions, true); assert.equal(sigReg.verdict, 'BLOCKED'); assert.equal(sigReg.exitCode, 1);
  });

  it('advisory control: coverage drop (notCheckedCount 0 -> 3, blockingCount 0) is ADVISORY', () => {
    const res = compareComplianceSnapshots([
      { label: 'q1', timestampIso: '2026-09-01T00:00:00Z', verdict: 'PASSED', blockingCount: 0, advisoryCount: 0, notCheckedCount: 0, signatureVerified: true },
      { label: 'q2', timestampIso: '2026-10-01T00:00:00Z', verdict: 'PASSED', blockingCount: 0, advisoryCount: 0, notCheckedCount: 3, signatureVerified: true },
    ]);
    assert.equal(res.verdict, 'ADVISORY'); assert.equal(res.exitCode, 0); assert.equal(res.notCheckedDelta, 3);
  });

  it('honesty & adversarial controls: < 2 snapshots, tampered DSSE, and symlink input refused', () => {
    const single = compareComplianceSnapshots([{ label: 'only', timestampIso: '2026-11-01T00:00:00Z', verdict: 'PASSED', blockingCount: 0, advisoryCount: 0, notCheckedCount: 0 }]);
    assert.equal(single.verdict, 'NOT CHECKED'); assert.equal(single.exitCode, 2);

    const { publicKey, privateKey } = genKeypair(); const other = genKeypair();
    const signed = compareComplianceSnapshots([
      { label: 'a', timestampIso: '2026-10-01T00:00:00Z', verdict: 'PASSED', blockingCount: 0, advisoryCount: 0, notCheckedCount: 0 },
      { label: 'b', timestampIso: '2026-11-01T00:00:00Z', verdict: 'PASSED', blockingCount: 0, advisoryCount: 0, notCheckedCount: 0 },
    ], { privateKeyPem: privateKey });
    const decoded = JSON.parse(Buffer.from(signed.dsse.payload, 'base64').toString('utf8'));
    decoded.predicate.verdict = 'BLOCKED';
    const tampered = { ...signed.dsse, payload: Buffer.from(JSON.stringify(decoded), 'utf8').toString('base64') };
    assert.equal(verifyComplianceTrendDsse(tampered, publicKey).verified, false);
    assert.equal(verifyComplianceTrendDsse(signed.dsse, other.publicKey).verified, false);

    const dir = makeTmpDir();
    const realFile = writeJson(dir, 'snap-a.json', { gatetest: { gateStatus: 'PASSED', timestamp: '2026-10-01T00:00:00Z' }, findings: [], notChecked: [] });
    const linkFile = path.join(dir, 'snap-link.json');
    fs.symlinkSync(realFile, linkFile);
    const symRes = compareSnapshotFiles([realFile, linkFile]);
    assert.equal(symRes.verdict, 'NOT CHECKED'); assert.equal(symRes.exitCode, 2);
    assert.ok(symRes.notChecked.some((n) => n.reason.includes('O_NOFOLLOW')));
  });

  it('normalizes GateTest report.json and portal-manifest.json shapes', () => {
    const dir = makeTmpDir();
    const repA = writeJson(dir, 'report-a.json', {
      gatetest: { gateStatus: 'BLOCKED', timestamp: '2026-10-01T00:00:00Z' },
      findings: [{ rule: 'sec:eval', severity: 'error' }], notChecked: [], attestation: { verified: true },
    });
    const portalB = writeJson(dir, 'portal-b.json', {
      title: 'Fleet Nov', generatedAt: '2026-11-01T00:00:00Z', verdict: 'PASSED',
      summary: { totalRepos: 2, passed: 2, blocked: 0, advisory: 0, notChecked: 0, skippedEntries: 0, verifiedSignatures: 2 },
      repos: [{ slug: 'api', sbomCount: 12 }, { slug: 'web', sbomCount: 8 }], notChecked: [],
    });
    const res = compareSnapshotFiles([repA, portalB]);
    assert.equal(res.verdict, 'PASSED');
    assert.equal(res.direction, 'IMPROVING');
    assert.equal(res.blockingDelta, -1);
  });
});

describe('bin/gatetest-trend.js CLI end-to-end', () => {
  it('signs, writes --out, verifies DSSE, and enforces exit codes 0 / 1 / 2', () => {
    const dir = makeTmpDir();
    const { publicKey, privateKey } = genKeypair();
    const privPath = path.join(dir, 'priv.pem'); const pubPath = path.join(dir, 'pub.pem');
    fs.writeFileSync(privPath, privateKey, 'utf8'); fs.writeFileSync(pubPath, publicKey, 'utf8');
    const s1 = writeJson(dir, 's1.json', { label: 'm1', timestampIso: '2026-09-01T00:00:00Z', verdict: 'BLOCKED', blockingCount: 3, advisoryCount: 0, notCheckedCount: 0, signatureVerified: true });
    const s2 = writeJson(dir, 's2.json', { label: 'm2', timestampIso: '2026-10-01T00:00:00Z', verdict: 'PASSED', blockingCount: 0, advisoryCount: 0, notCheckedCount: 0, signatureVerified: true });
    const outPath = path.join(dir, 'trend-out.json');
    const passRun = spawnSync(process.execPath, [CLI, '--snapshots', `${s1},${s2}`, '--sign-key', privPath, '--out', outPath, '--json'], { encoding: 'utf8' });
    assert.equal(passRun.status, 0, passRun.stderr);
    assert.equal(JSON.parse(fs.readFileSync(outPath, 'utf8')).verdict, 'PASSED');
    const verifyOk = spawnSync(process.execPath, [CLI, '--verify', outPath, '--pubkey', pubPath, '--json'], { encoding: 'utf8' });
    assert.equal(verifyOk.status, 0, verifyOk.stderr);
    assert.equal(JSON.parse(verifyOk.stdout).verified, true);
    assert.equal(spawnSync(process.execPath, [CLI, s2, s1, '--json'], { encoding: 'utf8' }).status, 1);
    assert.equal(spawnSync(process.execPath, [CLI, s1, '--json'], { encoding: 'utf8' }).status, 2);
    const symOut = path.join(dir, 'out-link.json'); fs.symlinkSync(outPath, symOut);
    assert.equal(spawnSync(process.execPath, [CLI, s1, s2, '--out', symOut, '--json'], { encoding: 'utf8' }).status, 2);
  });
});
