'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const crypto = require('node:crypto'), fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { analyzePathPrefixAllowlist } = require('../src/core/path-prefix-allowlist');

const ROOT = path.resolve(__dirname, '..');
const TARGETS = [
  ['dr', 'src/core/dr-backup-verifier.js', 'readTextSafe', 'writeTextAtomicNoFollow', 0o600],
  ['forensic', 'src/core/forensic-ir-packager.js', 'readFileNoFollow', 'writeFileAtomicNoFollow', 0o644],
  ['gql', 'src/core/graphql-security-auditor.js', 'readTextSafe', 'writeTextAtomicNoFollow', 0o600],
  ['sso', 'src/core/saml-scim-sso-auditor.js', 'readRegularFileNoFollow', 'writeTextAtomicNoFollow', 0o600],
  ['host', 'src/core/systemd-cron-auditor.js', 'readTextSafe', 'writeTextAtomicNoFollow', 0o600],
  ['vpn', 'src/core/vpn-bastion-auditor.js', 'readFileNoFollow', 'writeFileAtomicNoFollow', 0o644],
  ['wp', 'src/core/wp-config-hardening-auditor.js', 'readRegularFileNoFollow', 'writeTextAtomicNoFollow', 0o600],
];

describe('[GT-S.0] Wave-P3 final 7 atomic-write + safe-fs unification', () => {
  it('leaves ZERO local writeFileAtomicNoFollow/writeTextAtomicNoFollow definitions in src/core/ and 0 path-prefix findings', () => {
    const coreDir = path.join(ROOT, 'src/core');
    for (const name of fs.readdirSync(coreDir).filter((n) => n.endsWith('.js') && n !== 'atomic-write.js')) {
      const src = fs.readFileSync(path.join(coreDir, name), 'utf8');
      assert.doesNotMatch(src, /\bfunction\s+write(?:File|Text)AtomicNoFollow\s*\(/, `src/core/${name} duplicate atomic writer`);
    }
    for (const [, rel] of TARGETS) {
      const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
      assert.match(src, /require\(['"]\.\/atomic-write['"]\)/, `${rel} imports atomic-write`);
      assert.match(src, /require\(['"]\.\/safe-fs['"]\)/, `${rel} imports safe-fs`);
      assert.doesNotMatch(src, /\bfunction\s+openNoFollow\s*\(/, `${rel} local openNoFollow`);
      assert.doesNotMatch(src, /\bfs\.(?:readSync|readFileSync|writeFileSync|renameSync|mkdirSync)\s*\(/, `${rel} raw fs I/O`);
      const res = analyzePathPrefixAllowlist(src, { filePath: rel });
      assert.equal(res.checked && !res.unparsed, true, `${rel} parsed cleanly`);
      assert.deepEqual(res.findings, [], `${rel} path-prefix-allowlist findings`);
    }
  });

  it('enforces symlink-parent (0 mkdir), symlink-leaf, FIFO, Darwin root containment & zero-size-oracle contracts across all 7', () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-s0-final7-'));
    const macTmp = `/tmp/gt-s0-final7-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
    try {
      const proj = path.join(base, 'proj'), symProj = path.join(base, 'sym-proj'), evil = path.join(base, 'proj-evil');
      const realSub = path.join(proj, 'sub'), symDir = path.join(proj, 'symdir'), victim = path.join(base, 'victim.txt');
      const liveLeaf = path.join(proj, 'live.txt'), dangLeaf = path.join(proj, 'dang.txt'), fifo = path.join(proj, 'p.fifo');
      fs.mkdirSync(realSub, { recursive: true }); fs.mkdirSync(evil, { recursive: true }); fs.mkdirSync(macTmp, { recursive: true });
      const dataFile = path.join(realSub, 'data.txt'), bigEvil = path.join(evil, 'big.txt'), macFile = path.join(macTmp, 'a.txt');
      fs.writeFileSync(dataFile, 'hello-world'); fs.writeFileSync(bigEvil, 'X'.repeat(256));
      fs.writeFileSync(victim, 'KEEP'); fs.writeFileSync(macFile, 'tmp-ok');
      fs.symlinkSync(proj, symProj); fs.symlinkSync(realSub, symDir);
      fs.symlinkSync(victim, liveLeaf); fs.symlinkSync(path.join(base, 'never-created.txt'), dangLeaf);
      assert.equal(spawnSync('mkfifo', [fifo]).status, 0);

      for (const [key, rel, readFn, writeFn, mode] of TARGETS) {
        const mod = require(path.join(ROOT, rel));
        const w = mod[writeFn], out = path.join(macTmp, key, 'out.json');
        assert.equal(w(out, '{"ok":true}\n', { realRoot: undefined, rootDir: macTmp }), path.resolve(out));
        assert.equal(fs.statSync(out).mode & 0o777, mode, `${key} file mode`);
        assert.deepEqual(fs.readdirSync(path.dirname(out)).filter((n) => n.endsWith('.tmp')), []);
        assert.throws(() => w(liveLeaf, 'BAD'), { code: 'ELOOP' });
        assert.throws(() => w(dangLeaf, 'BAD'), { code: 'ELOOP' });
        assert.throws(() => w(path.join(symDir, 'no-mkdir', 'x.json'), 'BAD'), { code: 'ELOOP' });
        assert.equal(fs.existsSync(path.join(realSub, 'no-mkdir')), false, `${key} symlink-parent creates 0 dirs`);
        assert.throws(() => w(realSub, 'BAD'), { code: 'EISDIR' });
        assert.throws(() => w(fifo, 'BAD'), { code: 'ERR_NON_REGULAR_FILE' });
        assert.throws(() => w(path.join(evil, 'no-esc', 'x.json'), 'BAD', { rootDir: proj }), { code: 'ERR_PATH_ESCAPE' });
        assert.equal(fs.existsSync(path.join(evil, 'no-esc')), false, `${key} escape creates 0 dirs`);
        for (const bad of ['', '   ', false, 0, null]) assert.throws(() => w(path.join(proj, `${key}.json`), '{}', { rootDir: bad }), { code: 'EINVAL' });

        if (readFn === 'readTextSafe') {
          assert.equal(mod.readTextSafe(macFile, { rootReal: fs.realpathSync(macTmp) }).ok, true);
          assert.equal(mod.readTextSafe(path.join(symProj, 'sub', 'data.txt'), { rootReal: symProj }).ok, true);
          assert.equal(mod.readTextSafe(path.join(symProj, 'symdir', 'data.txt'), { rootReal: symProj }).code, 'SYMLINK_REJECTED');
          assert.equal(mod.readTextSafe(bigEvil, { maxBytes: 8, rootReal: proj }).code, 'PATH_ESCAPE', `${key} zero size oracle`);
          assert.equal(mod.readTextSafe(dataFile, { maxBytes: 4, rootReal: proj }).code, 'FILE_TOO_LARGE');
          assert.equal(mod.readTextSafe(fifo).code, 'NOT_A_FILE');
        } else if (readFn === 'readFileNoFollow') {
          assert.equal(mod.readFileNoFollow(macFile, 'f', 1024, fs.realpathSync(macTmp)).content, 'tmp-ok');
          assert.equal(mod.readFileNoFollow(path.join(symProj, 'sub', 'data.txt'), 'f', 1024, symProj).content, 'hello-world');
          assert.throws(() => mod.readFileNoFollow(path.join(symProj, 'symdir', 'data.txt'), 'f', 1024, symProj), { code: 'ELOOP' });
          assert.throws(() => mod.readFileNoFollow(liveLeaf, 'f', 1024, proj), { code: 'ELOOP' });
          assert.throws(() => mod.readFileNoFollow(bigEvil, 'f', 8, proj), { code: 'EACCES' }, `${key} zero size oracle`);
          assert.throws(() => mod.readFileNoFollow(dataFile, 'f', 4, proj), { code: 'EFBIG' });
          assert.throws(() => mod.readFileNoFollow(fifo, 'f', 1024), { code: 'EINVAL' });
          for (const bad of ['', '   ', false, 0]) assert.throws(() => mod.readFileNoFollow(dataFile, 'f', 1024, bad), { code: 'EACCES' });
        } else {
          assert.equal(mod.readRegularFileNoFollow(macFile, 1024, fs.realpathSync(macTmp)).ok, true);
          assert.equal(mod.readRegularFileNoFollow(path.join(symProj, 'sub', 'data.txt'), 1024, symProj).ok, true);
          assert.equal(mod.readRegularFileNoFollow(path.join(symProj, 'symdir', 'data.txt'), 1024, symProj).code, 'ELOOP');
          assert.equal(mod.readRegularFileNoFollow(bigEvil, 8, proj).code, 'EACCES', `${key} zero size oracle`);
          assert.equal(mod.readRegularFileNoFollow(dataFile, 4, proj).code, 'EFBIG');
          assert.equal(mod.readRegularFileNoFollow(fifo, 1024).ok, false);
          for (const bad of ['', '   ', false, 0]) assert.equal(mod.readRegularFileNoFollow(dataFile, 1024, bad).ok, false);
        }
      }
      assert.equal(fs.readFileSync(victim, 'utf8'), 'KEEP');
      assert.equal(fs.existsSync(path.join(base, 'never-created.txt')), false);

      // End-to-end auditor behavioral parity under symlinked workspace root
      const vpnDir = path.join(proj, 'vpn'), wpDir = path.join(proj, 'wp'), ssoDir = path.join(proj, 'sso'), irDir = path.join(proj, 'ir');
      for (const d of [vpnDir, wpDir, ssoDir, irDir]) fs.mkdirSync(d, { recursive: true });
      fs.writeFileSync(path.join(vpnDir, 'wg0.conf'), '[Interface]\nPrivateKey = <redacted>\n[Peer]\nPresharedKey = <psk>\nAllowedIPs = 10.0.0.2/32\n');
      fs.writeFileSync(path.join(wpDir, 'wp-config.php'), "<?php\ndefine('WP_DEBUG', false);\ndefine('DISALLOW_FILE_EDIT', true);\ndefine('FORCE_SSL_ADMIN', true);\n");
      fs.writeFileSync(path.join(ssoDir, 'scim.json'), JSON.stringify({ endpoint: 'https://idp.example.com/scim', bearerToken: '${SCIM_TOKEN}', allowedIpCidrs: ['203.0.113.1/32'], tokenRotationDays: 30 }));
      fs.symlinkSync(evil, path.join(ssoDir, 'escaped-subdir'));
      fs.writeFileSync(path.join(irDir, 'event.log'), '2026-12-08T00:00:00Z ok\n');

      const { auditVpnPosture } = require('../src/core/vpn-bastion-auditor');
      const { auditWordPressHardening } = require('../src/core/wp-config-hardening-auditor');
      const { auditSamlScimSso } = require('../src/core/saml-scim-sso-auditor');
      const { buildForensicBundle, verifyForensicBundle } = require('../src/core/forensic-ir-packager');
      assert.equal(auditVpnPosture(path.join(symProj, 'vpn')).status, 'PASSED');
      assert.equal(auditWordPressHardening(path.join(symProj, 'wp')).status, 'PASSED');
      const ssoRep = auditSamlScimSso(path.join(symProj, 'sso'));
      assert.equal(ssoRep.status, 'PASSED');
      assert.equal(ssoRep.notChecked.some((n) => n.file === 'escaped-subdir' && /symlink/i.test(n.reason)), true);
      const bundle = buildForensicBundle(path.join(symProj, 'ir'), { incidentId: 'INC-1', collector: 'ops' });
      assert.equal(bundle.status, 'PASSED');
      assert.equal(verifyForensicBundle(bundle, path.join(symProj, 'ir')).counts.blocking, 0);
      fs.unlinkSync(path.join(irDir, 'event.log')); fs.symlinkSync(victim, path.join(irDir, 'event.log'));
      assert.equal(verifyForensicBundle(bundle, path.join(symProj, 'ir')).status, 'BLOCKED');
    } finally { fs.rmSync(base, { recursive: true, force: true }); fs.rmSync(macTmp, { recursive: true, force: true }); }
  });
});
