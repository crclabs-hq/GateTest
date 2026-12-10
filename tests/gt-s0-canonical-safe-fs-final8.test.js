'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const cra = require('../src/core/cra-incident-dossier');
const vault = require('../src/core/evidence-vault-archiver');
const nis2 = require('../src/core/nis2-readiness-audit');
const openapi = require('../src/core/openapi-security-auditor');
const pkgReg = require('../src/core/package-registry-policy-auditor');
const pki = require('../src/core/pki-cert-auditor');
const faas = require('../src/core/serverless-faas-auditor');
const mesh = require('../src/core/service-mesh-mtls-auditor');
const { analyzePathPrefixAllowlist } = require('../src/core/path-prefix-allowlist');

const ROOT = path.resolve(__dirname, '..');
const RAW_BIN = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x7f, 0x80, 0xfe, 0xff]);
const RAW_BIN_SHA = crypto.createHash('sha256').update(RAW_BIN).digest('hex');

const TARGET_MODULES = Object.freeze([
  { rel: 'src/core/cra-incident-dossier.js', fnName: 'readFileNoFollow', allowOtherNoFollow: false },
  { rel: 'src/core/evidence-vault-archiver.js', fnName: 'readRegularNoFollow', allowOtherNoFollow: false },
  { rel: 'src/core/nis2-readiness-audit.js', fnName: 'readFileNoFollow', allowOtherNoFollow: true },
  { rel: 'src/core/openapi-security-auditor.js', fnName: 'readFileNoFollow', allowOtherNoFollow: false },
  { rel: 'src/core/package-registry-policy-auditor.js', fnName: 'readTextSafe', allowOtherNoFollow: false },
  { rel: 'src/core/pki-cert-auditor.js', fnName: 'readFileNoFollow', allowOtherNoFollow: false },
  { rel: 'src/core/serverless-faas-auditor.js', fnName: 'readTextSafe', allowOtherNoFollow: false },
  { rel: 'src/core/service-mesh-mtls-auditor.js', fnName: 'readTextSafe', allowOtherNoFollow: false },
]);

function withTmp(fn) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-s0-sf-final8-'));
  try { return fn(base); } finally { fs.rmSync(base, { recursive: true, force: true }); }
}

function tryMkfifo(fifoPath) {
  if (process.platform === 'win32') return false;
  try { execFileSync('mkfifo', [fifoPath], { stdio: 'ignore' }); return true; } catch { return false; }
}

