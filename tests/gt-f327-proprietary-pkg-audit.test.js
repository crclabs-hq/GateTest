'use strict';

const { describe, it } = require('node:test');
const assert = require('assert/strict');
const fs = require('fs');
const path = require('path');

const {
  STATUS,
  auditProprietaryPackageManifest,
  auditPackedTarballEntries,
  auditProprietaryReleaseReadiness,
} = require('../src/core/proprietary-pkg-audit');

const CLEAN_MANIFEST = { name: '@gatetest/cli', version: '1.0.0', license: 'SEE LICENSE IN LICENSE' };
const CLEAN_DEPS = [
  { name: '@modelcontextprotocol/sdk', license: 'MIT' },
  { name: 'acorn', license: 'MIT' },
  { name: 'pixelmatch', license: 'ISC' },
  { name: 'pngjs', license: 'MIT' },
  { name: 'dual-lib', license: '(MIT OR GPL-2.0-only)' },
];
const CLEAN_TARBALL = [
  { path: 'package.json' },
  { path: 'README.md' },
  { path: 'LICENSE' },
  { path: 'bin/gatetest.js' },
  { path: 'dist/index.js' },
  { path: 'dist/engine.cjs' },
  { path: 'lib/rule-standing.json' },
];

describe('[GT-F.327] auditProprietaryPackageManifest', () => {
  it('NEGATIVE CONTROL: accepts UNLICENSED and SEE LICENSE IN with permissive deps', () => {
    const res1 = auditProprietaryPackageManifest(CLEAN_MANIFEST, CLEAN_DEPS);
    assert.equal(res1.status, STATUS.PASSED);
    assert.equal(res1.license, 'SEE LICENSE IN LICENSE');
    assert.deepEqual(res1.copyleftViolations, []);
    assert.deepEqual(res1.unknownLicenseDeps, []);

    const res2 = auditProprietaryPackageManifest({ license: 'UNLICENSED' }, []);
    assert.equal(res2.status, STATUS.PASSED);
    assert.equal(res2.license, 'UNLICENSED');
  });

  it('POSITIVE CONTROL: blocks non-proprietary, open-source, or missing top-level license', () => {
    for (const bad of ['MIT', 'Apache-2.0', 'GPL-3.0-only', 'Unlicense', '', null, 'SEE LICENSE IN ../LICENSE']) {
      const res = auditProprietaryPackageManifest({ license: bad }, CLEAN_DEPS);
      assert.equal(res.status, STATUS.BLOCKED, `expected BLOCKED for license=${String(bad)}`);
    }
  });

  it('POSITIVE CONTROL: blocks copyleft and source-available runtime dependencies', () => {
    const badDeps = [
      { name: 'a-gpl', license: 'GPL-3.0-only' },
      { name: 'b-gpl-plus', license: 'GPL-2.0+' },
      { name: 'c-agpl', license: 'AGPL-3.0-or-later' },
      { name: 'd-lgpl', license: 'LGPL-2.1-only' },
      { name: 'e-sspl', license: 'SSPL-1.0' },
      { name: 'f-busl', license: 'BUSL-1.1' },
      { name: 'g-mpl', license: 'MPL-2.0' },
      { name: 'h-and', license: '(MIT AND GPL-2.0-only)' },
    ];
    const res = auditProprietaryPackageManifest(CLEAN_MANIFEST, badDeps);
    assert.equal(res.status, STATUS.BLOCKED);
    assert.deepEqual(res.copyleftViolations.map((v) => v.name), badDeps.map((d) => d.name));
  });

  it('CONTROL PAIR: MPL-2.0 is blocked by default and allowed only when allowMpl is true', () => {
    const deps = [{ name: 'mpl-pkg', license: 'MPL-2.0' }];
    assert.equal(auditProprietaryPackageManifest(CLEAN_MANIFEST, deps).status, STATUS.BLOCKED);
    assert.equal(auditProprietaryPackageManifest(CLEAN_MANIFEST, deps, { allowMpl: true }).status, STATUS.PASSED);
    const mixed = [...deps, { name: 'gpl-pkg', license: 'GPL-3.0-only' }];
    assert.equal(auditProprietaryPackageManifest(CLEAN_MANIFEST, mixed, { allowMpl: true }).status, STATUS.BLOCKED);
  });

  it('THREE-STATE HONESTY: unknown/missing dep license or missing inputs return NOT CHECKED', () => {
    const resUnknown = auditProprietaryPackageManifest(CLEAN_MANIFEST, [
      { name: 'ok-dep', license: 'Apache-2.0' },
      { name: 'mystery-a', license: 'UNKNOWN' },
      { name: 'mystery-b', license: '' },
      { name: 'mystery-c', license: 'SEE LICENSE IN CUSTOM.txt' },
    ]);
    assert.equal(resUnknown.status, STATUS.NOT_CHECKED);
    assert.deepEqual(resUnknown.unknownLicenseDeps.map((d) => d.name), ['mystery-a', 'mystery-b', 'mystery-c']);
    assert.equal(auditProprietaryPackageManifest(null, CLEAN_DEPS).status, STATUS.NOT_CHECKED);
    assert.equal(auditProprietaryPackageManifest(CLEAN_MANIFEST, null).status, STATUS.NOT_CHECKED);
  });
});

