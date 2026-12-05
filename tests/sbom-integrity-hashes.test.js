'use strict';

// A lockfile's `integrity` is the component hash. vite (pnpm-lock.yaml, 1212 integrity lines) produced
// 1332 components and 0 hashes; axios (package-lock.json) 970 and 0, so the NTIA rule
// `sbom:missing-hashes-or-supplier` fired on every component. Both generators now carry it.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { makeTempDir, removeTempDir } = require('./helpers/tmp-dir');
const { buildCycloneDx } = require('../src/core/sbom-cyclonedx');
const { analyzeLockfileContents, buildLicenseCycloneDxBom } = require('../src/core/license-graph');

const SHA512 = 'sha512-v2kDEe57lecTulaDIuNTPy3Ry4gLGJ6Z1O3vE1krgXZNrsQ+LFTGHVxVjcXPs17LhbZVGedAJv8XZ1tvj5FvSg==';
const HEX = Buffer.from(SHA512.slice(7), 'base64').toString('hex');

const PNPM = [
  "lockfileVersion: '9.0'", 'importers:', '  .:', '    dependencies:', '      express:', '        specifier: 4.19.2', '        version: 4.19.2',
  'packages:', '  express@4.19.2:', `    resolution: {integrity: ${SHA512}}`, '  nohash@1.0.0:', '    resolution: {tarball: https://example.invalid/x.tgz}',
  'snapshots:', '  express@4.19.2: {}', '  nohash@1.0.0: {}', '',
].join('\n');

const NPM = JSON.stringify({
  name: 'app', lockfileVersion: 3,
  packages: {
    '': { name: 'app', dependencies: { express: '4.19.2', bare: '1.0.0' } },
    'node_modules/express': { version: '4.19.2', license: 'MIT', integrity: SHA512 },
    'node_modules/bare': { version: '1.0.0', license: 'MIT' },
  },
});

const byName = (bom, name) => bom.components.find((c) => c.name === name);

describe('SBOM hashes come from the lockfile integrity', () => {
  it('buildCycloneDx on pnpm-lock.yaml: hash where integrity exists, none invented where it does not', (t) => {
    const dir = makeTempDir('gt-sbom-pnpm-'); t.after(() => removeTempDir(dir));
    fs.writeFileSync(path.join(dir, 'pnpm-lock.yaml'), PNPM);
    const { bom } = buildCycloneDx(dir);
    assert.deepEqual(byName(bom, 'express').hashes, [{ alg: 'SHA-512', content: HEX }]);
    assert.equal(byName(bom, 'nohash').hashes, undefined);
  });

  it('license-graph SBOM: package-lock.json and pnpm-lock.yaml integrity become hashes; absent stays absent', () => {
    const npm = buildLicenseCycloneDxBom(analyzeLockfileContents({ 'package-lock.json': NPM }, { appName: 'app' }));
    assert.deepEqual(byName(npm, 'express').hashes, [{ alg: 'SHA-512', content: HEX }]);
    assert.equal(byName(npm, 'bare').hashes, undefined);

    const pnpm = buildLicenseCycloneDxBom(analyzeLockfileContents({ 'pnpm-lock.yaml': PNPM }, { appName: 'app' }));
    assert.deepEqual(byName(pnpm, 'express').hashes, [{ alg: 'SHA-512', content: HEX }]);
    assert.equal(byName(pnpm, 'nohash').hashes, undefined);
  });
});
