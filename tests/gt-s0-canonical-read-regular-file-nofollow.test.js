'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { readRegularFileNoFollow } = require('../src/core/safe-fs');
const { analyzePathPrefixAllowlist } = require('../src/core/path-prefix-allowlist');

const ROOT = path.resolve(__dirname, '..');
const MIGRATED_FILES = Object.freeze([
  'src/core/cloud-iam-policy-auditor.js',
  'src/core/compliance-crosswalk.js',
  'src/core/data-retention-policy-auditor.js',
  'src/core/license-offline-resolve.js',
  'src/core/oci-hardening-attestor.js',
  'src/core/security-baseline-ratchet.js',
  'src/core/webhook-oauth-auditor.js',
  'src/core/wp-config-hardening-auditor.js',
  'src/core/wp-release-certifier.js',
]);

function withTempSandbox(fn) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-s0-nofollow-'));
  try {
    return fn(base);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
}

describe('[GT-S.0] canonical safe-fs readRegularFileNoFollow', () => {
  it('reads regular files within cap and rejects oversized, directory, and invalid inputs', () => {
    withTempSandbox((base) => {
      const okFile = path.join(base, 'policy.json');
      const body = '{"ok":true}\n';
      fs.writeFileSync(okFile, body, 'utf8');

      const exact = readRegularFileNoFollow(okFile, Buffer.byteLength(body));
      assert.equal(exact.ok, true);
      assert.equal(exact.content, body);
      assert.equal(exact.size, Buffer.byteLength(body));
      assert.equal(exact.bytes, Buffer.byteLength(body));
      assert.ok(Buffer.isBuffer(exact.buffer));
      assert.equal(exact.buffer.toString('utf8'), body);

      const emptyFile = path.join(base, 'empty.txt');
      fs.writeFileSync(emptyFile, '', 'utf8');
      const zeroCap = readRegularFileNoFollow(emptyFile, 0);
      assert.equal(zeroCap.ok, true);
      assert.equal(zeroCap.content, '');
      assert.equal(zeroCap.size, 0);

      const over = readRegularFileNoFollow(okFile, Buffer.byteLength(body) - 1);
      assert.equal(over.ok, false);
      assert.equal(over.reason, 'file-too-large');
      assert.equal(over.code, 'EFBIG');

      // Multi-chunk read (> 64KB scratch buffer) succeeds within cap and fails above cap
      const multiChunk = 'x'.repeat(80 * 1024);
      const bigFile = path.join(base, 'chunked.txt');
      fs.writeFileSync(bigFile, multiChunk, 'utf8');
      const chunkOk = readRegularFileNoFollow(bigFile, 80 * 1024);
      assert.equal(chunkOk.ok, true);
      assert.equal(chunkOk.size, 80 * 1024);
      assert.equal(chunkOk.content, multiChunk);
      const chunkOver = readRegularFileNoFollow(bigFile, 80 * 1024 - 1);
      assert.equal(chunkOver.ok, false);
      assert.equal(chunkOver.reason, 'file-too-large');

      const dirRes = readRegularFileNoFollow(base, 1024);
      assert.equal(dirRes.ok, false);
      assert.equal(dirRes.reason, 'not-regular-file');

      for (const badPath of ['', '   ', null, undefined, 42, `${okFile}\0.txt`]) {
        const res = readRegularFileNoFollow(badPath, 1024);
        assert.equal(res.ok, false);
        assert.equal(res.reason, 'invalid-path');
      }

      for (const badCap of [-1, Number.NaN, Number.POSITIVE_INFINITY, '1024']) {
        const res = readRegularFileNoFollow(okFile, badCap);
        assert.equal(res.ok, false);
        assert.equal(res.reason, 'invalid-max-bytes');
      }
    });
  });

  it('refuses leaf symlinks and internal directory symlinks under rootPrefix', () => {
    withTempSandbox((base) => {
      const proj = path.join(base, 'proj');
      const realSub = path.join(proj, 'real-sub');
      fs.mkdirSync(realSub, { recursive: true });
      const target = path.join(realSub, 'data.json');
      fs.writeFileSync(target, '{"secret":1}', 'utf8');

      const leafLink = path.join(proj, 'leaf-link.json');
      fs.symlinkSync(target, leafLink);
      const leafRes = readRegularFileNoFollow(leafLink, 1024);
      assert.equal(leafRes.ok, false);
      assert.equal(leafRes.reason, 'symlink-refused');
      assert.equal(leafRes.code, 'ELOOP');

      const leafContained = readRegularFileNoFollow(leafLink, 1024, proj);
      assert.equal(leafContained.ok, false);
      assert.equal(leafContained.reason, 'symlink-refused');

      const internalDirLink = path.join(proj, 'link-sub');
      fs.symlinkSync(realSub, internalDirLink);
      const viaInternalLink = readRegularFileNoFollow(path.join(internalDirLink, 'data.json'), 1024, proj);
      assert.equal(viaInternalLink.ok, false);
      assert.equal(viaInternalLink.reason, 'symlink-refused');
      assert.equal(viaInternalLink.code, 'ELOOP');
    });
  });

  it('blocks sibling-directory prefix bypass and fails closed on falsy/invalid rootPrefix', () => {
    withTempSandbox((base) => {
      const proj = path.join(base, 'proj');
      const sibling = path.join(base, 'proj-evil');
      fs.mkdirSync(proj, { recursive: true });
      fs.mkdirSync(sibling, { recursive: true });

      const insideFile = path.join(proj, 'ok.json');
      const siblingFile = path.join(sibling, 'secret.json');
      fs.writeFileSync(insideFile, '{"ok":1}', 'utf8');
      fs.writeFileSync(siblingFile, '{"stolen":1}', 'utf8');

      // Control: sibling directory sharing prefix without trailing sep MUST fail closed
      const sibRes = readRegularFileNoFollow(siblingFile, 1024, proj);
      assert.equal(sibRes.ok, false);
      assert.equal(sibRes.reason, 'path-escape-refused');

      // Control: falsy non-null/undefined, non-string, file, or missing rootPrefix MUST fail closed
      for (const badRoot of ['', '   ', false, 0, Number.NaN, {}, insideFile, path.join(base, 'does-not-exist')]) {
        const res = readRegularFileNoFollow(insideFile, 1024, badRoot);
        assert.equal(res.ok, false, `rootPrefix=${String(badRoot)} must fail closed`);
        assert.equal(res.reason, 'path-escape-refused');
      }

      // Control: explicit null / undefined opts out of rootPrefix containment
      assert.equal(readRegularFileNoFollow(siblingFile, 1024, null).ok, true);
      assert.equal(readRegularFileNoFollow(siblingFile, 1024, undefined).ok, true);
    });
  });

  it('allows legitimate ..dot.json and ..dotdir/file.json under a symlinked ancestor root', () => {
    withTempSandbox((base) => {
      const realParent = path.join(base, 'real-parent');
      const proj = path.join(realParent, 'proj');
      const dotDir = path.join(proj, '..dotdir');
      fs.mkdirSync(dotDir, { recursive: true });
      fs.writeFileSync(path.join(proj, '..dot.json'), '{"dot":true}', 'utf8');
      fs.writeFileSync(path.join(dotDir, 'file.json'), '{"nested":true}', 'utf8');

      // Simulates macOS /var -> /private/var symlinked ancestor on every OS
      const aliasParent = path.join(base, 'alias-parent');
      fs.symlinkSync(realParent, aliasParent);
      const aliasProj = path.join(aliasParent, 'proj');

      const r1 = readRegularFileNoFollow(path.join(aliasProj, '..dot.json'), 1024, aliasProj);
      assert.equal(r1.ok, true);
      assert.equal(r1.content, '{"dot":true}');

      const r2 = readRegularFileNoFollow(path.join(aliasProj, '..dotdir', 'file.json'), 1024, aliasProj);
      assert.equal(r2.ok, true);
      assert.equal(r2.content, '{"nested":true}');
    });
  });

  it('verifies all 9 Wave-1 modules deduplicated local readRegularFileNoFollow with 0 path-prefix findings', () => {
    for (const rel of ['src/core/safe-fs.js', ...MIGRATED_FILES]) {
      const source = fs.readFileSync(path.join(ROOT, rel), 'utf8');
      if (rel !== 'src/core/safe-fs.js') {
        assert.equal(
          /\bfunction\s+readRegularFileNoFollow\s*\(/.test(source),
          false,
          `${rel} must not define a local function readRegularFileNoFollow(`,
        );
      }
      const analysis = analyzePathPrefixAllowlist(source, { filePath: rel });
      assert.equal(analysis.unparsed, false, `${rel} must parse cleanly`);
      assert.equal(analysis.findings.length, 0, `${rel} must have 0 path-prefix-allowlist findings`);
    }
  });
});
