'use strict';

const { describe, it } = require('node:test'), assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const crypto = require('node:crypto'), fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { analyzePathPrefixAllowlist } = require('../src/core/path-prefix-allowlist');
const ROOT = path.resolve(__dirname, '..');
const MODS = [
  ['ci', 'src/core/ci-workflow-posture.js', 'readTextSafe', null],
  ['dr', 'src/core/dr-backup-verifier.js', 'readTextSafe', 'writeTextAtomicNoFollow'],
  ['env', 'src/core/env-secrets-hygiene.js', 'readRegularFileNoFollow', 'writeJsonAtomicNoFollow'],
  ['gql', 'src/core/graphql-security-auditor.js', 'readTextSafe', 'writeTextAtomicNoFollow'],
  ['cli', 'src/core/sovereign-posture-cli.js', null, null],
  ['host', 'src/core/systemd-cron-auditor.js', 'readTextSafe', 'writeTextAtomicNoFollow'],
];

describe('[GT-S.0] Wave-P2 canonical safe-fs + atomic-write unification', () => {
  it('verifies all 6 modules delegate to safe-fs/atomic-write with 0 path-prefix-allowlist findings', () => {
    for (const [key, rel] of MODS) {
      const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
      assert.match(src, /require\(['"]\.\/safe-fs['"]\)/, `${rel} imports safe-fs`);
      if (key !== 'ci') assert.match(src, /require\(['"]\.\/atomic-write['"]\)/, `${rel} imports atomic-write`);
      assert.equal(/\bfunction\s+openNoFollow\s*\(/.test(src), false, `${rel} local openNoFollow`);
      assert.equal(/\bfs\.(?:readSync|readFileSync|writeFileSync|renameSync)\s*\(/.test(src), false, `${rel} raw fs I/O`);
      const res = analyzePathPrefixAllowlist(src, { filePath: rel });
      assert.equal(res.checked && !res.unparsed, true, `${rel} parsed`);
      assert.deepEqual(res.findings, [], `${rel} path-prefix-allowlist findings`);
    }
  });

  it('enforces symlink, ancestor, FIFO, cap, sibling-escape, raw-binary, /tmp & falsy-root contracts across all 6 modules', () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-s0-p2-'));
    const macTmp = `/tmp/gt-s0-p2-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
    try {
      const proj = path.join(base, 'proj'), symProj = path.join(base, 'sym-proj'), evil = path.join(base, 'proj-evil'), realSub = path.join(proj, 'sub');
      const symDir = path.join(proj, 'symdir'), symLeaf = path.join(proj, 'leaf.txt'), fifo = path.join(proj, 'p.fifo');
      fs.mkdirSync(realSub, { recursive: true }); fs.mkdirSync(evil, { recursive: true }); fs.mkdirSync(macTmp, { recursive: true });
      const rawBin = Buffer.from([0x6f, 0x6b, 0xff, 0xfe, 0x0a]);
      const binFile = path.join(realSub, 'raw.bin'), evilFile = path.join(evil, 'secret.txt'), macFile = path.join(macTmp, 'a.txt');
      fs.writeFileSync(binFile, rawBin); fs.writeFileSync(evilFile, 'secret'); fs.writeFileSync(macFile, 'tmp-ok');
      fs.symlinkSync(proj, symProj); fs.symlinkSync(realSub, symDir); fs.symlinkSync(evilFile, symLeaf);
      assert.equal(spawnSync('mkfifo', [fifo]).status, 0);
      const expectedSha = crypto.createHash('sha256').update(rawBin).digest('hex');

      for (const [key, rel, readFn, writeFn] of MODS) {
        const mod = require(path.join(ROOT, rel));
        if (readFn === 'readTextSafe') {
          const ok = mod.readTextSafe(binFile, { rootReal: fs.realpathSync(proj) });
          assert.equal(ok.ok && ok.sha256 === expectedSha, true, `${key} raw binary read`);
          assert.equal(mod.readTextSafe(macFile, { rootReal: fs.realpathSync(macTmp) }).ok, true, `${key} /tmp realRoot`);
          assert.equal(mod.readTextSafe(path.join(symProj, 'sub', 'raw.bin'), { rootReal: symProj }).ok && mod.readTextSafe(path.join(symProj, 'symdir', 'raw.bin'), { rootReal: symProj }).code === 'SYMLINK_REJECTED', true, `${key} symProj`);
          assert.equal(mod.readTextSafe(binFile, { rootReal: undefined, rootDir: proj }).ok, true, `${key} fallback root`);
          assert.equal(mod.readTextSafe(binFile, { maxBytes: 2 }).code, 'FILE_TOO_LARGE');
          assert.equal(mod.readTextSafe(symLeaf, { rootReal: proj }).code, 'SYMLINK_REJECTED');
          assert.equal(mod.readTextSafe(path.join(symDir, 'raw.bin'), { rootReal: proj }).code, 'SYMLINK_REJECTED');
          assert.equal(mod.readTextSafe(realSub).code === 'NOT_A_FILE' && mod.readTextSafe(fifo).code === 'NOT_A_FILE', true);
          assert.equal(mod.readTextSafe(evilFile, { rootReal: proj }).code, 'PATH_ESCAPE');
          for (const bad of ['', '   ', false, 0, null]) assert.equal(mod.readTextSafe(binFile, { rootReal: bad }).ok, false);
        } else if (readFn === 'readRegularFileNoFollow') {
          const ok = mod.readRegularFileNoFollow(binFile, 1024, fs.realpathSync(proj));
          assert.equal(ok.ok && ok.buf.equals(rawBin) && mod.readRegularFileNoFollow(path.join(symProj, 'sub', 'raw.bin'), 1024, symProj).ok && mod.readRegularFileNoFollow(path.join(symProj, 'symdir', 'raw.bin'), 1024, symProj).code === 'ELOOP', true);
          assert.equal(mod.readRegularFileNoFollow(binFile, 2, proj).code, 'EFBIG');
          assert.equal(mod.readRegularFileNoFollow(symLeaf, 1024, proj).code === 'ELOOP' && mod.readRegularFileNoFollow(path.join(symDir, 'raw.bin'), 1024, proj).code === 'ELOOP', true);
          assert.equal(mod.readRegularFileNoFollow(realSub, 1024).ok || mod.readRegularFileNoFollow(fifo, 1024).ok, false);
          assert.equal(mod.readRegularFileNoFollow(evilFile, 1024, proj).code, 'EACCES');
          for (const bad of ['', '   ', false, 0]) assert.equal(mod.readRegularFileNoFollow(binFile, 1024, bad).ok, false);
        }
        if (writeFn) {
          const w = mod[writeFn], payload = key === 'env' ? { ok: true } : '{"ok":true}\n', out = path.join(macTmp, key, 'out.json');
          assert.equal(w(out, payload, { realRoot: undefined, rootDir: macTmp }), path.resolve(out));
          assert.equal(fs.statSync(out).mode & 0o777, 0o600);
          assert.throws(() => w(symLeaf, payload), { code: 'ELOOP' });
          assert.throws(() => w(path.join(symDir, 'no-mkdir', 'x.json'), payload), { code: 'ELOOP' });
          assert.equal(fs.existsSync(path.join(realSub, 'no-mkdir')), false, `${key} zero side-effect mkdir`);
          assert.throws(() => w(realSub, payload), { code: 'EISDIR' }); assert.throws(() => w(fifo, payload), { code: 'ERR_NON_REGULAR_FILE' });
          assert.throws(() => w(path.join(evil, 'no-esc', 'x.json'), payload, { rootDir: proj }), { code: 'ERR_PATH_ESCAPE' });
          assert.equal(fs.existsSync(path.join(evil, 'no-esc')), false);
          for (const bad of ['', '   ', false, 0, null]) assert.throws(() => w(path.join(proj, `${key}.json`), payload, { rootDir: bad }), { code: 'EINVAL' });
        }
      }
      const { runPostureCliCommand } = require(path.join(ROOT, 'src/core/sovereign-posture-cli.js')), snap = path.join(proj, 'snap.json');
      fs.writeFileSync(snap, JSON.stringify({ target: 'https://a.invalid', mode: 'offline-snapshot', headers: { 'x-content-type-options': 'nosniff' } }));
      assert.equal(runPostureCliCommand('web-posture', ['--snapshot', 'snap.json', '--out', 'ok.json', '--json'], { baseDir: proj }).exitCode <= 1, true);
      assert.equal(runPostureCliCommand('web-posture', ['--snapshot', 'snap.json', '--out', 'out-sym.json', '--json'], { baseDir: symProj }).exitCode <= 1 && (fs.statSync(path.join(proj, 'ok.json')).mode & 0o777) === 0o600 && (fs.statSync(path.join(proj, 'out-sym.json')).mode & 0o777) === 0o600, true);
      for (const outArg of ['leaf.txt', 'symdir/x.json', 'p.fifo']) assert.equal(runPostureCliCommand('web-posture', ['--snapshot', 'snap.json', '--out', outArg, '--json'], { baseDir: symProj }).exitCode, 2);
      assert.equal(runPostureCliCommand('web-posture', ['--snapshot', 'symdir/raw.bin', '--json'], { baseDir: symProj }).exitCode, 2);
      for (const bad of ['', '   ', false, 0, null]) assert.equal(runPostureCliCommand('web-posture', ['--snapshot', snap, '--json'], { baseDir: bad }).exitCode, 2);
    } finally { fs.rmSync(base, { recursive: true, force: true }); fs.rmSync(macTmp, { recursive: true, force: true }); }
  });
});
