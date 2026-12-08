'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const edgeProxy = require('../src/core/edge-proxy-posture');
const mcpExt = require('../src/core/mcp-sovereign-extended');
const mcpSc = require('../src/core/mcp-supply-chain-auditor');
const relVer = require('../src/core/release-integrity-verifier');
const repoGov = require('../src/core/repo-governance-auditor');
const sovCli = require('../src/core/sovereign-extended-cli');
const extHooks = require('../src/core/supply-chain-extensions-hooks');
const lockAudit = require('../src/core/supply-chain-lock-audit');
const { analyzePathPrefixAllowlist } = require('../src/core/path-prefix-allowlist');

const ROOT = path.resolve(__dirname, '..');
const WAVE4_FILES = Object.freeze([
  'src/core/edge-proxy-posture.js',
  'src/core/mcp-sovereign-extended.js',
  'src/core/mcp-supply-chain-auditor.js',
  'src/core/release-integrity-verifier.js',
  'src/core/repo-governance-auditor.js',
  'src/core/sovereign-extended-cli.js',
  'src/core/supply-chain-extensions-hooks.js',
  'src/core/supply-chain-lock-audit.js',
]);
const RAW_BIN = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xff, 0xfe, 0x00, 0xde, 0xad]);
const RAW_BIN_SHA = crypto.createHash('sha256').update(RAW_BIN).digest('hex');

function withTmp(fn) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-s0-w4-'));
  try { return fn(base); } finally { fs.rmSync(base, { recursive: true, force: true }); }
}

