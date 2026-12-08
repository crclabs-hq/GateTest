'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { makeTempDir, removeTempDir } = require('./helpers/tmp-dir');
const { writeFileAtomic, writeFileAtomicNoFollow } = require('../src/core/atomic-write');
const quorumCosign = require('../src/core/quorum-cosign-engine');
const sovereignGate = require('../src/core/sovereign-gate');
const bootAuditor = require('../src/core/boot-kernel-integrity-auditor');

const MIGRATED_MODULES = [
  'src/core/compliance-evidence-matrix.js',
  'src/core/edge-proxy-posture.js',
  'src/core/fleet-posture-rollup.js',
  'src/core/offline-kev-triage.js',
  'src/core/quorum-cosign-engine.js',
  'src/core/sarif-policy-evaluator.js',
  'src/core/slsa-provenance-verifier.js',
  'src/core/sovereign-board-bundle.js',
  'src/core/sovereign-gate.js',
  'src/core/boot-kernel-integrity-auditor.js',
];

function withTmp(fn) {
  const dir = makeTempDir('gt-atomic-write-');
  try { return fn(dir); } finally { removeTempDir(dir); }
}

const listTmpFiles = (dir) => fs.readdirSync(dir).filter((name) => name.endsWith('.tmp'));

describe('canonical src/core/atomic-write — positive controls', () => {
  it('writes UTF-8, multi-byte emoji/CJK, and Buffer with exact mode (0o600 & 0o644) and 0 temp leaks', () => withTmp((dir) => {
    const utf8Path = path.join(dir, 'unicode.txt');
    const unicodeText = 'GateTest atomic 🚀 日本語 中文 한국어 — café\n';
    const ret1 = writeFileAtomic(utf8Path, unicodeText);
    assert.equal(ret1, path.resolve(utf8Path));
    assert.equal(fs.readFileSync(utf8Path, 'utf8'), unicodeText);
    assert.equal(fs.statSync(utf8Path).mode & 0o777, 0o600);

    const modePath = path.join(dir, 'public.txt');
    writeFileAtomic(modePath, 'public-content\n', 0o644);
    assert.equal(fs.readFileSync(modePath, 'utf8'), 'public-content\n');
    assert.equal(fs.statSync(modePath).mode & 0o777, 0o644);

    const binPath = path.join(dir, 'raw.bin');
    const rawBuf = Buffer.from([0x00, 0x01, 0x7f, 0x80, 0xfe, 0xff]);
    writeFileAtomic(binPath, rawBuf, { mode: 0o600 });
    assert.deepEqual(fs.readFileSync(binPath), rawBuf);

    // Overwrite existing regular file cleanly.
    writeFileAtomic(utf8Path, 'updated-v2\n', { mode: 0o640 });
    assert.equal(fs.readFileSync(utf8Path, 'utf8'), 'updated-v2\n');
    assert.equal(fs.statSync(utf8Path).mode & 0o777, 0o640);
    assert.deepEqual(listTmpFiles(dir), []);
  }));

  it('supports ensureDir, realRoot containment inside root, writeFileAtomicNoFollow, and migrated wrappers', () => withTmp((dir) => {
    const nested = path.join(dir, 'a', 'b', 'nested.json');
    assert.throws(() => writeFileAtomic(nested, '{}'), { code: 'ENOENT' });
    writeFileAtomic(nested, '{"ok":true}\n', { ensureDir: true, realRoot: dir });
    assert.equal(fs.readFileSync(nested, 'utf8'), '{"ok":true}\n');

    const nfPath = path.join(dir, 'nofollow.txt');
    assert.equal(writeFileAtomicNoFollow(nfPath, 'safe\n', '--out'), path.resolve(nfPath));
    assert.equal(fs.readFileSync(nfPath, 'utf8'), 'safe\n');

    const qPath = path.join(dir, 'quorum.json');
    const qRes = quorumCosign.writeFileAtomic(qPath, '{"q":1}\n', { rootDir: dir });
    assert.equal(qRes.path, path.resolve(qPath));
    assert.match(qRes.sha256, /^[0-9a-f]{64}$/);

    const sgPath = path.join(dir, 'gate.json');
    sovereignGate.writeFileAtomic(sgPath, '{"g":1}\n');
    assert.equal(fs.statSync(sgPath).mode & 0o777, 0o644);

    const bootPath = path.join(dir, 'boot-out', 'report.json');
    assert.equal(bootAuditor.writeFileAtomicNoFollow(bootPath, '{"b":1}\n', '--out'), path.resolve(bootPath));
    assert.equal(fs.statSync(bootPath).mode & 0o777, 0o644);
  }));
});

