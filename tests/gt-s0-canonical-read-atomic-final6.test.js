'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { makeTempDir, removeTempDir } = require('./helpers/tmp-dir');
const { analyzePathPrefixAllowlist } = require('../src/core/path-prefix-allowlist');

const ROOT = path.resolve(__dirname, '..');
const MODULES = [
  { rel: 'src/core/compliance-evidence-matrix.js', symCode: 'symlink-disallowed', optsRoot: false, streamingHash: false },
  { rel: 'src/core/fleet-posture-rollup.js', symCode: 'symlink-refused', optsRoot: false, streamingHash: false },
  { rel: 'src/core/quorum-cosign-engine.js', symCode: 'symlink-refused', optsRoot: true, streamingHash: false },
  { rel: 'src/core/sarif-policy-evaluator.js', symCode: 'symlink-refused', optsRoot: false, streamingHash: false },
  { rel: 'src/core/slsa-provenance-verifier.js', symCode: 'symlink-refused', optsRoot: false, streamingHash: true },
  { rel: 'src/core/sovereign-board-bundle.js', symCode: 'symlink-refused', optsRoot: false, streamingHash: false },
];

describe('[GT-S.0] final 6 readRegularFileAtomic -> canonical safe-fs', () => {
  it('enforces anti-accretion and 0 path-prefix-allowlist findings across all 6 modules', () => {
    for (const { rel, streamingHash } of MODULES) {
      const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
      assert.match(src, /require\(['"]\.\/safe-fs['"]\)/, `${rel} must import ./safe-fs`);
      const fnMatch = src.match(/function readRegularFileAtomic\([\s\S]*?\n\}/);
      assert.ok(fnMatch, `${rel} must keep readRegularFileAtomic wrapper`);
      assert.match(fnMatch[0], /readRegularFileNoFollow\(/, `${rel} wrapper must delegate to readRegularFileNoFollow`);
      assert.doesNotMatch(fnMatch[0], /O_NOFOLLOW|openSync|fstatSync|readFileSync|readSync|openRegularNoFollow/, `${rel} wrapper must not duplicate fd boilerplate`);
      if (!streamingHash) assert.doesNotMatch(src, /O_NOFOLLOW|fs\.openSync|fs\.fstatSync|fs\.readSync|openRegularNoFollow/, `${rel} must contain no raw O_NOFOLLOW/readSync boilerplate`);
      const analysis = analyzePathPrefixAllowlist(src, { filePath: rel });
      assert.equal(analysis.unparsed, false, `${rel} must parse cleanly`);
      assert.equal(analysis.findings.length, 0, `${rel} must have 0 path-prefix findings`);
    }
  });

  it('preserves raw binary Buffer fidelity and rejects symlink, dir, oversize, sibling-prefix, and falsy roots', () => {
    const base = makeTempDir('gt-s0-final6-');
    try {
      const proj = path.join(base, 'proj');
      const sibling = path.join(base, 'proj-evil');
      fs.mkdirSync(proj, { recursive: true }); fs.mkdirSync(sibling, { recursive: true });
      const raw = Buffer.from([0x00, 0x01, 0x7f, 0x80, 0xfe, 0xff, 0xc3, 0x28]);
      const [okFile, sibFile, linkFile] = [path.join(proj, 'blob.bin'), path.join(sibling, 'secret.bin'), path.join(proj, 'link.bin')];
      fs.writeFileSync(okFile, raw); fs.writeFileSync(sibFile, raw); fs.symlinkSync(okFile, linkFile);

      for (const { rel, symCode, optsRoot } of MODULES) {
        const { readRegularFileAtomic } = require(path.join(ROOT, rel));
        const ok = readRegularFileAtomic(okFile);
        assert.equal(ok.ok, true, rel);
        assert.ok(Buffer.isBuffer(ok.buffer) && ok.buffer.equals(raw), `${rel} raw binary fidelity`);
        assert.equal(ok.bytes, raw.length, rel);
        if (optsRoot) assert.equal(ok.path, path.resolve(okFile), rel);
        const contained = optsRoot ? readRegularFileAtomic(okFile, { maxBytes: 64, rootDir: proj }) : readRegularFileAtomic(okFile, 64, proj);
        assert.equal(contained.ok, true, `${rel} valid root containment`);
        assert.ok(contained.buffer.equals(raw), `${rel} contained binary fidelity`);
        const sym = readRegularFileAtomic(linkFile);
        assert.equal(sym.ok, false, `${rel} symlink refused`);
        assert.equal(sym.code, symCode, rel);
        assert.equal(readRegularFileAtomic(proj).code, 'not-regular-file', rel);
        const over = optsRoot ? readRegularFileAtomic(okFile, { maxBytes: raw.length - 1 }) : readRegularFileAtomic(okFile, raw.length - 1);
        assert.equal(over.ok, false, rel);
        assert.equal(over.code, 'file-too-large', rel);
        const sib = optsRoot ? readRegularFileAtomic(sibFile, { maxBytes: 64, rootDir: proj }) : readRegularFileAtomic(sibFile, 64, proj);
        assert.equal(sib.ok, false, `${rel} sibling-prefix escape refused`);
        for (const badRoot of ['', '   ', false, 0, null]) {
          const res = optsRoot ? readRegularFileAtomic(okFile, { maxBytes: 64, rootDir: badRoot }) : readRegularFileAtomic(okFile, 64, badRoot);
          assert.equal(res.ok, false, `${rel} falsy root ${String(badRoot)} must fail closed`);
        }
        if (optsRoot) {
          assert.equal(readRegularFileAtomic(okFile, { maxBytes: 64, rootDir: undefined, realRoot: proj }).ok, true);
          assert.equal(readRegularFileAtomic(sibFile, { maxBytes: 64, rootDir: undefined, realRoot: proj }).ok, false);
          assert.equal(readRegularFileAtomic(sibFile, { maxBytes: 64, rootDir: undefined, rootPrefix: proj }).ok, false);
          assert.equal(readRegularFileAtomic(sibFile, { maxBytes: 64, rootDir: undefined }, proj).ok, false);
          assert.equal(readRegularFileAtomic(okFile, { maxBytes: 64, rootDir: undefined, realRoot: '' }).ok, false);
          assert.equal(readRegularFileAtomic(okFile, { maxBytes: 64, rootDir: null, realRoot: proj }).ok, false);
        }
      }
    } finally { removeTempDir(base); }
  });
});
