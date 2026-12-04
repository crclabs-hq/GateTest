'use strict';

const { describe, it } = require('node:test');
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { makeTempDir } = require('./helpers/tmp-dir');
const {
  PNG_MAGIC,
  hasPngMagic,
  parsePngDimensions,
  auditIdeExtensionManifest,
  auditRepoIdeExtension,
} = require('../src/core/ide-extension-packaging');

function makeMinimalPng(width = 128, height = 128) {
  const ihdr = Buffer.alloc(16);
  ihdr.writeUInt32BE(13, 0);
  ihdr.write('IHDR', 4, 'ascii');
  ihdr.writeUInt32BE(width, 8);
  ihdr.writeUInt32BE(height, 12);
  return Buffer.concat([PNG_MAGIC, ihdr]);
}

function validManifest(overrides = {}) {
  return {
    name: 'gatetest',
    displayName: 'GateTest — Code Quality Gate',
    publisher: 'GateTestHQ',
    version: '1.1.4',
    engines: { vscode: '^1.85.0' },
    main: './out/extension.js',
    icon: 'images/icon.png',
    license: 'SEE LICENSE IN LICENSE',
    activationEvents: ['onStartupFinished'],
    contributes: { commands: [{ command: 'gatetest.scanWorkspace', title: 'GateTest: Scan Workspace' }] },
    ...overrides,
  };
}