describe('canonical src/core/atomic-write — hostile negative controls', () => {
  it('refuses symlink destination without modifying symlink target and leaves 0 temp files', () => withTmp((dir) => {
    const victim = path.join(dir, 'victim.txt');
    const link = path.join(dir, 'link.txt');
    fs.writeFileSync(victim, 'ORIGINAL-SECRET', 'utf8');
    fs.symlinkSync(victim, link);

    assert.throws(() => writeFileAtomic(link, 'OVERWRITTEN'), { code: 'ELOOP' });
    assert.throws(() => writeFileAtomicNoFollow(link, 'OVERWRITTEN', '--out'), { code: 'ELOOP' });
    assert.equal(fs.readFileSync(victim, 'utf8'), 'ORIGINAL-SECRET');
    assert.deepEqual(listTmpFiles(dir), []);
  }));

  it('refuses symlinked parent directory and directory destination', () => withTmp((dir) => {
    const targetDir = path.join(dir, 'real-dir');
    const symDir = path.join(dir, 'sym-dir');
    fs.mkdirSync(targetDir);
    fs.symlinkSync(targetDir, symDir);

    assert.throws(() => writeFileAtomic(path.join(symDir, 'escape.txt'), 'x'), { code: 'ELOOP' });
    assert.throws(() => writeFileAtomic(path.join(symDir, 'new-sub', 'escape.txt'), 'x', { ensureDir: true }), { code: 'ELOOP' });
    assert.deepEqual(fs.readdirSync(targetDir), []);

    const existingSub = path.join(dir, 'existing-dir');
    fs.mkdirSync(existingSub);
    assert.throws(() => writeFileAtomic(existingSub, 'x'), { code: 'EISDIR' });
    assert.deepEqual(listTmpFiles(dir), []);
  }));

  it('refuses sibling-prefix escape (/tmp/root-evil) and traversal under realRoot without creating dirs', () => withTmp((parent) => {
    const root = path.join(parent, 'root');
    const sibling = path.join(parent, 'root-evil');
    fs.mkdirSync(root);
    fs.mkdirSync(sibling);

    assert.throws(() => writeFileAtomic(path.join(sibling, 'pwn.txt'), 'bad', { realRoot: root }), { code: 'ERR_PATH_ESCAPE' });
    assert.throws(() => writeFileAtomic(path.join(parent, 'root-evil-new', 'pwn.txt'), 'bad', { realRoot: root, ensureDir: true }), { code: 'ERR_PATH_ESCAPE' });
    assert.equal(fs.existsSync(path.join(parent, 'root-evil-new')), false);
    assert.throws(() => writeFileAtomic(path.join(root, '..', 'root-evil', 'pwn.txt'), 'bad', { realRoot: root }), { code: 'ERR_PATH_ESCAPE' });
    assert.throws(() => quorumCosign.writeFileAtomic(path.join(sibling, 'q.json'), '{}', { rootDir: root }), { code: 'SYMLINK_REFUSED' });
    assert.deepEqual(fs.readdirSync(sibling), []);
  }));

  it('refuses NUL-byte, empty, non-string paths, and non-string/Buffer content', () => withTmp((dir) => {
    for (const badPath of ['', '   ', null, undefined, 42, path.join(dir, 'bad\0name.txt')]) {
      assert.throws(() => writeFileAtomic(badPath, 'ok'), { code: 'EINVAL' });
    }
    assert.throws(() => writeFileAtomic(path.join(dir, 'a.txt'), null), TypeError);
    assert.throws(() => writeFileAtomic(path.join(dir, 'a.txt'), { a: 1 }), TypeError);
  }));

  it('handles partial writes cleanly, cleans temp files on write error, and leaks 0 FDs', () => withTmp((dir) => {
    const origWriteSync = fs.writeSync;
    const origOpenSync = fs.openSync;
    const origCloseSync = fs.closeSync;
    let openCount = 0;
    let closeCount = 0;
    try {
      // 1) Partial-write loop: force 3-byte chunks and confirm full payload lands intact.
      fs.writeSync = (fd, buf, offset, len, pos) => origWriteSync(fd, buf, offset, Math.min(3, len), pos);
      const partialPath = path.join(dir, 'partial.txt');
      writeFileAtomic(partialPath, '0123456789abcdef');
      assert.equal(fs.readFileSync(partialPath, 'utf8'), '0123456789abcdef');

      // 2) Forced mid-write error: 0 temp files left behind, 0 leaked FDs across 5 calls.
      fs.openSync = (...args) => { const fd = origOpenSync(...args); openCount += 1; return fd; };
      fs.closeSync = (fd) => { closeCount += 1; return origCloseSync(fd); };
      fs.writeSync = () => { const e = new Error('Simulated ENOSPC'); e.code = 'ENOSPC'; throw e; };
      for (let i = 0; i < 5; i += 1) {
        assert.throws(() => writeFileAtomic(path.join(dir, `fail-${i}.txt`), 'payload'), { code: 'ENOSPC' });
      }
      assert.equal(openCount, 5);
      assert.equal(closeCount, 5);
      assert.deepEqual(listTmpFiles(dir), []);
    } finally {
      fs.writeSync = origWriteSync;
      fs.openSync = origOpenSync;
      fs.closeSync = origCloseSync;
    }
  }));
});

describe('anti-accretion — Doctrine #4 single definition across all 10 migrated modules', () => {
  it('none of the 10 migrated modules declare a local function writeFileAtomic or writeFileAtomicNoFollow', () => {
    const repoRoot = path.resolve(__dirname, '..');
    for (const rel of MIGRATED_MODULES) {
      const src = fs.readFileSync(path.join(repoRoot, rel), 'utf8');
      assert.doesNotMatch(src, /\bfunction\s+writeFileAtomic(?:NoFollow)?\s*\(/, `${rel} must not define a local writeFileAtomic function`);
      assert.match(src, /require\(['"]\.\/atomic-write['"]\)/, `${rel} must import ./atomic-write`);
    }
  });
});
