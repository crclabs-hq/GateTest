'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { makeTempDir, removeTempDir } = require('./helpers/tmp-dir');
const { analyzePathPrefixAllowlist } = require('../src/core/path-prefix-allowlist');

const ROOT = path.resolve(__dirname, '..');
const RESULT_WRITERS = Object.freeze([
  ['src/core/db-governance-auditor.js', 0o644], ['src/core/dora-ict-audit.js', 0o600],
  ['src/core/eu-ai-act-audit.js', 0o644], ['src/core/hipaa-safeguards-audit.js', 0o644],
  ['src/core/iso27001-annex-a-audit.js', 0o644], ['src/core/nist-ssdf-audit.js', 0o644],
  ['src/core/pci-dss-v4-audit.js', 0o644], ['src/core/soc2-evidence.js', 0o644],
]);
const THROWING_WRITERS = Object.freeze([
  ['src/core/compliance-trend-diff.js', 0o644], ['src/core/posture-drift-tracker.js', 0o600],
]);
const ALL_FILES = Object.freeze([...RESULT_WRITERS, ...THROWING_WRITERS].map(([f]) => f));

describe('[GT-S.0] Wave-3 canonical atomic-write delegation', () => {
  it('delegates all 10 modules to atomic-write with 0 local write boilerplate and 0 path-prefix-allowlist findings', () => {
    for (const rel of ALL_FILES) {
      const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
      assert.match(src, /require\(['"]\.\/atomic-write['"]\)/, `${rel} import`);
      assert.equal(/\bfunction\s+(?:atomicWriteNoFollow|writeFileAtomicNoFollow)\s*\(/.test(src), false, `${rel} local writer`);
      assert.equal(/\bfs\.(?:writeFileSync|renameSync|mkdirSync)\s*\(|\bO_EXCL\b/.test(src), false, `${rel} raw write`);
      const res = analyzePathPrefixAllowlist(src, { filePath: rel });
      assert.equal(res.checked && !res.unparsed, true, `${rel} checked`);
      assert.deepEqual(res.findings, [], `${rel} findings`);
    }
  });

  it('enforces modes, /tmp compat, symlink/ancestor/FIFO/dir/invalid-path refusal with 0 side-effect dirs or temp leaks', () => {
    const dir = makeTempDir('gt-s0-w3-');
    const tmpTag = `/tmp/gt-s0-w3-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
    try {
      const victim = path.join(dir, 'victim.txt'); const leafSym = path.join(dir, 'leaf.link');
      const dangTarget = path.join(dir, 'never.txt'); const dangSym = path.join(dir, 'dang.link');
      const realSub = path.join(dir, 'real-sub'); const ancSym = path.join(dir, 'anc-link');
      const fifo = path.join(dir, 'out.fifo'); const fileAsDir = path.join(dir, 'not-a-dir');
      fs.writeFileSync(victim, 'KEEP', 'utf8'); fs.symlinkSync(victim, leafSym); fs.symlinkSync(dangTarget, dangSym);
      fs.mkdirSync(realSub); fs.symlinkSync(realSub, ancSym); fs.writeFileSync(fileAsDir, 'x', 'utf8');
      assert.equal(spawnSync('mkfifo', [fifo], { encoding: 'utf8' }).status, 0);
      const badPaths = ['', '   ', null, undefined, 42, path.join(dir, 'a\0b')];

      for (const [rel, mode] of RESULT_WRITERS) {
        const { atomicWriteNoFollow } = require(path.join(ROOT, rel));
        const okPath = path.join(tmpTag, 'r', path.basename(rel, '.js'), 'out.json');
        const ok = atomicWriteNoFollow(okPath, '{"ok":1}\n');
        assert.equal(ok.ok, true, `${rel} valid`); assert.equal(ok.path, path.resolve(okPath));
        assert.equal(fs.readFileSync(okPath, 'utf8'), '{"ok":1}\n');
        assert.equal(fs.statSync(okPath).mode & 0o777, mode, `${rel} mode`);
        for (const [target, code] of [[leafSym, 'ELOOP'], [dangSym, 'ELOOP'], [path.join(ancSym, 'never-created', 'x.json'), 'ELOOP'], [path.join(fileAsDir, 'x.json'), 'ENOTDIR'], [realSub, 'EISDIR'], [fifo, 'ERR_NON_REGULAR_FILE']]) {
          const r = atomicWriteNoFollow(target, 'BAD'); assert.equal(r.ok, false); assert.equal(r.code, code, `${rel} ${code}`);
        }
        for (const bad of badPaths) { const r = atomicWriteNoFollow(bad, 'x'); assert.equal(r.ok, false); assert.equal(r.code, 'EINVAL'); }
      }
      for (const [rel, mode] of THROWING_WRITERS) {
        const { writeFileAtomicNoFollow } = require(path.join(ROOT, rel));
        const okPath = path.join(tmpTag, 't', path.basename(rel, '.js'), 'out.json');
        assert.equal(writeFileAtomicNoFollow(okPath, '{"ok":2}\n'), path.resolve(okPath));
        assert.equal(fs.statSync(okPath).mode & 0o777, mode, `${rel} mode`);
        assert.throws(() => writeFileAtomicNoFollow(leafSym, 'BAD'), (e) => e.code === 'ELOOP' && /O_NOFOLLOW/i.test(e.message));
        for (const [target, code] of [[dangSym, 'ELOOP'], [path.join(ancSym, 'never-created', 'x.json'), 'ELOOP'], [path.join(fileAsDir, 'x.json'), 'ENOTDIR'], [realSub, 'EISDIR'], [fifo, 'ERR_NON_REGULAR_FILE']]) {
          assert.throws(() => writeFileAtomicNoFollow(target, 'BAD'), { code });
        }
        for (const bad of badPaths) assert.throws(() => writeFileAtomicNoFollow(bad, 'x'), { code: 'EINVAL' });
      }
      assert.equal(fs.readFileSync(victim, 'utf8'), 'KEEP');
      assert.equal(fs.existsSync(dangTarget), false);
      assert.equal(fs.existsSync(path.join(realSub, 'never-created')), false, 'no side-effect dir');
      assert.deepEqual(fs.readdirSync(dir).filter((n) => n.endsWith('.tmp')), []);
    } finally { removeTempDir(dir); fs.rmSync(tmpTag, { recursive: true, force: true }); }
  });
});
