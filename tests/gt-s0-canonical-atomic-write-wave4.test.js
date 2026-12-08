'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const crypto = require('node:crypto'), fs = require('node:fs'), path = require('node:path');
const { makeTempDir, removeTempDir } = require('./helpers/tmp-dir');
const { analyzePathPrefixAllowlist } = require('../src/core/path-prefix-allowlist');
const { buildBoardAuditBrief, writeBoardAuditBrief } = require('../src/core/board-audit-brief');
const { packageDataRoom } = require('../src/core/dataroom-packager');
const { generateThirdPartyNotices, writeThirdPartyNotices } = require('../src/core/license-notice-generator');
const { writeCompliancePortal } = require('../src/core/sovereign-portal');
const { atomicWriteNoFollow } = require('../src/core/webhook-oauth-auditor');

const ROOT = path.resolve(__dirname, '..');
const WAVE4_FILES = ['src/core/board-audit-brief.js', 'src/core/dataroom-packager.js', 'src/core/license-notice-generator.js', 'src/core/sovereign-portal.js', 'src/core/webhook-oauth-auditor.js'];
const listTmp = (dir) => fs.readdirSync(dir).filter((n) => n.endsWith('.tmp'));

describe('[GT-S.0] canonical atomic-write Wave 4 (final 5 non-DSSE writers)', () => {
  it('enforces anti-accretion and 0 path-prefix-allowlist findings across all 5 Wave 4 modules', () => {
    for (const rel of WAVE4_FILES) {
      const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
      assert.match(src, /require\(['"]\.\/atomic-write['"]\)/, `${rel} must delegate to ./atomic-write`);
      assert.doesNotMatch(src, /\bfunction\s+(?:writeFileAtomic(?:NoFollow)?|atomicWriteNoFollow)\s*\(/, `${rel} duplicate writer`);
      assert.doesNotMatch(src, /fs\.openSync\([^)]*O_EXCL/, `${rel} must not duplicate O_EXCL openSync boilerplate`);
      const res = analyzePathPrefixAllowlist(src, { filePath: rel });
      assert.equal(res.unparsed, false, `${rel} must parse cleanly`);
      assert.equal(res.findings.length, 0, `${rel} must have 0 path-prefix-allowlist findings`);
    }
  });

  it('writes 0o644 incl. /tmp, blocks ancestor/leaf/dangling symlinks (0 dir leaks), FIFO/dir/invalid paths', () => {
    const base = makeTempDir('gt-w4-atomic-'), tmpSub = `/tmp/gt-w4-tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
    try {
      const evDir = path.join(base, 'ev'), reposDir = path.join(base, 'repos'), repoA = path.join(reposDir, 'alpha');
      const realAnc = path.join(base, 'real-anc'), existSub = path.join(realAnc, 'sub'), symAnc = path.join(base, 'sym-anc');
      fs.mkdirSync(evDir, { recursive: true }); fs.mkdirSync(repoA, { recursive: true }); fs.mkdirSync(existSub, { recursive: true });
      fs.symlinkSync(realAnc, symAnc);
      const repJson = JSON.stringify({ gatetest: { gateStatus: 'PASSED', timestamp: '2026-12-08T00:00:00Z' }, findings: [] });
      fs.writeFileSync(path.join(evDir, 'report.json'), repJson); fs.writeFileSync(path.join(repoA, 'report.json'), repJson);
      const brief = buildBoardAuditBrief(reposDir, { generatedAt: '2026-12-08T00:00:00Z' });
      const notices = generateThirdPartyNotices({ bomFormat: 'CycloneDX', specVersion: '1.6', components: [{ name: 'zod', version: '3.24.0', licenses: [{ license: { id: 'MIT' } }] }] });

      const bOut = writeBoardAuditBrief(brief, path.join(tmpSub, 'board'));
      const dOut = packageDataRoom(evDir, path.join(tmpSub, 'dr'), { generatedAt: '2026-12-08T00:00:00Z' });
      const nOut = writeThirdPartyNotices(notices, path.join(tmpSub, 'notices'));
      const pOut = writeCompliancePortal(reposDir, path.join(tmpSub, 'portal'), { generatedAt: '2026-12-08T00:00:00Z' });
      const wFile = path.join(tmpSub, 'wo', 'out.json');
      assert.equal(atomicWriteNoFollow(wFile, '{"ok":true}\n').ok, true);
      assert.equal(Boolean(dOut.outDir) && nOut.ok && pOut.writtenFiles.length >= 3, true);
      for (const f of [bOut.htmlPath, dOut.manifestPath, nOut.files[0], pOut.indexPath, wFile]) {
        assert.equal(fs.statSync(f).mode & 0o777, 0o644); assert.deepEqual(listTmp(path.dirname(f)), []);
      }

      const ancTarget = path.join(symAnc, 'sub', 'never-created');
      assert.throws(() => writeBoardAuditBrief(brief, ancTarget), (e) => e.code === 'ELOOP' && /O_NOFOLLOW/i.test(e.message));
      assert.throws(() => writeCompliancePortal(reposDir, ancTarget), (e) => e.code === 'ELOOP' && /O_NOFOLLOW/i.test(e.message));
      assert.equal(packageDataRoom(evDir, ancTarget).exitCode, 2);
      assert.equal(writeThirdPartyNotices(notices, ancTarget).ok, false);
      assert.equal(atomicWriteNoFollow(path.join(ancTarget, 'a.json'), '{}').ok, false);
      assert.equal(fs.existsSync(path.join(existSub, 'never-created')), false, 'symlink ancestor must create 0 dirs');
      assert.equal(packageDataRoom(evDir, path.join(evDir, 'nested-out')).ok, false);
      assert.equal(fs.existsSync(path.join(evDir, 'nested-out')), false);

      const leafDir = path.join(base, 'leaf'), victim = path.join(base, 'victim.txt'), fifo = path.join(leafDir, 'pipe.fifo'), subDir = path.join(leafDir, 'adir');
      const liveLink = path.join(leafDir, 'live.json'), dangLink = path.join(leafDir, 'dang.json');
      fs.mkdirSync(subDir, { recursive: true }); fs.writeFileSync(victim, 'ORIG');
      fs.symlinkSync(victim, liveLink); fs.symlinkSync(path.join(base, 'missing'), dangLink);
      assert.equal(spawnSync('mkfifo', [fifo]).status, 0);
      for (const bad of [liveLink, dangLink, fifo, subDir, '', '   ', null, path.join(leafDir, 'a\0b')]) assert.equal(atomicWriteNoFollow(bad, 'BAD').ok, false);
      for (const r of ['', '   ', false, 0, null]) assert.equal(atomicWriteNoFollow(path.join(leafDir, 'r.json'), '{}', { realRoot: r }).ok, false);
      assert.equal(fs.readFileSync(victim, 'utf8'), 'ORIG'); assert.equal(fs.existsSync(path.join(base, 'missing')), false);
      assert.throws(() => writeBoardAuditBrief(brief, fifo), { code: 'ENOTDIR' });
      assert.throws(() => writeCompliancePortal(reposDir, fifo), { code: 'ENOTDIR' });
      assert.equal(writeThirdPartyNotices(notices, fifo).ok, false); assert.equal(packageDataRoom(evDir, fifo).ok, false);
      assert.throws(() => writeBoardAuditBrief(brief, 'bad\0dir'), { code: 'EINVAL' });
    } finally { removeTempDir(base); fs.rmSync(tmpSub, { recursive: true, force: true }); }
  });
});
