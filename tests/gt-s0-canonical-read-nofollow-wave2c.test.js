'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { analyzePathPrefixAllowlist } = require('../src/core/path-prefix-allowlist');
const { ContentHashCache } = require('../src/core/content-hash-cache');
const { readRegularFileAtomic: readEvidenceFile } = require('../src/core/evidence-chain-verifier');
const { packageAuditEvidenceBundle, verifyAuditEvidenceBundle } = require('../src/core/sovereign-audit-bundle');
const { scanPolyglotDirectory } = require('../src/core/sovereign-polyglot-dispatch');
const { generateAttestationKeypair } = require('../src/core/merge-attestation');

const ROOT = path.resolve(__dirname, '..');
const FILES = ['src/core/content-hash-cache.js', 'src/core/evidence-chain-verifier.js', 'src/core/sovereign-audit-bundle.js', 'src/core/sovereign-polyglot-dispatch.js'];
const withTmp = (fn) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-s0-w2c-')); try { return fn(d); } finally { fs.rmSync(d, { recursive: true, force: true }); } };

describe('[GT-S.0] Wave 2C canonical safe-fs readRegularFileNoFollow delegation', () => {
  it('enforces anti-accretion and 0 path-prefix-allowlist findings across all 4 modules', () => {
    for (const rel of FILES) {
      const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
      assert.match(src, /require\(['"]\.\/safe-fs['"]\)/, `${rel} must import ./safe-fs`);
      assert.equal(/\bfunction\s+readRegularFileNoFollow\s*\(/.test(src), false, `${rel} local readRegularFileNoFollow`);
      assert.equal(/\bfs\.(readFileSync|readSync)\(\s*fd\b/.test(src), false, `${rel} raw fd read boilerplate`);
      if (rel !== 'src/core/sovereign-audit-bundle.js') {
        assert.equal(/fs\.constants\.O_NOFOLLOW|\bfs\.(openSync|fstatSync)\b/.test(src), false, `${rel} raw O_NOFOLLOW`);
      }
      const res = analyzePathPrefixAllowlist(src, { filePath: rel });
      assert.deepEqual([res.unparsed, res.findings.length], [false, 0], `${rel} path-prefix check`);
    }
  });

  it('preserves raw binary fidelity and rejects symlink, sibling-prefix, falsy root, and oversize', () => withTmp((base) => {
    const [proj, sibling, poly] = ['proj', 'proj-evil', 'poly'].map((n) => path.join(base, n));
    for (const d of [proj, sibling, poly]) fs.mkdirSync(d, { recursive: true });
    const rawBin = Buffer.from([0xff, 0xfe, 0x00, 0x80, 0xc3, 0x28, 0xde, 0xad, 0xbe, 0xef]);
    const binPath = path.join(proj, 'artifact.bin');
    fs.writeFileSync(binPath, rawBin);
    const binRead = readEvidenceFile(binPath, 64, proj);
    assert.ok(binRead.ok && Buffer.isBuffer(binRead.buffer) && binRead.buffer.equals(rawBin));
    assert.equal(crypto.createHash('sha256').update(binRead.buffer).digest('hex'), crypto.createHash('sha256').update(rawBin).digest('hex'));

    const [sibFile, linkFile] = [path.join(sibling, 'secret.json'), path.join(proj, 'link.json')];
    fs.writeFileSync(sibFile, JSON.stringify({ schemaVersion: 1, entries: [] }), 'utf8');
    fs.symlinkSync(sibFile, linkFile);
    assert.deepEqual([
      readEvidenceFile(sibFile, 1024, proj).code, readEvidenceFile(binPath, 1024, '').code,
      readEvidenceFile(linkFile, 1024, proj).code, readEvidenceFile(binPath, 4, proj).code,
    ], ['path-traversal', 'path-traversal', 'symlink-disallowed', 'file-too-large']);

    const cache = new ContentHashCache();
    assert.deepEqual([
      cache.load(linkFile).loaded, cache.load(sibFile, { rootPrefix: proj }).loaded,
      cache.load(sibFile, { rootPrefix: '' }).loaded, cache.load(sibFile, { maxBytes: 4 }).loaded,
    ], [false, false, false, false]);

    const kp = generateAttestationKeypair();
    const bDir = path.join(base, 'bundle');
    packageAuditEvidenceBundle(bDir, { report: { verdict: 'PASSED', findings: [], summary: { filesScanned: 1 } } }, { privateKeyPem: kp.privateKeyPem });
    assert.equal(verifyAuditEvidenceBundle(bDir, kp.publicKeyPem).verdict, 'VERIFIED');
    assert.equal(verifyAuditEvidenceBundle(bDir, kp.publicKeyPem, { maxFileBytes: 16 }).verdict, 'TAMPERED');
    fs.rmSync(path.join(bDir, 'report.md'));
    fs.symlinkSync(sibFile, path.join(bDir, 'report.md'));
    assert.equal(verifyAuditEvidenceBundle(bDir, kp.publicKeyPem).verdict, 'TAMPERED');

    fs.writeFileSync(path.join(poly, 'ok.py'), 'x = 1\n', 'utf8');
    fs.writeFileSync(path.join(poly, 'big.py'), `${'#'.repeat(300)}\n`, 'utf8');
    fs.symlinkSync(sibFile, path.join(poly, 'esc.py'));
    const polyRes = scanPolyglotDirectory(poly, { maxFileBytes: 64 });
    assert.deepEqual(polyRes.scannedFiles, ['ok.py']);
    assert.ok(polyRes.notChecked.some((n) => n.file === 'big.py' && /byte cap/i.test(n.reason)) && polyRes.notChecked.some((n) => n.file === 'esc.py' && /escape|symlink/i.test(n.reason)));
  }));
});