describe('[GT-S.0] Final 8 safe-fs read helpers unified onto canonical src/core/safe-fs.js', () => {
  it('enforces anti-accretion, canonical delegation, and 0 path-prefix-allowlist findings across all 8 modules', () => {
    for (const { rel, fnName, allowOtherNoFollow } of TARGET_MODULES) {
      const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
      assert.match(src, /require\(['"]\.\/safe-fs['"]\)/, `${rel} must import ./safe-fs`);
      const fnMatch = src.match(new RegExp(`function ${fnName}\\([\\s\\S]*?\\n\\}`));
      assert.ok(fnMatch, `${rel} must export ${fnName}`);
      assert.match(fnMatch[0], /readRegularFileNoFollow\(/, `${rel} ${fnName} must delegate to readRegularFileNoFollow`);
      assert.doesNotMatch(fnMatch[0], /fs\.constants\.O_NOFOLLOW|fs\.openSync|fs\.fstatSync|fs\.readFileSync|fs\.readSync/, `${rel} ${fnName} must not duplicate fd boilerplate`);
      if (!allowOtherNoFollow) assert.doesNotMatch(src, /fs\.constants\.O_NOFOLLOW|\bconst\s+O_NOFOLLOW\b|fs\.openSync|fs\.fstatSync|fs\.readSync/, `${rel} must contain no raw O_NOFOLLOW/openSync/readSync`);
      const analysis = analyzePathPrefixAllowlist(src, { filePath: rel });
      assert.equal(analysis.unparsed, false, `${rel} must parse cleanly`);
      assert.equal(analysis.findings.length, 0, `${rel} must have 0 path-prefix-allowlist findings`);
    }
  });

  it('preserves fidelity and enforces symlink, dir/FIFO, size, zero-size-oracle containment, falsy roots, and macOS workspace parity across all 8 helpers', () => withTmp((base) => {
    const proj = path.join(base, 'proj');
    const sub = path.join(proj, 'sub');
    const evil = path.join(base, 'proj-evil');
    const aliasProj = path.join(base, 'alias-proj');
    fs.mkdirSync(sub, { recursive: true });
    fs.mkdirSync(evil, { recursive: true });
    fs.symlinkSync(proj, aliasProj);

    const okFile = path.join(sub, 'ok.txt');
    const binFile = path.join(proj, 'raw.bin');
    const bigIn = path.join(proj, 'big.txt');
    const bigOut = path.join(evil, 'big-out.txt');
    const leafLink = path.join(proj, 'leaf.link');
    const internalDirLink = path.join(proj, 'symdir');
    const escapeDirLink = path.join(proj, 'esc-parent');
    const fifoPath = path.join(proj, 'pipe.fifo');
    const hasFifo = tryMkfifo(fifoPath);

    fs.writeFileSync(okFile, 'hello-safe-fs\n', 'utf8');
    fs.writeFileSync(binFile, RAW_BIN);
    fs.writeFileSync(bigIn, 'a'.repeat(512), 'utf8');
    fs.writeFileSync(bigOut, 'b'.repeat(512), 'utf8');
    fs.symlinkSync(okFile, leafLink);
    fs.symlinkSync(sub, internalDirLink);
    fs.symlinkSync(evil, escapeDirLink);

    const realProj = fs.realpathSync(proj);
    const okPairs = [
      [path.join(aliasProj, 'sub', 'ok.txt'), aliasProj],
      [okFile, realProj],
      [path.join(realProj, 'sub', 'ok.txt'), proj],
    ];
    const escapeTargets = [bigOut, path.join(escapeDirLink, 'big-out.txt')];

    // 1. cra-incident-dossier.readFileNoFollow (throws)
    const craBin = cra.readFileNoFollow(binFile, 'bin', 1024, proj);
    assert.ok(craBin.buffer.equals(RAW_BIN) && craBin.sha256 === RAW_BIN_SHA);
    for (const [f, r] of okPairs) assert.equal(cra.readFileNoFollow(f, 'ok', 1024, r).buffer.toString('utf8'), 'hello-safe-fs\n');
    assert.throws(() => cra.readFileNoFollow(leafLink, 'sym', 1024, proj), (e) => e.code === 'ELOOP');
    assert.throws(() => cra.readFileNoFollow(path.join(aliasProj, 'symdir', 'ok.txt'), 'symdir', 1024, aliasProj), (e) => e.code === 'ELOOP');
    assert.throws(() => cra.readFileNoFollow(proj, 'dir', 1024), (e) => e.code === 'EINVAL');
    if (hasFifo) assert.throws(() => cra.readFileNoFollow(fifoPath, 'fifo', 1024), (e) => e.code === 'EINVAL');
    assert.throws(() => cra.readFileNoFollow(bigIn, 'big', 64, proj), (e) => e.code === 'EFBIG');
    for (const esc of escapeTargets) assert.throws(() => cra.readFileNoFollow(esc, 'esc', 64, proj), (e) => e.code === 'EACCES');
    for (const bad of ['', '   ', false, 0, null]) assert.throws(() => cra.readFileNoFollow(okFile, 'bad', 1024, bad), (e) => e.code === 'EACCES');

    // 2. evidence-vault-archiver.readRegularNoFollow (returns { ok, buf, ... }; null = standalone compat)
    const vBin = vault.readRegularNoFollow(binFile, proj, 1024);
    assert.ok(vBin.ok && vBin.buf.equals(RAW_BIN));
    assert.equal(vault.readRegularNoFollow(okFile, null, 1024).ok, true);
    for (const [f, r] of okPairs) assert.equal(vault.readRegularNoFollow(f, r, 1024).ok, true);
    assert.equal(vault.readRegularNoFollow(leafLink, proj, 1024).code, 'SYMLINK');
    assert.equal(vault.readRegularNoFollow(path.join(aliasProj, 'symdir', 'ok.txt'), aliasProj, 1024).code, 'SYMLINK');
    assert.equal(vault.readRegularNoFollow(proj, null, 1024).code, 'NOT_FILE');
    if (hasFifo) assert.equal(vault.readRegularNoFollow(fifoPath, null, 1024).code, 'NOT_FILE');
    assert.equal(vault.readRegularNoFollow(bigIn, proj, 64).code, 'TOO_LARGE');
    for (const esc of escapeTargets) assert.equal(vault.readRegularNoFollow(esc, proj, 64).code, 'ESCAPE');
    for (const bad of ['', '   ', false, 0]) assert.equal(vault.readRegularNoFollow(okFile, bad, 1024).code, 'ESCAPE');

    // 3 & 6. nis2-readiness-audit & pki-cert-auditor readFileNoFollow
    for (const [name, mod] of [['nis2', nis2], ['pki', pki]]) {
      const b = mod.readFileNoFollow(binFile, 1024, proj);
      assert.ok(b.ok && b.buf.equals(RAW_BIN), `${name} binary fidelity`);
      for (const [f, r] of okPairs) assert.equal(mod.readFileNoFollow(f, 1024, r).ok, true, `${name} darwin/alias parity`);
      assert.equal(mod.readFileNoFollow(leafLink, 1024, proj).code, 'SYMLINK', name);
      assert.equal(mod.readFileNoFollow(path.join(aliasProj, 'symdir', 'ok.txt'), 1024, aliasProj).code, 'SYMLINK', name);
      assert.equal(mod.readFileNoFollow(proj, 1024).code, 'NOT_FILE', name);
      if (hasFifo) assert.equal(mod.readFileNoFollow(fifoPath, 1024).code, 'NOT_FILE', name);
      assert.equal(mod.readFileNoFollow(bigIn, 64, proj).code, 'TOO_LARGE', name);
      for (const esc of escapeTargets) assert.equal(mod.readFileNoFollow(esc, 64, proj).code, 'ESCAPE', `${name} zero size oracle`);
      for (const bad of ['', '   ', false, 0, null]) assert.equal(mod.readFileNoFollow(okFile, 1024, bad).code, 'ESCAPE', `${name} falsy root ${String(bad)}`);
    }

    // 4. openapi-security-auditor.readFileNoFollow (throws)
    for (const [f, r] of okPairs) assert.equal(openapi.readFileNoFollow(f, 'spec', 1024, r).content, 'hello-safe-fs\n');
    assert.throws(() => openapi.readFileNoFollow(leafLink, 'spec', 1024, proj), (e) => e.code === 'ELOOP');
    assert.throws(() => openapi.readFileNoFollow(path.join(aliasProj, 'symdir', 'ok.txt'), 'spec', 1024, aliasProj), (e) => e.code === 'ELOOP');
    assert.throws(() => openapi.readFileNoFollow(proj, 'spec', 1024), (e) => e.code === 'EINVAL');
    if (hasFifo) assert.throws(() => openapi.readFileNoFollow(fifoPath, 'spec', 1024), (e) => e.code === 'EINVAL');
    assert.throws(() => openapi.readFileNoFollow(bigIn, 'spec', 64, proj), (e) => e.code === 'EFBIG');
    for (const esc of escapeTargets) assert.throws(() => openapi.readFileNoFollow(esc, 'spec', 64, proj), (e) => e.code === 'EACCES');
    for (const bad of ['', '   ', false, 0, null]) assert.throws(() => openapi.readFileNoFollow(okFile, 'spec', 1024, bad), (e) => e.code === 'EACCES');
    const apiUndefAlias = openapi.auditOpenApiFile(bigOut, { rootDir: undefined, realRoot: proj, maxBytes: 64 });
    assert.equal(apiUndefAlias.verdict, 'NOT CHECKED');
    assert.equal(apiUndefAlias.errorCode, 'EACCES');

    // 5, 7, 8. package-registry-policy-auditor, serverless-faas-auditor, service-mesh-mtls-auditor readTextSafe
    for (const [name, mod] of [['pkgReg', pkgReg], ['faas', faas], ['mesh', mesh]]) {
      const ok = mod.readTextSafe(binFile, { rootDir: proj, maxBytes: 1024 });
      assert.ok(ok.ok && ok.sha256 === RAW_BIN_SHA, `${name} binary sha256 fidelity`);
      for (const [f, r] of okPairs) assert.equal(mod.readTextSafe(f, { rootDir: r, maxBytes: 1024 }).ok, true, `${name} darwin/alias parity`);
      assert.equal(mod.readTextSafe(leafLink, { rootDir: proj, maxBytes: 1024 }).code, 'SYMLINK_REJECTED', name);
      assert.equal(mod.readTextSafe(path.join(aliasProj, 'symdir', 'ok.txt'), { rootDir: aliasProj, maxBytes: 1024 }).code, 'SYMLINK_REJECTED', name);
      assert.equal(mod.readTextSafe(proj, { maxBytes: 1024 }).code, 'NOT_A_FILE', name);
      if (hasFifo) assert.equal(mod.readTextSafe(fifoPath, { maxBytes: 1024 }).code, 'NOT_A_FILE', name);
      assert.equal(mod.readTextSafe(bigIn, { rootDir: proj, maxBytes: 64 }).code, 'FILE_TOO_LARGE', name);
      for (const esc of escapeTargets) assert.equal(mod.readTextSafe(esc, { rootDir: proj, maxBytes: 64 }).code, 'PATH_ESCAPE', `${name} zero size oracle`);
      for (const bad of ['', '   ', false, 0, null]) assert.equal(mod.readTextSafe(okFile, { rootDir: bad, maxBytes: 1024 }).code, 'PATH_ESCAPE', `${name} falsy root ${String(bad)}`);
      // No undefined-alias root shadowing
      assert.equal(mod.readTextSafe(okFile, { rootReal: undefined, rootDir: proj, maxBytes: 1024 }).ok, true, `${name} undefined alias allows inside`);
      assert.equal(mod.readTextSafe(bigOut, { rootReal: undefined, rootDir: proj, maxBytes: 64 }).code, 'PATH_ESCAPE', `${name} undefined alias blocks escape`);
      assert.equal(mod.readTextSafe(okFile, { rootReal: undefined, realRoot: '', maxBytes: 1024 }).code, 'PATH_ESCAPE', `${name} undefined alias fails closed on empty`);
      assert.equal(mod.readTextSafe(okFile, { rootReal: null, rootDir: proj, maxBytes: 1024 }).code, 'PATH_ESCAPE', `${name} explicit null fails closed`);
    }
    // service-mesh positional (filePath, rootReal) parity + fail-closed falsy root
    for (const [f, r] of okPairs) assert.equal(mesh.readTextSafe(f, r).ok, true, 'mesh positional parity');
    for (const bad of ['', '   ', false, 0, null]) assert.equal(mesh.readTextSafe(okFile, bad).code, 'PATH_ESCAPE', `mesh positional falsy ${String(bad)}`);
  }));
});
