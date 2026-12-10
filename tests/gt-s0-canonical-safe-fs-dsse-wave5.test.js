'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const TARGETS = [
  { file: 'src/core/artifact-signing-policy-auditor.js', fn: 'readTextSafe', style: 'opts', sym: 'SYMLINK_REJECTED', notFile: 'NOT_A_FILE', big: 'FILE_TOO_LARGE', esc: 'PATH_ESCAPE' },
  { file: 'src/core/boot-kernel-integrity-auditor.js', fn: 'readFileNoFollow', style: 'throw', sym: 'ELOOP', notFile: 'EINVAL', big: 'EFBIG', esc: 'EACCES' },
  { file: 'src/core/broker-cache-posture-auditor.js', fn: 'readRegularNoFollow', style: 'posRoot', sym: 'SYMLINK_REJECTED', notFile: 'NOT_A_FILE', big: 'FILE_TOO_LARGE', esc: 'PATH_ESCAPE' },
  { file: 'src/core/ci-runner-sandbox-auditor.js', fn: 'readTextSafe', style: 'opts', sym: 'SYMLINK_REJECTED', notFile: 'NOT_A_FILE', big: 'FILE_TOO_LARGE', esc: 'PATH_ESCAPE' },
  { file: 'src/core/dns-email-posture-auditor.js', fn: 'readTextSafe', style: 'posRoot', sym: 'SYMLINK_REJECTED', notFile: 'NOT_A_FILE', big: 'FILE_TOO_LARGE', esc: 'PATH_ESCAPE' },
  { file: 'src/core/firewall-perimeter-auditor.js', fn: 'readBoundedNoFollow', style: 'posMax', sym: 'ELOOP', notFile: 'EINVAL', big: 'EFBIG', esc: 'EACCES', allowDirOpen: true },
  { file: 'src/core/grpc-proto-auditor.js', fn: 'readRegularFileNoFollow', style: 'posMax', sym: 'ELOOP', notFile: 'EINVAL', big: 'EFBIG', esc: 'EACCES', allowDirOpen: true },
  { file: 'src/core/k8s-rbac-netpol-auditor.js', fn: 'readRegularNoFollow', style: 'posMaxReason', sym: 'symlink-rejected', notFile: 'not-regular-file', big: 'file-too-large', esc: 'outside-root' },
  { file: 'src/core/object-storage-posture-auditor.js', fn: 'readRegularNoFollow', style: 'posRootReason', sym: 'symlink-refused', notFile: 'not-regular-file', big: 'exceeds-4-bytes', esc: 'realpath-escape' },
  { file: 'src/core/observability-audit-posture.js', fn: 'readTextSafe', style: 'opts', sym: 'SYMLINK_REJECTED', notFile: 'NOT_A_FILE', big: 'FILE_TOO_LARGE', esc: 'PATH_ESCAPE' },
];

function invoke(mod, spec, target, maxBytes, root) {
  const fn = mod[spec.fn];
  if (spec.style === 'opts') {
    const o = { maxBytes };
    if (root !== undefined) o.rootReal = root;
    return fn(target, o);
  }
  if (spec.style === 'throw') {
    try { return { ok: true, ...fn(target, 'fixture', maxBytes, root) }; }
    catch (err) { return { ok: false, code: err.code, reason: err.message }; }
  }
  if (spec.style === 'posRoot' || spec.style === 'posRootReason') return fn(target, root, maxBytes);
  return fn(target, maxBytes, root);
}

const tagOf = (spec, res) => (spec.style.endsWith('Reason') ? res.reason : res.code);

