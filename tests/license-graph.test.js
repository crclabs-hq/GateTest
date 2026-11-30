'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { makeTempDir, removeTempDir, tempDirEnv } = require('./helpers/tmp-dir');

const {
  analyzeLicenseGraph,
  analyzeLockfileContents,
  classifySpdxLicense,
  buildLicenseCycloneDxBom,
} = require('../src/core/license-graph');

function writeFixture(root, rel, content) {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf8');
}

describe('SPDX License Normalization & Compound Expression Classifier', () => {
  it('classifies strong-copyleft, weak-copyleft, permissive, and missing/unknown accurately', () => {
    const agpl = classifySpdxLicense('AGPL-3.0-only');
    assert.strictEqual(agpl.category, 'strong-copyleft');
    assert.strictEqual(agpl.status, 'BLOCKED');
    assert.strictEqual(agpl.isSpdxId, true);

    const gplPlus = classifySpdxLicense('GPL-3.0-or-later');
    assert.strictEqual(gplPlus.category, 'strong-copyleft');
    assert.strictEqual(gplPlus.status, 'BLOCKED');

    const sspl = classifySpdxLicense('SSPL-1.0');
    assert.strictEqual(sspl.category, 'strong-copyleft');
    assert.strictEqual(sspl.status, 'BLOCKED');

    const lgpl = classifySpdxLicense('LGPL-2.1-only');
    assert.strictEqual(lgpl.category, 'weak-copyleft');
    assert.strictEqual(lgpl.status, 'ADVISORY');

    const mpl = classifySpdxLicense('MPL-2.0');
    assert.strictEqual(mpl.category, 'weak-copyleft');
    assert.strictEqual(mpl.status, 'ADVISORY');

    for (const id of ['MIT', 'ISC', 'BSD-2-Clause', 'BSD-3-Clause', 'Apache-2.0', '0BSD', 'Unlicense', 'CC0-1.0', 'Zlib', 'BlueOak-1.0.0', 'Python-2.0']) {
      const res = classifySpdxLicense(id);
      assert.strictEqual(res.category, 'permissive', `${id} should be permissive`);
      assert.strictEqual(res.status, 'PASSED');
      assert.strictEqual(res.isSpdxId, true);
    }

    const missing = classifySpdxLicense('');
    assert.strictEqual(missing.category, 'missing-or-unknown');
    assert.strictEqual(missing.status, 'NOT CHECKED');
    assert.strictEqual(missing.normalized, 'UNKNOWN');

    const unlicensed = classifySpdxLicense('UNLICENSED');
    assert.strictEqual(unlicensed.category, 'missing-or-unknown');
    assert.strictEqual(unlicensed.status, 'ADVISORY');

    const seeFile = classifySpdxLicense('SEE LICENSE IN LICENSE.md');
    assert.strictEqual(seeFile.category, 'missing-or-unknown');
    assert.strictEqual(seeFile.status, 'ADVISORY');
  });

  it('Positive control 3: evaluates SPDX compound AND/OR expressions deterministically', () => {
    const conjunctive = classifySpdxLicense('MIT AND GPL-3.0-only');
    assert.strictEqual(conjunctive.category, 'strong-copyleft');
    assert.strictEqual(conjunctive.status, 'BLOCKED');
    assert.strictEqual(conjunctive.isCompound, true);
    assert.strictEqual(conjunctive.isSpdxExpression, true);

    const dualLicense = classifySpdxLicense('MIT OR GPL-3.0-only');
    assert.strictEqual(dualLicense.category, 'permissive');
    assert.strictEqual(dualLicense.status, 'PASSED');
    assert.strictEqual(dualLicense.isCompound, true);
    assert.strictEqual(dualLicense.isSpdxExpression, true);

    const nested = classifySpdxLicense('(Apache-2.0 OR MIT) AND (LGPL-3.0-only OR GPL-3.0-only)');
    assert.strictEqual(nested.category, 'weak-copyleft');
    assert.strictEqual(nested.status, 'ADVISORY');
    assert.strictEqual(nested.isSpdxExpression, true);
  });
});