describe('[GT-F.327] auditPackedTarballEntries', () => {
  it('NEGATIVE CONTROL: clean compiled tarball with string or npm-pack object entries passes', () => {
    const res = auditPackedTarballEntries(CLEAN_TARBALL);
    assert.equal(res.status, STATUS.PASSED);
    assert.deepEqual(res.violations, []);
    assert.equal(res.compiledCount, 2);
    assert.equal(res.totalFiles, CLEAN_TARBALL.length);

    const prefixed = auditPackedTarballEntries(['package/package.json', 'package/build/cli.cjs'], {
      requireCompiledDir: 'build/',
    });
    assert.equal(prefixed.status, STATUS.PASSED);
    assert.equal(prefixed.compiledCount, 1);
  });

  it('POSITIVE CONTROL: blocks raw engine source, source maps, tests, env files, and secrets docs', () => {
    const leaky = [
      'dist/index.js', 'src/modules/security.js', 'src/core/proprietary-pkg-audit.js',
      'dist/index.js.map', 'tests/gt-f327-proprietary-pkg-audit.test.js',
      '.env', 'config/.env.production', 'docs/ops/credential-inventory.json', 'AGENTS.md',
    ];
    const res = auditPackedTarballEntries(leaky);
    assert.equal(res.status, STATUS.BLOCKED);
    const rules = new Set(res.violations.map((v) => v.rule));
    for (const expected of [
      'raw-engine-source', 'source-map-leak', 'internal-test-leak',
      'env-file-leak', 'governance-or-secret-doc-leak',
    ]) {
      assert.ok(rules.has(expected), `expected rule ${expected}`);
    }
  });

  it('POSITIVE CONTROL: refuses empty or map-only compiled output dir as BLOCKED', () => {
    const empty = auditPackedTarballEntries([]);
    assert.equal(empty.status, STATUS.BLOCKED);
    assert.equal(empty.compiledCount, 0);
    assert.equal(empty.violations[0].rule, 'missing-compiled-output');

    const mapOnly = auditPackedTarballEntries(['package.json', 'dist/index.js.map']);
    assert.equal(mapOnly.status, STATUS.BLOCKED);
    assert.equal(mapOnly.compiledCount, 0);
    assert.ok(mapOnly.violations.some((v) => v.rule === 'source-map-leak'));
    assert.ok(mapOnly.violations.some((v) => v.rule === 'missing-compiled-output'));
  });

  it('THREE-STATE HONESTY: non-array or unparseable entries without violations return NOT CHECKED', () => {
    assert.equal(auditPackedTarballEntries(null).status, STATUS.NOT_CHECKED);
    const partial = auditPackedTarballEntries(['dist/index.js', { bad: true }]);
    assert.equal(partial.status, STATUS.NOT_CHECKED);
    assert.equal(partial.compiledCount, 1);
  });
});

describe('[GT-F.327] auditProprietaryReleaseReadiness', () => {
  it('enforces fail-closed precedence (BLOCKED > NOT CHECKED > PASSED)', () => {
    assert.equal(
      auditProprietaryReleaseReadiness({ pkgManifest: CLEAN_MANIFEST, depLicenses: CLEAN_DEPS, tarballFiles: CLEAN_TARBALL }).status,
      STATUS.PASSED,
    );
    assert.equal(
      auditProprietaryReleaseReadiness({ pkgManifest: { license: 'MIT' }, depLicenses: CLEAN_DEPS, tarballFiles: null }).status,
      STATUS.BLOCKED,
    );
    assert.equal(
      auditProprietaryReleaseReadiness({
        pkgManifest: CLEAN_MANIFEST,
        depLicenses: [{ name: 'unknown-pkg', license: 'UNKNOWN' }],
        tarballFiles: CLEAN_TARBALL,
      }).status,
      STATUS.NOT_CHECKED,
    );
  });

  it('REAL REPO CHECK: audits repository package.json and flags current uncompiled src/ packing', () => {
    const repoPkg = JSON.parse(fs.readFileSync(path.resolve(__dirname, '..', 'package.json'), 'utf8'));
    assert.equal(auditProprietaryPackageManifest(repoPkg, CLEAN_DEPS.slice(0, 4)).status, STATUS.PASSED);
    const currentPack = auditProprietaryReleaseReadiness({
      pkgManifest: repoPkg,
      depLicenses: CLEAN_DEPS.slice(0, 4),
      tarballFiles: ['package.json', 'bin/gatetest.js', 'src/core/proprietary-pkg-audit.js', 'src/modules/security.js'],
    });
    assert.equal(currentPack.status, STATUS.BLOCKED);
    assert.ok(currentPack.tarball.violations.some((v) => v.rule === 'raw-engine-source'));
    assert.ok(currentPack.tarball.violations.some((v) => v.rule === 'missing-compiled-output'));
  });
});