describe('[GT-S.0] Wave 4 canonical safe-fs.readRegularFileNoFollow migration', () => {
  it('migrates all 8 modules to canonical safe-fs with 0 path-prefix-allowlist findings', () => {
    for (const rel of WAVE4_FILES) {
      const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
      assert.match(src, /require\(['"]\.\/safe-fs['"]\)/, `${rel} must import ./safe-fs`);
      assert.match(src, /\breadRegularFileNoFollow\b/, `${rel} must delegate to readRegularFileNoFollow`);
      const analysis = analyzePathPrefixAllowlist(src, { filePath: rel });
      assert.equal(analysis.unparsed, false, `${rel} must parse cleanly`);
      assert.equal(analysis.findings.length, 0, `${rel} must have 0 path-prefix-allowlist findings`);
    }
  });

  it('preserves binary SHA-256 fidelity, symlink/dir/size/sibling refusal on exported helpers', () => withTmp((base) => {
    const proj = path.join(base, 'proj');
    const sibling = path.join(base, 'proj-evil');
    const sub = path.join(proj, 'sub');
    fs.mkdirSync(sub, { recursive: true });
    fs.mkdirSync(sibling, { recursive: true });
    const binFile = path.join(proj, 'raw.bin');
    const bigFile = path.join(proj, 'big.txt');
    const sibFile = path.join(sibling, 'secret.txt');
    const leafLink = path.join(proj, 'leaf.link');
    const dirLink = path.join(proj, 'sub-link');
    fs.writeFileSync(binFile, RAW_BIN);
    fs.writeFileSync(bigFile, 'a'.repeat(512), 'utf8');
    fs.writeFileSync(sibFile, 'stolen', 'utf8');
    fs.writeFileSync(path.join(sub, 'ok.txt'), 'inside', 'utf8');
    fs.symlinkSync(sibFile, leafLink);
    fs.symlinkSync(sub, dirLink);

    // 1. edge-proxy-posture.readFileNoFollow
    const epOk = edgeProxy.readFileNoFollow(binFile, proj);
    assert.equal(epOk.ok, true);
    assert.equal(epOk.sha256, RAW_BIN_SHA);
    assert.equal(edgeProxy.readFileNoFollow(leafLink, proj).reason, 'symlink-refused');
    assert.equal(edgeProxy.readFileNoFollow(path.join(dirLink, 'ok.txt'), proj).reason, 'symlink-refused');
    assert.equal(edgeProxy.readFileNoFollow(sibFile, proj).reason, 'path-escape-refused');
    assert.equal(edgeProxy.readFileNoFollow(proj, proj).reason, 'not-regular-file');
    assert.equal(edgeProxy.readFileNoFollow(path.join(proj, 'missing.conf'), proj).reason, 'missing');

    // 2. repo-governance-auditor.readRegularNoFollow
    const rgOk = repoGov.readRegularNoFollow(binFile, { canonicalRoot: proj });
    assert.equal(rgOk.ok, true);
    assert.equal(rgOk.sha256, RAW_BIN_SHA);
    assert.ok(Buffer.isBuffer(rgOk.buf) && rgOk.buf.equals(RAW_BIN));
    assert.equal(repoGov.readRegularNoFollow(leafLink, { canonicalRoot: proj }).reason, 'symlink-refused');
    assert.equal(repoGov.readRegularNoFollow(sibFile, { canonicalRoot: proj }).reason, 'realpath-escape');
    assert.equal(repoGov.readRegularNoFollow(proj, { canonicalRoot: proj }).reason, 'not-regular-file');
    assert.equal(repoGov.readRegularNoFollow(bigFile, { canonicalRoot: proj, maxBytes: 100 }).reason, 'exceeds-100-bytes');
    assert.equal(repoGov.readRegularNoFollow(path.join(proj, 'missing.md'), { canonicalRoot: proj }).reason, 'ENOENT');

    // 3. supply-chain-extensions-hooks.readFileNoFollow (including alias ancestor root like macOS /tmp -> /private/tmp)
    const aliasBase = path.join(base, 'alias-base');
    fs.symlinkSync(proj, aliasBase);
    const shOk = extHooks.readFileNoFollow(path.join(aliasBase, 'sub', 'ok.txt'), aliasBase);
    assert.equal(shOk.rel, 'sub/ok.txt');
    assert.equal(shOk.text, 'inside');
    assert.equal(extHooks.readFileNoFollow(leafLink, proj).reason, 'symlink_refused');
    assert.equal(extHooks.readFileNoFollow(sibFile, proj).reason, 'path_traversal');
    assert.equal(extHooks.readFileNoFollow(proj, proj).reason, 'non_regular_file');
    assert.equal(extHooks.readFileNoFollow(bigFile, proj, 100).reason, 'size_limit');
    assert.deepEqual(extHooks.readFileNoFollow(path.join(proj, 'absent.js'), proj), { missing: true });
  }));

  it('enforces binary fidelity, symlink/dir refusal, containment, and caps across internal modules', () => withTmp((base) => {
    const proj = path.join(base, 'proj');
    const outside = path.join(base, 'proj-out');
    fs.mkdirSync(proj, { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
    const binPath = path.join(proj, 'artifact.bin');
    const outFile = path.join(outside, 'secret.json');
    fs.writeFileSync(binPath, RAW_BIN);
    fs.writeFileSync(outFile, '{"stage":"early-warning-24h"}', 'utf8');
    const linkBin = path.join(proj, 'link.bin');
    fs.symlinkSync(outFile, linkBin);

    // 4. release-integrity-verifier: raw binary SHA-256, leaf symlink/dir refusal, and rootDir ancestor-symlink refusal
    assert.equal(relVer.hashFileSha256(binPath), RAW_BIN_SHA);
    assert.throws(() => relVer.hashFileSha256(linkBin), /ELOOP|symlink/);
    assert.throws(() => relVer.hashFileSha256(proj), /not a regular file/);
    const keys = crypto.generateKeyPairSync('ed25519', { publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
    fs.symlinkSync(outside, path.join(proj, 'esc'));
    const manifest = relVer.buildSha256SumsManifest({ 'esc/secret.json': fs.readFileSync(outFile) });
    const sig = crypto.sign(null, Buffer.from(manifest, 'utf8'), keys.privateKey).toString('base64');
    const escRes = relVer.verifySignedSha256Sums({ manifestText: manifest, signatureBase64: sig, publicKeyPem: keys.publicKey, rootDir: proj });
    assert.equal(escRes.status, 'NOT CHECKED');
    assert.ok(escRes.violations.some((v) => v.code === 'artifact-unreadable'));

    // 5. mcp-sovereign-extended: directory + leaf symlink refusal
    assert.equal(mcpExt.handleSovereignSqlMigration({ filePath: proj }).isError, true);
    assert.match(mcpExt.handleSovereignSqlMigration({ filePath: linkBin }).content[0].text, /symlink refused/i);

    // 6. sovereign-extended-cli: baseDir ancestor-symlink escape, leaf symlink, and dir refusal
    const cliLeaf = sovCli.dispatchExtendedCommand('cra-notify', ['--input', 'link.bin', '--json'], { baseDir: proj });
    assert.equal(cliLeaf.exitCode, 2);
    assert.match(cliLeaf.error, /symlink refused/i);
    const cliAnc = sovCli.dispatchExtendedCommand('cra-notify', ['--input', 'esc/secret.json', '--json'], { baseDir: proj });
    assert.equal(cliAnc.exitCode, 2);
    assert.match(cliAnc.error, /escapes base directory|symlink refused/i);
    const cliDir = sovCli.dispatchExtendedCommand('cra-notify', ['--input', 'proj', '--json'], { baseDir: base });
    assert.equal(cliDir.exitCode, 2);
    assert.match(cliDir.error, /not a regular file/i);

    // 7 & 8. supply-chain-lock-audit & mcp-supply-chain-auditor: size limit & symlink refusal
    const scDir = path.join(base, 'sc');
    fs.mkdirSync(scDir, { recursive: true });
    fs.writeFileSync(path.join(scDir, 'package.json'), JSON.stringify({ name: 'a', version: '1.0.0', dependencies: { x: '1.0.0' } }), 'utf8');
    fs.symlinkSync(outFile, path.join(scDir, 'mcp.json'));
    const lockCap = lockAudit.auditSupplyChainDir(scDir, { maxFileBytes: 10 });
    assert.equal(lockCap.verdict, 'NOT CHECKED');
    assert.ok(lockCap.notChecked.some((n) => n.file === 'package.json' && n.reason === 'exceeds-10-bytes'));
    const mcpRes = mcpSc.auditMcpAndIdeSupplyChain(scDir);
    assert.ok(mcpRes.notChecked.some((n) => n.path === 'mcp.json' && n.reason === 'symlink_refused'));
  }));

  it('prevents >8MB out-of-workspace size oracle in mcp-sovereign-extended and fails closed on falsy rootDir/baseDir', () => withTmp((base) => {
    const ws = path.join(base, 'ws');
    const wsEvil = path.join(base, 'ws-evil');
    fs.mkdirSync(ws, { recursive: true });
    fs.mkdirSync(wsEvil, { recursive: true });
    const bigOut = path.join(wsEvil, 'big9mb.json');
    fs.writeFileSync(bigOut, '');
    fs.truncateSync(bigOut, 9 * 1024 * 1024);
    fs.symlinkSync(wsEvil, path.join(ws, 'esc-parent'));
    const validSbom = path.join(ws, 'sbom.json');
    fs.writeFileSync(validSbom, JSON.stringify({ bomFormat: 'CycloneDX', specVersion: '1.6', components: [{ name: 'pkg-a', version: '1.0.0', licenses: [{ license: { id: 'MIT' } }] }] }), 'utf8');

    // Direct sibling >8MB file and ancestor-symlink >8MB file must fail closed on containment BEFORE size cap (zero size oracle)
    for (const target of [bigOut, path.join(ws, 'esc-parent', 'big9mb.json')]) {
      const res = mcpExt.handleSovereignLicenseNotices({ sbomPath: target, workspaceRoot: ws });
      assert.equal(res.isError, true);
      assert.match(res.content[0].text, /escapes allowed workspace root/);
      assert.doesNotMatch(res.content[0].text, /exceeds.*byte cap/i);
    }

    // Positive controls: relative, canonical, and OS-alias paths inside workspaceRoot all succeed
    const wsReal = fs.realpathSync(ws);
    for (const [sbomPath, workspaceRoot] of [['sbom.json', ws], [validSbom, ws], [validSbom, wsReal], [path.join(wsReal, 'sbom.json'), wsReal]]) {
      const okRes = mcpExt.handleSovereignLicenseNotices({ sbomPath, workspaceRoot });
      assert.notEqual(okRes.isError, true, `expected ok for sbomPath=${sbomPath} workspaceRoot=${workspaceRoot}`);
      assert.equal(JSON.parse(okRes.content[0].text).verdict, 'PASSED');
    }

    // release-integrity-verifier: non-nullish falsy spec.rootDir must fail closed (never silently disable containment)
    const binPath = path.join(ws, 'a.bin');
    fs.writeFileSync(binPath, RAW_BIN);
    for (const badRoot of ['', '   ', false, 0]) {
      assert.throws(() => relVer.buildSha256SumsManifest({ 'a.bin': { filePath: binPath, rootDir: badRoot } }), /EACCES|path-escape-refused/);
    }

    // sovereign-extended-cli: explicit falsy baseDir must fail closed (never coerce to null)
    for (const badBase of ['', '   ', false, 0]) {
      const res = sovCli.dispatchExtendedCommand('cra-notify', ['--input', validSbom, '--json'], { baseDir: badBase });
      assert.equal(res.exitCode, 2);
      assert.equal(res.verdict, 'NOT CHECKED');
      assert.match(res.error, /Invalid base directory/i);
    }
  }));
});