describe('[GT-S.0] Wave 5 — 10 DSSE/posture auditors unified onto canonical src/core/safe-fs.js', () => {
  it('all 10 modules delegate regular-file reads to src/core/safe-fs.js with zero duplicate O_NOFOLLOW file-read boilerplate', () => {
    for (const spec of TARGETS) {
      const src = fs.readFileSync(path.join(ROOT, spec.file), 'utf8');
      assert.match(src, /require\(['"]\.\/safe-fs['"]\)/, `${spec.file} must import ./safe-fs`);
      assert.doesNotMatch(src, /fs\.readFileSync\(\s*fd\b/, `${spec.file} must not duplicate fd readFileSync`);
      if (!spec.allowDirOpen) {
        assert.doesNotMatch(src, /fs\.openSync\(/, `${spec.file} must not duplicate fs.openSync`);
      } else {
        assert.match(src, /O_NOFOLLOW\s*\|\s*O_DIRECTORY/, `${spec.file} must preserve O_DIRECTORY open semantics`);
      }
    }
  });

  it('enforces symlink rejection, pre-read containment (zero >maxBytes size oracle), falsy root fail-closed, undefined-alias fallback, FIFO rejection, and macOS symlinked workspace root parity across all 10 modules', () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-s0-sf-w5-'));
    const macTmp = fs.mkdtempSync('/tmp/gt-s0-sf-w5-mac-');
    try {
      const proj = path.join(base, 'proj'), evil = path.join(base, 'proj-evil'), realSub = path.join(proj, 'sub');
      fs.mkdirSync(realSub, { recursive: true });
      fs.mkdirSync(evil, { recursive: true });
      const rawBin = Buffer.from([0x7b, 0x22, 0x6b, 0x22, 0x3a, 0xff, 0xfe, 0x7d]);
      const expectedSha = crypto.createHash('sha256').update(rawBin).digest('hex');
      const okFile = path.join(realSub, 'raw.bin');
      fs.writeFileSync(okFile, rawBin);
      const macFile = path.join(macTmp, 'a.txt');
      fs.writeFileSync(macFile, 'ok\n', 'utf8');
      const bigOut = path.join(evil, 'big-out.txt');
      fs.writeFileSync(bigOut, '0123456789abcdef', 'utf8');
      const symLeaf = path.join(proj, 'leaf.link');
      const symDir = path.join(proj, 'symdir');
      const symEscDir = path.join(proj, 'esc-parent');
      const symProj = path.join(base, 'sym-proj');
      fs.symlinkSync(okFile, symLeaf);
      fs.symlinkSync(realSub, symDir);
      fs.symlinkSync(evil, symEscDir);
      fs.symlinkSync(proj, symProj);
      const fifo = path.join(proj, 'pipe.fifo');
      execFileSync('mkfifo', [fifo]);

      for (const spec of TARGETS) {
        const mod = require(path.join(ROOT, spec.file));
        const ok = invoke(mod, spec, okFile, 1024, fs.realpathSync(proj));
        assert.equal(ok.ok, true, `${spec.file}: contained read must succeed`);
        if (ok.sha256) assert.equal(ok.sha256, expectedSha, `${spec.file}: sha256 must hash raw bytes`);
        if (ok.buf) assert.equal(ok.buf.equals(rawBin), true, `${spec.file}: buf must preserve raw bytes`);

        // Symmetric macOS /tmp <-> /private/tmp and symlinked workspace root parity
        assert.equal(invoke(mod, spec, macFile, 1024, fs.realpathSync(macTmp)).ok, true, `${spec.file}: /tmp file with realpath root`);
        assert.equal(invoke(mod, spec, path.join(fs.realpathSync(macTmp), 'a.txt'), 1024, macTmp).ok, true, `${spec.file}: realpath file with /tmp root`);
        assert.equal(invoke(mod, spec, path.join(symProj, 'sub', 'raw.bin'), 1024, symProj).ok, true, `${spec.file}: symlinked workspace root`);
        assert.equal(tagOf(spec, invoke(mod, spec, path.join(symProj, 'symdir', 'raw.bin'), 1024, symProj)), spec.sym, `${spec.file}: internal symlink dir under symProj`);

        // Symlink, directory, FIFO, and in-root size cap rejection
        assert.equal(tagOf(spec, invoke(mod, spec, symLeaf, 1024, proj)), spec.sym, `${spec.file}: leaf symlink`);
        assert.equal(tagOf(spec, invoke(mod, spec, path.join(symDir, 'raw.bin'), 1024, proj)), spec.sym, `${spec.file}: internal dir symlink`);
        assert.equal(tagOf(spec, invoke(mod, spec, realSub, 1024, undefined)), spec.notFile, `${spec.file}: directory rejection`);
        assert.equal(tagOf(spec, invoke(mod, spec, fifo, 1024, undefined)), spec.notFile, `${spec.file}: FIFO non-blocking rejection`);
        assert.equal(tagOf(spec, invoke(mod, spec, okFile, 4, proj)), spec.big, `${spec.file}: in-root >maxBytes`);

        // Pre-read containment: >maxBytes out-of-root file (direct + ancestor symlink) MUST fail on containment, NOT size oracle
        for (const target of [bigOut, path.join(symEscDir, 'big-out.txt')]) {
          const escRes = invoke(mod, spec, target, 4, proj);
          assert.equal(escRes.ok, false, `${spec.file}: out-of-root >maxBytes must fail`);
          assert.equal(tagOf(spec, escRes), spec.esc, `${spec.file}: out-of-root >maxBytes must fail on containment, not size oracle`);
        }

        // Falsy non-nullish rootDir fails closed; undefined-alias does not shadow valid rootDir
        for (const bad of ['', '   ', false, 0]) {
          assert.equal(tagOf(spec, invoke(mod, spec, okFile, 1024, bad)), spec.esc, `${spec.file}: falsy root=${JSON.stringify(bad)} must fail closed`);
        }
        const aliasArg = { rootReal: undefined, rootDir: proj, maxBytes: 1024 };
        const aliasOk = spec.style === 'opts' ? mod[spec.fn](okFile, aliasArg)
          : spec.style === 'throw' ? { ok: true, ...mod[spec.fn](okFile, 'fixture', 1024, aliasArg) }
            : (spec.style === 'posRoot' || spec.style === 'posRootReason') ? mod[spec.fn](okFile, aliasArg, 1024)
              : mod[spec.fn](okFile, 1024, aliasArg);
        assert.equal(aliasOk.ok, true, `${spec.file}: undefined rootReal must not shadow rootDir`);
        const nullOpt = spec.style === 'opts' ? mod[spec.fn](okFile, { rootReal: null }) : invoke(mod, spec, okFile, 1024, { rootDir: null });
        assert.equal(tagOf(spec, nullOpt), spec.esc, `${spec.file}: explicit { root: null } must fail closed`);
      }

      // End-to-end symlinked workspace root parity for firewall + grpc directory open (isDir=true) + file reads
      const fwMod = require(path.join(ROOT, 'src/core/firewall-perimeter-auditor.js'));
      const grpcMod = require(path.join(ROOT, 'src/core/grpc-proto-auditor.js'));
      fs.writeFileSync(path.join(realSub, 'rules.v4'), '*filter\n:INPUT DROP [0:0]\nCOMMIT\n', 'utf8');
      fs.writeFileSync(path.join(realSub, 'svc.proto'), 'syntax = "proto3";\nservice Health { rpc Check(Req) returns (Res); }\n', 'utf8');
      assert.equal(fwMod.auditFirewallPerimeter(path.join(symProj, 'sub')).status, 'PASSED');
      assert.equal(fwMod.auditFirewallPerimeter(symDir).status, 'NOT CHECKED');
      assert.equal(grpcMod.auditGrpcTarget(path.join(symProj, 'sub')).status, 'PASSED');
      assert.equal(grpcMod.auditGrpcTarget(symDir).status, 'NOT CHECKED');
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
      fs.rmSync(macTmp, { recursive: true, force: true });
    }
  });
});