function makeMockIo(files) {
  const map = new Map(Object.entries(files).map(([k, v]) => [k.replace(/^\.\//, ''), Buffer.isBuffer(v) ? v : Buffer.from(v)]));
  return {
    fileExists: (rel) => map.has(rel.replace(/^\.\//, '')),
    readFileBytes: (rel) => map.get(rel.replace(/^\.\//, '')) || null,
  };
}

function validFiles(overrides = {}) {
  return {
    'images/icon.png': makeMinimalPng(128, 128),
    'out/extension.js': 'module.exports = { activate() {} };\n',
    'README.md': '# GateTest\nCode quality gate.\n',
    LICENSE: 'Proprietary License\nAll rights reserved.\n',
    ...overrides,
  };
}

describe('GT-F.62 IDE extension manifest & asset packaging verifier', () => {
  it('control: valid VS Code / Cursor / Windsurf manifest and PNG asset pass all targets', () => {
    const res = auditIdeExtensionManifest(validManifest(), makeMockIo(validFiles()));
    assert.strictEqual(res.status, 'PASSED');
    assert.deepStrictEqual(res.targets, { vscode: 'PASSED', cursor: 'PASSED', windsurf: 'PASSED' });
    assert.deepStrictEqual(res.violations, []);
    assert.strictEqual(res.checkedAssets.icon.validPng, true);
    assert.strictEqual(res.checkedAssets.icon.width, 128);
    assert.strictEqual(res.checkedAssets.icon.height, 128);
    assert.strictEqual(res.checkedAssets.main.status, 'PASSED');
    assert.strictEqual(res.checkedAssets.readme.status, 'PASSED');
    assert.strictEqual(res.checkedAssets.license.status, 'PASSED');
  });

  it('rejects SVG icons, spoofed non-PNG magic bytes, missing icons, and unsafe paths', () => {
    const svg = auditIdeExtensionManifest(validManifest({ icon: 'images/icon.svg' }), makeMockIo(validFiles({ 'images/icon.svg': '<svg/>' })));
    assert.strictEqual(svg.status, 'BLOCKED');
    assert.ok(svg.violations.some((v) => v.code === 'icon-svg-rejected'));

    const spoof = auditIdeExtensionManifest(validManifest(), makeMockIo(validFiles({ 'images/icon.png': '<svg xmlns="http://www.w3.org/2000/svg"/>' })));
    assert.strictEqual(spoof.status, 'BLOCKED');
    assert.ok(spoof.violations.some((v) => v.code === 'icon-invalid-png-magic'));
    assert.strictEqual(hasPngMagic(Buffer.from('<svg/>')), false);
    assert.strictEqual(parsePngDimensions(makeMinimalPng(400, 400)).width, 400);

    const files = validFiles();
    delete files['images/icon.png'];
    const missing = auditIdeExtensionManifest(validManifest(), makeMockIo(files));
    assert.strictEqual(missing.status, 'BLOCKED');
    assert.ok(missing.violations.some((v) => v.code === 'icon-missing'));

    const traversal = auditIdeExtensionManifest(validManifest({ icon: '../outside.png' }), makeMockIo(validFiles()));
    assert.strictEqual(traversal.status, 'BLOCKED');
    assert.ok(traversal.violations.some((v) => v.code === 'unsafe-asset-path'));
  });

  it('enforces proprietary license truth and rejects accidental MIT or OSS license files', () => {
    const mit = auditIdeExtensionManifest(validManifest({ license: 'MIT' }), makeMockIo(validFiles()));
    assert.strictEqual(mit.status, 'BLOCKED');
    assert.ok(mit.violations.some((v) => v.code === 'license-not-proprietary'));

    const ossBody = auditIdeExtensionManifest(validManifest(), makeMockIo(validFiles({ LICENSE: 'MIT License\nPermission is hereby granted, free of charge' })));
    assert.strictEqual(ossBody.status, 'BLOCKED');
    assert.ok(ossBody.violations.some((v) => v.code === 'license-file-oss-mismatch'));

    const unlicensed = auditIdeExtensionManifest(validManifest({ license: 'UNLICENSED' }), makeMockIo(validFiles()));
    assert.strictEqual(unlicensed.status, 'PASSED');
  });

  it('validates SemVer, engines.vscode, Cursor/Windsurf Open VSX baseline, activationEvents, and contributes', () => {
    const badMeta = auditIdeExtensionManifest(validManifest({ version: '1.1', displayName: '', publisher: 'bad publisher!', engines: { vscode: '*' }, activationEvents: ['*'], contributes: {} }), makeMockIo(validFiles()));
    assert.strictEqual(badMeta.status, 'BLOCKED');
    for (const code of ['invalid-version', 'missing-field', 'invalid-publisher', 'invalid-engines-vscode', 'wildcard-activation-event', 'invalid-contributes']) {
      assert.ok(badMeta.violations.some((v) => v.code === code), `expected violation ${code}`);
    }

    const tooNew = auditIdeExtensionManifest(validManifest({ engines: { vscode: '^1.120.0' } }), makeMockIo(validFiles()));
    assert.strictEqual(tooNew.status, 'BLOCKED');
    assert.strictEqual(tooNew.targets.vscode, 'PASSED');
    assert.strictEqual(tooNew.targets.cursor, 'BLOCKED');
    assert.strictEqual(tooNew.targets.windsurf, 'BLOCKED');
    assert.ok(tooNew.violations.some((v) => v.code === 'open-vsx-engine-too-new'));

    const proposed = auditIdeExtensionManifest(validManifest({ enabledApiProposals: ['testProposal'] }), makeMockIo(validFiles()));
    assert.strictEqual(proposed.status, 'BLOCKED');
    assert.ok(proposed.violations.some((v) => v.code === 'proposed-api-disallowed'));
  });

  it('blocks broken main entrypoint and missing README assets', () => {
    const noMain = validFiles();
    delete noMain['out/extension.js'];
    const r1 = auditIdeExtensionManifest(validManifest(), makeMockIo(noMain));
    assert.strictEqual(r1.status, 'BLOCKED');
    assert.ok(r1.violations.some((v) => v.code === 'main-entrypoint-missing'));

    const noReadme = validFiles();
    delete noReadme['README.md'];
    const r2 = auditIdeExtensionManifest(validManifest(), makeMockIo(noReadme));
    assert.strictEqual(r2.status, 'BLOCKED');
    assert.ok(r2.violations.some((v) => v.code === 'readme-missing'));
  });

  it('reports honest NOT CHECKED when manifest, disk adapter, directory, or JSON is missing/corrupt', () => {
    const noManifest = auditIdeExtensionManifest(null);
    assert.strictEqual(noManifest.status, 'NOT CHECKED');
    assert.deepStrictEqual(noManifest.targets, { vscode: 'NOT CHECKED', cursor: 'NOT CHECKED', windsurf: 'NOT CHECKED' });

    const noIo = auditIdeExtensionManifest(validManifest());
    assert.strictEqual(noIo.status, 'NOT CHECKED');
    assert.strictEqual(noIo.targets.vscode, 'NOT CHECKED');

    const missingDir = auditRepoIdeExtension(path.join(makeTempDir('gt-f62-none-'), 'absent'));
    assert.strictEqual(missingDir.status, 'NOT CHECKED');

    const corruptDir = makeTempDir('gt-f62-corrupt-');
    fs.writeFileSync(path.join(corruptDir, 'package.json'), '{not-valid-json');
    const corrupt = auditRepoIdeExtension(corruptDir);
    assert.strictEqual(corrupt.status, 'NOT CHECKED');
    assert.match(corrupt.reason, /invalid JSON/i);
  });

  it('audits a real on-disk temp extension directory cleanly to PASSED', () => {
    const dir = makeTempDir('gt-f62-pass-');
    fs.mkdirSync(path.join(dir, 'images'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'out'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify(validManifest(), null, 2));
    fs.writeFileSync(path.join(dir, 'images', 'icon.png'), makeMinimalPng(256, 256));
    fs.writeFileSync(path.join(dir, 'out', 'extension.js'), 'exports.activate = () => {};\n');
    fs.writeFileSync(path.join(dir, 'README.md'), '# Extension\n');
    fs.writeFileSync(path.join(dir, 'LICENSE'), 'Proprietary License\n');
    const res = auditRepoIdeExtension(dir);
    assert.strictEqual(res.status, 'PASSED');
    assert.deepStrictEqual(res.targets, { vscode: 'PASSED', cursor: 'PASSED', windsurf: 'PASSED' });
    assert.strictEqual(res.checkedAssets.icon.width, 256);
  });

  it('audits this repository vscode-extension directory with honest asset verification', () => {
    const extDir = path.resolve(__dirname, '..', 'vscode-extension');
    const res = auditRepoIdeExtension(extDir);
    assert.strictEqual(res.checkedAssets.icon.status, 'PASSED');
    assert.strictEqual(res.checkedAssets.icon.validPng, true);
    assert.ok(res.checkedAssets.icon.width >= 128 && res.checkedAssets.icon.height >= 128);
    assert.strictEqual(res.checkedAssets.readme.status, 'PASSED');
    assert.strictEqual(res.checkedAssets.license.status, 'PASSED');
    const mainExists = fs.existsSync(path.join(extDir, 'out', 'extension.js'));
    if (mainExists) {
      assert.strictEqual(res.status, 'PASSED');
      assert.deepStrictEqual(res.violations, []);
    } else {
      assert.strictEqual(res.status, 'BLOCKED');
      assert.deepStrictEqual(res.violations.map((v) => v.code), ['main-entrypoint-missing']);
    }
  });
});
