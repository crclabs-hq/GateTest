'use strict';

// [GT-F.144] Control-pair regression tests for the 8 first-party path-prefix
// and unnormalized path-traversal bugs discovered across 7 src/ files.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { isDocsSiteMarkdown } = require('../src/core/docs-site');
const { resolveAlias } = require('../src/core/module-resolution');
const ResourceLeakModule = require('../src/modules/resource-leak');
const SeoModule = require('../src/modules/seo');
const { isInert } = require('../src/core/shell-commands');
const { runVerifyRelease } = require('../src/core/verify-release-cli');
const { buildSha256SumsManifest, sha256Hex } = require('../src/core/release-integrity-verifier');
const { auditCiRunnerConfigs } = require('../src/core/ci-runner-sandbox-auditor');
const { analyzePathPrefixAllowlist } = require('../src/core/path-prefix-allowlist');

const REPO_ROOT = path.resolve(__dirname, '..');

function withTempWorkspace(fn) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-f144-fp-'));
  try { return fn(base); } finally { fs.rmSync(base, { recursive: true, force: true }); }
}

function writeFile(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content);
}

describe('[GT-F.144] first-party sibling-prefix & unnormalized path-traversal fixes', () => {
  it('1. src/core/docs-site.js rejects sibling-prefix directories while accepting contained docs-site files', () => withTempWorkspace((base) => {
    const root = path.join(base, 'repo');
    const sibling = path.join(base, 'repo-docs');
    fs.mkdirSync(root, { recursive: true });
    writeFile(path.join(sibling, 'docusaurus.config.js'), 'module.exports = {};\n');
    writeFile(path.join(sibling, 'sub', 'guide.md'), '# sibling\n');

    assert.equal(isDocsSiteMarkdown(root, path.join(sibling, 'sub', 'guide.md')), false);
    assert.equal(isDocsSiteMarkdown(root, path.join(root, '..', 'repo-docs', 'sub', 'guide.md')), false);

    writeFile(path.join(root, 'docusaurus.config.js'), 'module.exports = {};\n');
    writeFile(path.join(root, 'docs', 'guide.md'), '# inside\n');
    assert.equal(isDocsSiteMarkdown(root, path.join(root, 'docs', 'guide.md')), true);
    assert.equal(isDocsSiteMarkdown(root, path.join(root, 'guide.md')), true);
  }));

  it('2. src/core/module-resolution.js blocks sibling roots, traversal specifiers, overlapping alias escapes, and sibling alias prefixes', () => withTempWorkspace((base) => {
    const root = path.join(base, 'repo');
    const sibling = path.join(base, 'repo-evil');
    const pathsOnlyRoot = path.join(base, 'repo-paths-only');
    writeFile(path.join(sibling, 'tsconfig.json'), '{"compilerOptions":{"paths":{"@/*":["./src/*"]}}}');
    writeFile(path.join(sibling, 'sub', 'a.ts'), 'export const x = 1;\n');
    writeFile(path.join(pathsOnlyRoot, 'tsconfig.json'), '{"compilerOptions":{"paths":{"@app*":["./src/app*"]}}}');
    const pathsOnlyFile = path.join(pathsOnlyRoot, 'src', 'a.ts');
    writeFile(pathsOnlyFile, 'export const p = 1;\n');
    writeFile(path.join(root, 'tsconfig.json'), JSON.stringify({
      compilerOptions: {
        baseUrl: '.',
        paths: {
          '@/*': ['./src/*'],
          '~/*': ['./src/tilde/*'],
          '@app/lib/*': ['./src/lib/*'],
          '@app/*': ['./src/app/*'],
        },
      },
    }));
    const fromFile = path.join(root, 'src', 'a.ts');
    writeFile(fromFile, 'export const a = 1;\n');

    // Sibling fromFile must not load sibling tsconfig or match under root; sibling alias prefix without baseUrl must fail closed.
    assert.equal(resolveAlias(path.join(sibling, 'sub', 'a.ts'), '@/x', root), null);
    assert.equal(resolveAlias(pathsOnlyFile, '@app-evil/secret', pathsOnlyRoot), null);
    assert.deepEqual(resolveAlias(pathsOnlyFile, '@app/btn', pathsOnlyRoot), [path.join(pathsOnlyRoot, 'src', 'app', 'btn')]);

    // Traversal (including baseUrl fallthrough and overlapping alias escapes), absolute, null-byte, and backslash specifiers fail closed.
    for (const bad of [
      '@/../../etc/passwd',
      '@/a/../../b',
      '@/../secret',
      '@app/lib/../secret',
      '@app/lib/a/../../secret',
      '@app/lib//etc/passwd',
      '/etc/passwd',
      '@/ok\0evil',
      '@\\..\\secret',
    ]) {
      assert.equal(resolveAlias(fromFile, bad, root), null, `expected null for ${JSON.stringify(bad)}`);
    }

    // Legitimate contained aliases (@/*, ~/*, overlapping @app/lib/*, @app/*, and baseUrl) still resolve accurately.
    assert.deepEqual(resolveAlias(fromFile, '@/utils/ok', root), [path.join(root, 'src', 'utils', 'ok')]);
    assert.deepEqual(resolveAlias(fromFile, '~/helpers/ok', root), [path.join(root, 'src', 'tilde', 'helpers', 'ok')]);
    assert.deepEqual(resolveAlias(fromFile, '@app/lib/ok', root), [path.join(root, 'src', 'lib', 'ok')]);
    assert.deepEqual(resolveAlias(fromFile, '@app/btn', root), [path.join(root, 'src', 'app', 'btn')]);
    assert.deepEqual(resolveAlias(fromFile, 'src/shared/ok', root), [path.join(root, 'src', 'shared', 'ok')]);
  }));

  it('3. src/modules/resource-leak.js ignores sibling-prefix package.json while reading contained package.json', () => withTempWorkspace((base) => {
    const root = path.join(base, 'repo');
    const sibling = path.join(base, 'repo-evil');
    writeFile(path.join(sibling, 'package.json'), JSON.stringify({ bin: 'sub/cli.js' }));
    writeFile(path.join(sibling, 'sub', 'cli.js'), 'setInterval(() => {}, 1000);\n');
    writeFile(path.join(root, 'package.json'), JSON.stringify({ bin: 'bin/app.js' }));
    writeFile(path.join(root, 'bin', 'app.js'), 'setInterval(() => {}, 1000);\n');

    const mod = new ResourceLeakModule();
    const sibTargets = mod._packageTargets(path.join(sibling, 'sub'), root);
    assert.equal(sibTargets.size, 0);
    assert.equal(sibTargets.has(path.resolve(sibling, 'sub', 'cli.js')), false);

    const okTargets = mod._packageTargets(path.join(root, 'bin'), root);
    assert.equal(okTargets.has(path.resolve(root, 'bin', 'app.js')), true);
  }));

  it('4. src/modules/seo.js rejects sibling-prefix local-tool packages while honoring contained ones', () => withTempWorkspace((base) => {
    const root = path.join(base, 'repo');
    const sibling = path.join(base, 'repo-tool');
    writeFile(path.join(sibling, 'package.json'), JSON.stringify({ private: true, bin: 'cli.js' }));
    writeFile(path.join(sibling, 'sub', 'index.html'), '<html><head></head><body></body></html>');
    writeFile(path.join(root, 'apps', 'tool', 'package.json'), JSON.stringify({ private: true, bin: 'cli.js' }));
    writeFile(path.join(root, 'apps', 'tool', 'index.html'), '<html><head></head><body></body></html>');

    const seo = new SeoModule();
    assert.equal(seo._isLocalToolPage(root, path.join(sibling, 'sub', 'index.html')), false);
    assert.equal(seo._isLocalToolPage(root, path.join(root, 'apps', 'tool', 'index.html')), true);
  }));

  it('5. src/core/shell-commands.js rejects unnormalized /tmp traversal in touch while accepting /tmp files', () => {
    assert.equal(isInert({ name: 'touch', args: ['/tmp/../etc/evil'] }), false);
    assert.equal(isInert({ name: 'touch', args: ['/tmp/a/../../etc/evil'] }), false);
    assert.equal(isInert({ name: 'touch', args: ['/tmp-evil/file'] }), false);
    assert.equal(isInert({ name: 'touch', args: ['/tmp/safe.txt', '/tmp/../etc/evil'] }), false);

    assert.equal(isInert({ name: 'touch', args: ['/tmp/build.log'] }), true);
    assert.equal(isInert({ name: 'touch', args: ['-c', '/tmp/sub/build.log'] }), true);
  });

  it('6. src/core/verify-release-cli.js normalizes absolute --sbom paths and enforces trailing-sep containment', () => withTempWorkspace((base) => {
    const relDir = path.join(base, 'rel');
    const siblingDir = path.join(base, 'rel-evil');
    const keys = crypto.generateKeyPairSync('ed25519', {
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    const artifactBytes = Buffer.from('gatetest-artifact-payload\n', 'utf8');
    const sbomObj = {
      bomFormat: 'CycloneDX', specVersion: '1.5', version: 1,
      metadata: { component: { name: 'gatetest', version: '1.0.0', 'bom-ref': 'pkg:npm/gatetest@1.0.0' } },
      components: [{ name: 'pkg', version: '1.0.0', purl: 'pkg:generic/pkg@1.0.0', 'bom-ref': 'a:1', hashes: [{ alg: 'SHA-256', content: sha256Hex(artifactBytes) }] }],
    };
    const sbomBytes = Buffer.from(`${JSON.stringify(sbomObj, null, 2)}\n`, 'utf8');
    const otherSbomBytes = Buffer.from(`${JSON.stringify({ ...sbomObj, version: 2 }, null, 2)}\n`, 'utf8');
    writeFile(path.join(relDir, 'dist', 'app.tgz'), artifactBytes);
    writeFile(path.join(relDir, 'sbom.cdx.json'), sbomBytes);
    fs.mkdirSync(path.join(relDir, 'sub'), { recursive: true });
    writeFile(path.join(siblingDir, 'sbom.cdx.json'), sbomBytes);
    writeFile(path.join(siblingDir, 'tampered-sbom.cdx.json'), otherSbomBytes);
    fs.symlinkSync(siblingDir, path.join(relDir, 'linkdir'));

    const manifestText = buildSha256SumsManifest({ 'dist/app.tgz': artifactBytes, 'sbom.cdx.json': sbomBytes });
    writeFile(path.join(relDir, 'SHA256SUMS'), manifestText);
    writeFile(path.join(relDir, 'SHA256SUMS.sig'), `${crypto.sign(null, Buffer.from(manifestText, 'utf8'), keys.privateKey).toString('base64')}\n`);
    const pubkey = path.join(relDir, 'release.pub.pem');
    writeFile(pubkey, keys.publicKey);
    const realRel = fs.realpathSync(relDir);

    // Unnormalized traversal out to sibling dir must be BLOCKED (not treated as inside relDir).
    const traversal = runVerifyRelease({ dir: relDir, pubkey, sbom: `${realRel}/sub/../../rel-evil/tampered-sbom.cdx.json` });
    assert.equal(traversal.status, 'BLOCKED');

    // Unnormalized path traversing into a symlink dir inside relDir must be BLOCKED as artifact-symlink even with identical bytes.
    const symlinkDir = runVerifyRelease({ dir: relDir, pubkey, sbom: `${realRel}/sub/../linkdir/sbom.cdx.json` });
    assert.equal(symlinkDir.status, 'BLOCKED');
    assert.ok(symlinkDir.violations.some((v) => v.code === 'artifact-symlink'));

    // Sibling dir absolute path with non-matching SBOM must be BLOCKED.
    const siblingRes = runVerifyRelease({ dir: relDir, pubkey, sbom: path.join(siblingDir, 'tampered-sbom.cdx.json') });
    assert.equal(siblingRes.status, 'BLOCKED');

    // Legitimate contained absolute SBOM path passes cleanly.
    const ok = runVerifyRelease({ dir: relDir, pubkey, sbom: path.join(realRel, 'sbom.cdx.json') });
    assert.equal(ok.status, 'PASSED');
    assert.equal(ok.sbomPath, 'sbom.cdx.json');
  }));

  it('7. src/core/ci-runner-sandbox-auditor.js normalizes host mount paths before checking / and /tmp', () => withTempWorkspace((base) => {
    const runCase = (name, mount) => {
      const dir = path.join(base, name);
      writeFile(path.join(dir, 'gitlab', 'config.toml'), [
        '[[runners]]', '  name = "r"', '  url = "https://gitlab.example.com/"',
        '  token = "${GITLAB_TOKEN}"', '  executor = "docker"', '  tls_verify = true',
        '  [runners.docker]', '    privileged = false', '    disable_cache = false',
        `    volumes = ["${mount}"]`,
      ].join('\n'));
      return auditCiRunnerConfigs(dir);
    };

    // Unnormalized traversal out of /tmp (/tmp/../etc/shadow) and sibling (/tmp-other) are NOT /tmp mounts.
    const escaped = runCase('escaped', '/tmp/../etc/shadow:/mnt');
    assert.equal(escaped.findings.some((f) => f.rule === 'security:runner-shell-executor-unisolated'), false);
    const sibling = runCase('sibling', '/tmp-other:/mnt');
    assert.equal(sibling.findings.some((f) => f.rule === 'security:runner-shell-executor-unisolated'), false);

    // Legitimate /tmp/work and obfuscated traversals resolving to /tmp or / ARE flagged.
    for (const [label, mount] of [
      ['tmp-work', '/tmp/work:/work'],
      ['trav-tmp', '/var/../tmp/work:/work'],
      ['trav-root', '/tmp/..:/host'],
    ]) {
      const res = runCase(label, mount);
      assert.equal(res.status, 'BLOCKED', `${label} should be BLOCKED`);
      assert.ok(res.findings.some((f) => f.rule === 'security:runner-shell-executor-unisolated'), `${label} must flag shared host mount`);
    }
  }));

  it('8. path-prefix-allowlist analyzer reports 0 findings and 0 unparsed across all 7 fixed first-party files', () => {
    const targets = [
      'src/core/docs-site.js',
      'src/core/module-resolution.js',
      'src/modules/resource-leak.js',
      'src/modules/seo.js',
      'src/core/shell-commands.js',
      'src/core/verify-release-cli.js',
      'src/core/ci-runner-sandbox-auditor.js',
    ];
    for (const rel of targets) {
      const full = path.join(REPO_ROOT, rel);
      const res = analyzePathPrefixAllowlist(fs.readFileSync(full, 'utf8'), { filePath: full });
      assert.equal(res.unparsed, false, `${rel} must parse cleanly`);
      assert.equal(res.status, 'passed', `${rel} expected passed, got ${JSON.stringify(res.findings)}`);
      assert.equal(res.findings.length, 0, `${rel} had unexpected findings: ${JSON.stringify(res.findings)}`);
    }
  });
});