describe('Offline Transitive Lockfile License Graph & CycloneDX 1.6 Export', () => {
  let tmp;
  beforeEach(() => { tmp = makeTempDir('gt-lic-graph-'); });
  afterEach(() => { if (tmp) removeTempDir(tmp); tmp = null; });

  it('Positive control 1: detects 3-hop transitive AGPL-3.0-only in package-lock.json v3', () => {
    writeFixture(tmp, 'package.json', JSON.stringify({
      name: 'enterprise-portal',
      version: '1.0.0',
      dependencies: { 'web-ui': '^2.0.0' },
    }));
    writeFixture(tmp, 'package-lock.json', JSON.stringify({
      name: 'enterprise-portal',
      lockfileVersion: 3,
      packages: {
        '': { name: 'enterprise-portal', version: '1.0.0', dependencies: { 'web-ui': '^2.0.0' } },
        'node_modules/web-ui': { version: '2.1.0', license: 'MIT', dependencies: { 'report-kit': '^1.4.0' } },
        'node_modules/report-kit': { version: '1.4.2', license: 'Apache-2.0', optionalDependencies: { 'pdf-engine': '^3.0.0' } },
        'node_modules/pdf-engine': { version: '3.0.1', license: 'AGPL-3.0-only' },
      },
    }));

    const res = analyzeLicenseGraph(tmp);
    assert.strictEqual(res.status, 'BLOCKED');
    assert.deepStrictEqual(res.parsedFiles, ['package-lock.json']);
    assert.strictEqual(res.summary.strongCopyleft, 1);
    assert.strictEqual(res.findings.length, 1);
    assert.strictEqual(res.findings[0].category, 'strong-copyleft');
    assert.strictEqual(res.findings[0].status, 'BLOCKED');
    assert.strictEqual(res.findings[0].package, 'pdf-engine');
    assert.strictEqual(res.findings[0].hops, 3);
    assert.deepStrictEqual(res.findings[0].hopPath, ['root', 'web-ui', 'report-kit', 'pdf-engine']);
  });

  it('Positive control 2: detects transitive GPL-3.0-or-later in composer.lock with exact hop path', () => {
    writeFixture(tmp, 'composer.json', JSON.stringify({
      name: 'acme/wp-platform',
      require: { 'acme/checkout-sdk': '^1.0' },
    }));
    writeFixture(tmp, 'composer.lock', JSON.stringify({
      packages: [
        { name: 'acme/checkout-sdk', version: '1.2.0', license: ['MIT'], require: { 'acme/invoice-builder': '^2.0', php: '>=8.1' } },
        { name: 'acme/invoice-builder', version: '2.0.1', license: ['BSD-3-Clause'], require: { 'legacy/barcode-gpl': '^0.9' } },
        { name: 'legacy/barcode-gpl', version: '0.9.4', license: ['GPL-3.0-or-later'], require: {} },
      ],
    }));

    const res = analyzeLicenseGraph(tmp);
    assert.strictEqual(res.status, 'BLOCKED');
    assert.strictEqual(res.findings.length, 1);
    assert.strictEqual(res.findings[0].package, 'legacy/barcode-gpl');
    assert.strictEqual(res.findings[0].category, 'strong-copyleft');
    assert.strictEqual(res.findings[0].status, 'BLOCKED');
    assert.strictEqual(res.findings[0].hops, 3);
    assert.deepStrictEqual(res.findings[0].hopPath, ['root', 'acme/checkout-sdk', 'acme/invoice-builder', 'legacy/barcode-gpl']);
  });

  it('Negative control 1: clean all-MIT/Apache-2.0/BSD-3-Clause npm + Composer lockfiles report PASSED with 0 copyleft findings', () => {
    writeFixture(tmp, 'package-lock.json', JSON.stringify({
      name: 'clean-app',
      lockfileVersion: 3,
      packages: {
        '': { name: 'clean-app', version: '1.0.0', dependencies: { 'ui-core': '1.0.0' } },
        'node_modules/ui-core': { version: '1.0.0', license: 'MIT', dependencies: { 'safe-icons': '2.0.0' } },
        'node_modules/safe-icons': { version: '2.0.0', license: 'Apache-2.0' },
      },
    }));
    writeFixture(tmp, 'composer.json', JSON.stringify({
      name: 'acme/clean-php',
      require: { 'psr/log': '^3.0' },
    }));
    writeFixture(tmp, 'composer.lock', JSON.stringify({
      packages: [
        { name: 'psr/log', version: '3.0.0', license: ['MIT'], require: { 'acme/helper': '^1.0' } },
        { name: 'acme/helper', version: '1.0.0', license: ['BSD-3-Clause'], require: {} },
      ],
    }));

    const res = analyzeLicenseGraph(tmp);
    assert.strictEqual(res.status, 'PASSED');
    assert.strictEqual(res.findings.length, 0);
    assert.strictEqual(res.summary.strongCopyleft, 0);
    assert.strictEqual(res.summary.weakCopyleft, 0);
    assert.strictEqual(res.summary.permissive, 4);
  });

  it('Negative control 2: empty repository with no lockfiles reports NOT CHECKED honestly', () => {
    const res = analyzeLicenseGraph(tmp);
    assert.strictEqual(res.status, 'NOT CHECKED');
    assert.deepStrictEqual(res.parsedFiles, []);
    assert.strictEqual(res.packages.length, 0);
    assert.strictEqual(res.findings.length, 0);
  });

  it('parses Cargo, Go (honest UNKNOWN), and Python (poetry.lock + requirements.txt) graphs offline', () => {
    const res = analyzeLockfileContents({
      'Cargo.toml': '[package]\nname = "svc"\n[dependencies]\nhttp-kit = "1.0"\n',
      'Cargo.lock': [
        '[[package]]', 'name = "svc"', 'version = "0.1.0"', 'dependencies = ["http-kit"]', '',
        '[[package]]', 'name = "http-kit"', 'version = "1.0.0"', 'license = "MIT"', 'dependencies = ["codec 0.2.0"]', '',
        '[[package]]', 'name = "codec"', 'version = "0.2.0"', 'license = "Apache-2.0"', '',
      ].join('\n'),
      'go.mod': 'module example.com/svc\n\nrequire (\n\tgolang.org/x/net v0.28.0\n\tgolang.org/x/text v0.17.0 // indirect\n)\n',
      'go.sum': 'golang.org/x/net v0.28.0 h1:abc=\ngolang.org/x/text v0.17.0 h1:def=\n',
      'poetry.lock': [
        '[[package]]', 'name = "fastapi"', 'version = "0.115.0"', 'license = "MIT"',
        '[package.dependencies]', 'starlette = ">=0.38"', '',
        '[[package]]', 'name = "starlette"', 'version = "0.38.6"', 'license = "BSD-3-Clause"', '',
      ].join('\n'),
      'requirements.txt': 'requests==2.32.3\n',
    });

    const codec = res.packages.find((p) => p.name === 'codec');
    assert.deepStrictEqual(codec.hopPath, ['root', 'http-kit', 'codec']);
    assert.strictEqual(codec.hops, 2);

    const goNet = res.packages.find((p) => p.name === 'golang.org/x/net');
    const goText = res.packages.find((p) => p.name === 'golang.org/x/text');
    assert.strictEqual(goNet.direct, true);
    assert.strictEqual(goNet.license.normalized, 'UNKNOWN');
    assert.strictEqual(goNet.license.status, 'NOT CHECKED');
    assert.strictEqual(goText.direct, false);

    const starlette = res.packages.find((p) => p.name === 'starlette');
    assert.deepStrictEqual(starlette.hopPath, ['root', 'fastapi', 'starlette']);
    assert.strictEqual(starlette.hops, 2);
    assert.ok(res.packages.some((p) => p.name === 'requests' && p.version === '2.32.3'));
  });

  it('rejects symlinked and oversized lockfiles deterministically via notChecked', () => {
    const outsideDir = makeTempDir('gt-lic-outside-');
    const outsideFile = path.join(outsideDir, 'outside.json');
    fs.writeFileSync(outsideFile, JSON.stringify({ name: 'outside', lockfileVersion: 3, packages: {} }));
    try {
      fs.symlinkSync(outsideFile, path.join(tmp, 'package-lock.json'));
      writeFixture(tmp, 'composer.lock', JSON.stringify({ packages: [{ name: 'a/b', version: '1.0.0', license: ['MIT'] }] }));
      const res = analyzeLicenseGraph(tmp, { maxBytes: 32 });
      assert.ok(res.notChecked.some((n) => n.file === 'package-lock.json' && n.reason === 'symlink-rejected'));
      assert.ok(res.notChecked.some((n) => n.file === 'composer.lock' && /exceeds 32 byte cap/.test(n.reason)));
      assert.strictEqual(res.status, 'NOT CHECKED');
    } finally {
      removeTempDir(outsideDir);
    }
  });

  it('External zero-mock validation: exported CycloneDX 1.6 SBOM passes official cyclonedx validate v1_6', (t) => {
    const dir = tmp;
    t.after(() => removeTempDir(dir));
    const graphRes = analyzeLockfileContents({
      'package-lock.json': JSON.stringify({
        name: 'sovereign-demo',
        lockfileVersion: 3,
        packages: {
          '': { name: 'sovereign-demo', version: '1.0.0', dependencies: { 'web-ui': '^1.0.0', '@acme/dual': '^1.0.0' } },
          'node_modules/web-ui': { version: '1.0.0', license: 'MIT', dependencies: { 'pdf-engine': '^2.0.0' } },
          'node_modules/pdf-engine': { version: '2.0.0', license: 'AGPL-3.0-only' },
          'node_modules/@acme/dual': { version: '1.0.0', license: 'MIT OR GPL-3.0-only' },
        },
      }),
      'go.mod': 'module example.com/demo\nrequire golang.org/x/crypto v0.27.0\n',
    }, { appName: 'sovereign-demo' });

    const bom = buildLicenseCycloneDxBom(graphRes, { timestamp: '2026-11-27T00:00:00.000Z' });
    assert.strictEqual(bom.bomFormat, 'CycloneDX');
    assert.strictEqual(bom.specVersion, '1.6');
    assert.match(bom.serialNumber, /^urn:uuid:[0-9a-f-]{36}$/);
    assert.strictEqual(bom.version, 1);

    const pdfComp = bom.components.find((c) => c.name === 'pdf-engine');
    assert.deepStrictEqual(pdfComp.licenses, [{ license: { id: 'AGPL-3.0-only' } }]);
    const dualComp = bom.components.find((c) => c.name === '@acme/dual');
    assert.deepStrictEqual(dualComp.licenses, [{ expression: 'MIT OR GPL-3.0-only' }]);
    const goComp = bom.components.find((c) => c.name === 'golang.org/x/crypto');
    assert.deepStrictEqual(goComp.licenses, [{ license: { name: 'UNKNOWN' } }]);
    assert.ok(bom.dependencies.some((d) => d.ref === 'pkg:npm/web-ui@1.0.0' && d.dependsOn.includes('pkg:npm/pdf-engine@2.0.0')));

    const bomPath = path.join(tmp, 'license-sbom.cdx.json');
    fs.writeFileSync(bomPath, JSON.stringify(bom, null, 2), 'utf8');

    const cliBin = process.env.CYCLONEDX_BIN || '/opt/homebrew/bin/cyclonedx';
    const spawnOpts = { encoding: 'utf8', env: { ...process.env, ...tempDirEnv(dir) } };
    const check = spawnSync(cliBin, ['validate', '--input-version', 'v1_6', '--fail-on-errors', '--input-file', bomPath], spawnOpts);
    if (check.error && check.error.code === 'ENOENT') {
      const fallback = spawnSync('cyclonedx', ['validate', '--input-version', 'v1_6', '--fail-on-errors', '--input-file', bomPath], spawnOpts);
      if (fallback.error && fallback.error.code === 'ENOENT') {
        t.skip('cyclonedx CLI binary not installed in this environment (NOT CHECKED)');
        return;
      }
      assert.strictEqual(fallback.status, 0, `cyclonedx validate failed:\n${fallback.stdout}\n${fallback.stderr}`);
      return;
    }
    assert.strictEqual(check.status, 0, `cyclonedx validate failed:\n${check.stdout}\n${check.stderr}`);
  });
});
