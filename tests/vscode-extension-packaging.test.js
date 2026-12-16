'use strict';
// GT-F.62: the icon is declared, is a real >=128px square PNG, and ships in the
// .vsix file list (not dropped by .vscodeignore); the version is one number.

const { describe, it } = require('node:test');
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { auditRepoIdeExtension, auditIdeExtensionManifest, PNG_MAGIC } = require('../src/core/ide-extension-packaging');

const EXT = path.join(__dirname, '..', 'vscode-extension');
const read = (f) => fs.readFileSync(path.join(EXT, f), 'utf8');
const manifest = JSON.parse(read('package.json'));

/**
 * Exact @vscode/vsce collectFiles() semantics (node_modules/@vscode/vsce/out/package.js):
 * vsce splits .vscodeignore into flat `ignore` and `negate` buckets (NOT last-match-wins)
 * and keeps a file iff `!ignore.some(match) || negate.some(match)`.
 */
function shipped(rel) {
  const ignore = [];
  const negate = [];
  for (const raw of read('.vscodeignore').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const neg = line.startsWith('!');
    const pat = (neg ? line.slice(1) : line).replace(/^\//, '').replace(/\/$/, '');
    const re = new RegExp('^' + pat.split('**').map((p) => p.split('*').map((q) => q.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('[^/]*')).join('.*') + '(/.*)?$');
    (neg ? negate : ignore).push(re);
  }
  return !ignore.some((re) => re.test(rel)) || negate.some((re) => re.test(rel));
}

describe('GT-F.62 vscode-extension packaging', () => {
  it('control: the repo extension audit passes with the declared icon', () => {
    const res = auditRepoIdeExtension(EXT);
    // out/extension.js exists only after compile, so judge the icon and manifest, not the build.
    const bad = res.violations.filter((v) => v.code !== 'main-entrypoint-missing');
    assert.deepStrictEqual(bad, []);
    assert.strictEqual(res.checkedAssets.icon.status, 'PASSED');
  });

  it('icon is declared, PNG, at least 128x128 and square', () => {
    assert.strictEqual(manifest.icon, 'images/icon.png');
    const b = fs.readFileSync(path.join(EXT, manifest.icon));
    assert.ok(b.subarray(0, 8).equals(PNG_MAGIC));
    const w = b.readUInt32BE(16), h = b.readUInt32BE(20);
    assert.ok(w >= 128 && w === h, `icon is ${w}x${h}`);
  });

  it('icon and manifest ship in the .vsix file list', () => {
    assert.ok(shipped('images/icon.png'), '.vscodeignore drops images/icon.png');
    assert.ok(shipped('package.json'));
    assert.ok(!shipped('src/extension.ts'), 'control: .vscodeignore still drops sources');
  });

  it('excludes unused compiled CLI binaries while keeping dist/index.js and runtime worker files', () => {
    for (const keepRel of [
      'node_modules/@gatetest/cli/dist/index.js',
      'node_modules/@gatetest/cli/dist/worker-scan-entry.js',
      'node_modules/@gatetest/cli/dist/suite-guard.js',
      'node_modules/@gatetest/cli/dist/shipped-rules/manifest.json',
    ]) {
      assert.ok(shipped(keepRel), `.vscodeignore must keep ${keepRel}`);
    }
    for (const dropRel of [
      'node_modules/@gatetest/cli/dist/gatetest.js',
      'node_modules/@gatetest/cli/dist/gatetest-audit.js',
      'node_modules/@gatetest/cli/dist/gatetest-lsp.js',
      'node_modules/@gatetest/cli/dist/gatetest-sovereign.js',
      'node_modules/@gatetest/cli/dist/gatetest-reliability.js',
      'node_modules/@gatetest/cli/dist/gatetest-agent-hooks.js',
      'node_modules/@gatetest/cli/dist/gatetest-mcp.mjs',
    ]) {
      assert.ok(!shipped(dropRel), `.vscodeignore must exclude unused CLI binary ${dropRel}`);
    }
  });

  it('version matches package-lock and the install-check doc records it', () => {
    const lock = JSON.parse(read('package-lock.json'));
    assert.strictEqual(lock.version, manifest.version);
    assert.strictEqual(lock.packages[''].version, manifest.version);
    const doc = fs.readFileSync(path.join(__dirname, '..', 'docs', 'ops', 'editor-install-check.md'), 'utf8');
    assert.ok(/Source version \(package\.json\): \S*\d+\.\d+\.\d+/.test(doc));
    assert.ok(doc.includes(manifest.version), 'doc names the current package.json version');
  });

  it('rejects an undersized or non-square icon (control pair)', () => {
    const png = (w, h) => { const b = Buffer.alloc(24); PNG_MAGIC.copy(b); b.write('IHDR', 12, 'ascii'); b.writeUInt32BE(w, 16); b.writeUInt32BE(h, 20); return b; };
    const run = (buf) => auditIdeExtensionManifest({ ...manifest }, { fileExists: () => true, readFileBytes: (r) => (r === manifest.icon ? buf : Buffer.from('x')) });
    assert.ok(run(png(64, 64)).violations.some((v) => v.code === 'icon-too-small'));
    assert.ok(run(png(256, 128)).violations.some((v) => v.code === 'icon-not-square'));
    assert.ok(!run(png(128, 128)).violations.some((v) => /icon-/.test(v.code)));
  });

  it('never claims PASSED without file access, and blocks an icon symlinked from outside', () => {
    const none = auditIdeExtensionManifest({ ...manifest });
    assert.strictEqual(none.status, 'NOT CHECKED');
    assert.deepStrictEqual(none.violations, []);
    const os = require('os');
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ide-ext-'));
    try {
      const dir = path.join(tmp, 'extension');
      fs.cpSync(EXT, dir, { recursive: true, filter: (src) => !src.includes('node_modules') });
      assert.ok(!auditRepoIdeExtension(dir).violations.some((v) => /^icon-/.test(v.code)), 'control: the copied icon is accepted');
      const outside = path.join(tmp, 'outside.png');
      fs.copyFileSync(path.join(dir, manifest.icon), outside);
      fs.rmSync(path.join(dir, manifest.icon));
      fs.symlinkSync(outside, path.join(dir, manifest.icon));
      const r = auditRepoIdeExtension(dir);
      assert.ok(r.violations.some((v) => v.code === 'icon-missing'), JSON.stringify(r.violations));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
