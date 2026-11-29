'use strict';

/**
 * Licence-resolution precision (control pairs). Measured 2026-11-29: 787 of
 * 1,119 false positives across the audit packs came from a lockfile entry
 * with no licence being reported as UNKNOWN. Every rule below has the real
 * defect that must still fire and the idiom beside it that must stay quiet.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { makeTempDir } = require('./helpers/tmp-dir');
const { analyzeLicenseGraph, classifySpdxLicense } = require('../src/core/license-graph');
const { matchLicenseText } = require('../src/core/license-offline-resolve');
const { createCoreContext } = require('../src/core/pack-context');
const { loadValidatedPack } = require('../packs/_sdk/pack-contract');

const REPO_ROOT = path.resolve(__dirname, '..');
const MIT_TEXT = 'MIT License\n\nCopyright (c) 2020 Someone\n\nPermission is hereby granted, free of charge, to any person obtaining a copy\nof this software and associated documentation files (the "Software"), to deal\nin the Software without restriction.\n\nThe above copyright notice and this permission notice shall be included in all\ncopies or substantial portions of the Software.\n';

function write(root, rel, content) {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, typeof content === 'string' ? content : JSON.stringify(content, null, 2));
}

/** A project with one npm dependency. `lockEntry` is merged into the lock entry; `rootLicense` is the project's own. */
function npmProject({ lockEntry = {}, rootLicense, v1 = false, extraFiles = {} } = {}) {
  const dir = makeTempDir('gt-lic-res-');
  write(dir, 'package.json', { name: 'app', version: '1.0.0', ...(rootLicense ? { license: rootLicense } : {}), dependencies: { dep: '1.0.0' } });
  write(dir, 'package-lock.json', v1
    ? { name: 'app', lockfileVersion: 1, dependencies: { dep: { version: '1.0.0', ...lockEntry } } }
    : { name: 'app', lockfileVersion: 3, packages: { '': { name: 'app', dependencies: { dep: '1.0.0' } }, 'node_modules/dep': { version: '1.0.0', ...lockEntry } } });
  for (const [rel, c] of Object.entries(extraFiles)) write(dir, rel, c);
  return dir;
}

const dep = (g) => g.packages.find((p) => p.name === 'dep');

describe('offline licence resolution (npm)', () => {
  it('v1 lockfile MIT package with node_modules present resolves quietly', () => {
    const dir = npmProject({ v1: true, extraFiles: { 'node_modules/dep/package.json': { name: 'dep', version: '1.0.0', license: 'MIT' } } });
    const g = analyzeLicenseGraph(dir);
    assert.equal(dep(g).license.normalized, 'MIT');
    assert.equal(dep(g).licenseSource, 'node_modules/dep/package.json');
    assert.equal(g.reportable.length, 0);
    assert.equal(g.notChecked.length, 0);
  });

  it('the same package without node_modules is NOT CHECKED, not a finding', () => {
    const g = analyzeLicenseGraph(npmProject({ v1: true }));
    assert.equal(g.reportable.length, 0, 'an unresolved licence is never a finding');
    assert.equal(g.findings.length, 0);
    assert.equal(g.summary.notCheckedPackages, 1);
    assert.equal(g.status, 'NOT CHECKED');
    assert.match(g.notChecked[0].reason, /licence not resolvable offline/);
    assert.match(g.notChecked[0].reason, /dep@1\.0\.0/);
  });

  it('a node_modules manifest of a different version is not used', () => {
    const g = analyzeLicenseGraph(npmProject({ v1: true, extraFiles: { 'node_modules/dep/package.json': { name: 'dep', version: '9.9.9', license: 'MIT' } } }));
    assert.equal(g.summary.notCheckedPackages, 1);
  });

  it('legacy `licenses` array resolves; a LICENSE text fingerprint resolves; a conflicting pair does not', () => {
    const legacy = analyzeLicenseGraph(npmProject({ v1: true, extraFiles: { 'node_modules/dep/package.json': { name: 'dep', version: '1.0.0', licenses: [{ type: 'MIT' }] } } }));
    assert.equal(dep(legacy).license.normalized, 'MIT');
    const text = analyzeLicenseGraph(npmProject({ v1: true, extraFiles: { 'node_modules/dep/package.json': { name: 'dep', version: '1.0.0' }, 'node_modules/dep/LICENSE': MIT_TEXT } }));
    assert.equal(dep(text).license.normalized, 'MIT');
    assert.match(dep(text).licenseSource, /text fingerprint/);
    const clash = analyzeLicenseGraph(npmProject({ v1: true, extraFiles: {
      'node_modules/dep/package.json': { name: 'dep', version: '1.0.0' },
      'node_modules/dep/LICENSE': MIT_TEXT,
      'node_modules/dep/LICENSE-ISC': 'Permission to use, copy, modify, and/or distribute this software for any purpose with or without fee is hereby granted.',
    } }));
    assert.equal(clash.summary.notCheckedPackages, 1, 'two different licence texts resolve to nothing');
  });

  it('a declared UNLICENSED still fires (control)', () => {
    const g = analyzeLicenseGraph(npmProject({ lockEntry: { license: 'UNLICENSED' } }));
    assert.equal(g.reportable.length, 1);
    assert.equal(g.reportable[0].license.normalized, 'UNLICENSED');
    assert.equal(g.notChecked.length, 0);
  });

  it('SEE LICENSE IN still fires (control)', () => {
    const g = analyzeLicenseGraph(npmProject({ lockEntry: { license: 'SEE LICENSE IN LICENSE.md' } }));
    assert.equal(g.reportable.length, 1);
  });
});

describe('SPDX validity', () => {
  it('valid ids the old closed list rejected are not "missing or unverified"', () => {
    for (const id of ['W3C', 'Unicode-3.0', 'BSD-3-Clause-Clear', 'MIT AND W3C', 'GPL-2.0-only WITH Classpath-exception-2.0']) {
      assert.notEqual(classifySpdxLicense(id).category, 'missing-or-unknown', id);
    }
    assert.equal(classifySpdxLicense('W3C').isSpdxId, true);
  });

  it('control: a non-SPDX string and a source-available id still fire', () => {
    assert.equal(classifySpdxLicense('Custom Corp Licence').category, 'missing-or-unknown');
    assert.equal(classifySpdxLicense('BUSL-1.1').category, 'missing-or-unknown');
    assert.equal(classifySpdxLicense('BUSL-1.1').isSpdxId, true);
    // FSL is a valid SPDX id, but source-available: reported as such (never as "missing"), a real DD disclosure item.
    assert.equal(classifySpdxLicense('FSL-1.1-MIT').isSpdxId, true);
    assert.equal(classifySpdxLicense('FSL-1.1-MIT').category, 'missing-or-unknown');
    assert.equal(classifySpdxLicense('CECILL-2.1').category, 'strong-copyleft');
    assert.notEqual(classifySpdxLicense('GPL-2.0-only WITH Not-An-Exception').isSpdxExpression, true);
  });
});

describe('distribution scope and root compatibility', () => {
  const lock = (license, dev) => ({ lockEntry: { license, ...(dev ? { dev: true } : {}) } });

  it('GPL dev dependency is quiet; the same GPL dependency shipped fires (control pair)', () => {
    const quiet = analyzeLicenseGraph(npmProject({ ...lock('GPL-3.0-only', true), rootLicense: 'MIT' }));
    assert.equal(quiet.reportable.length, 0);
    assert.equal(dep(quiet).exempt, 'dev-only');
    const fires = analyzeLicenseGraph(npmProject({ ...lock('GPL-3.0-only', false), rootLicense: 'MIT' }));
    assert.equal(fires.reportable.length, 1);
    assert.equal(fires.status, 'BLOCKED');
  });

  it('includeDevLicenses brings dev dependencies back', () => {
    const g = analyzeLicenseGraph(npmProject({ ...lock('GPL-3.0-only', true), rootLicense: 'MIT' }), { includeDevLicenses: true });
    assert.equal(g.reportable.length, 1);
  });

  it('GPL dependency in a GPL root is quiet; in a proprietary or MIT root it fires', () => {
    assert.equal(analyzeLicenseGraph(npmProject({ ...lock('GPL-2.0'), rootLicense: 'GPL-2.0-or-later' })).reportable.length, 0);
    assert.equal(analyzeLicenseGraph(npmProject({ ...lock('GPL-2.0'), rootLicense: 'UNLICENSED' })).reportable.length, 1);
    assert.equal(analyzeLicenseGraph(npmProject({ ...lock('GPL-2.0'), rootLicense: 'MIT' })).reportable.length, 1);
    assert.equal(analyzeLicenseGraph(npmProject({ ...lock('GPL-2.0') })).reportable.length, 1, 'no root licence is never compatible');
  });

  it('AGPL shipped dependency in an MIT project fires; in a GPL-3.0 root it still fires', () => {
    assert.equal(analyzeLicenseGraph(npmProject({ ...lock('AGPL-3.0-only'), rootLicense: 'MIT' })).reportable.length, 1);
    assert.equal(analyzeLicenseGraph(npmProject({ ...lock('AGPL-3.0-only'), rootLicense: 'GPL-3.0-only' })).reportable.length, 1);
  });

  it('a WordPress plugin header supplies the root licence', () => {
    const dir = makeTempDir('gt-lic-wp-');
    write(dir, 'composer.lock', { packages: [{ name: 'a/shipped', version: '1.0.0', license: ['GPL-2.0-or-later'] }], 'packages-dev': [{ name: 'a/tool', version: '1.0.0', license: ['GPL-3.0-or-later'] }] });
    write(dir, 'plugin.php', '<?php\n/*\nPlugin Name: P\nLicense: GPLv2 or later\n*/\n');
    const g = analyzeLicenseGraph(dir);
    assert.equal(g.reportable.length, 0);
    assert.equal(g.packages.find((p) => p.name === 'a/tool').exempt, 'dev-only');
    assert.equal(g.packages.find((p) => p.name === 'a/shipped').exempt, 'root-compatible');
    const bare = makeTempDir('gt-lic-wp2-');
    write(bare, 'composer.lock', { packages: [{ name: 'a/shipped', version: '1.0.0', license: ['GPL-2.0-or-later'] }] });
    assert.equal(analyzeLicenseGraph(bare).reportable.length, 1, 'control: no root licence evidence, still fires');
  });
});

describe('licence text fingerprints', () => {
  it('matches the licence it declares and nothing else', () => {
    assert.equal(matchLicenseText(MIT_TEXT), 'MIT');
    assert.equal(matchLicenseText('                    GNU GENERAL PUBLIC LICENSE\n                       Version 3, 29 June 2007\n\n' + 'Everyone is permitted to copy and distribute verbatim copies of this license document. '.repeat(6) + 'see also the GNU Lesser General Public License'), 'GPL-3.0-only');
    assert.equal(matchLicenseText('Apache License\nVersion 2.0, January 2004'), 'Apache-2.0');
    assert.equal(matchLicenseText('Redistribution and use in source and binary forms, with or without modification, are permitted provided that: Redistributions in binary form must reproduce the above. Neither the name of X'), 'BSD-3-Clause');
    assert.equal(matchLicenseText('All rights reserved. Do not copy.'), null);
  });
});

describe('packs report NOT CHECKED, never an UNKNOWN finding', () => {
  for (const [pack, rules] of [['tech-dd-license', ['missing-package-license']], ['mergers-dataroom', ['dd-attribution-notices-gap']]]) {
    it(`${pack}: v1 lock without node_modules is not-checked; UNLICENSED fires`, () => {
      const run = (dir) => loadValidatedPack(path.join(REPO_ROOT, 'packs', pack), createCoreContext({ projectRoot: dir, repo: 'a/b', commitSha: 'abc' }))
        .run({ targetDir: dir, repo: 'a/b', commitSha: 'abc', timestamp: '2026-11-29T00:00:00.000Z' });
      const ids = (r) => (r.findings || []).filter((f) => rules.includes(f.ruleId)).length;
      const quiet = run(npmProject({ v1: true, rootLicense: 'MIT', extraFiles: { LICENSE: MIT_TEXT } }));
      assert.equal(ids(quiet), 0);
      assert.ok(JSON.stringify(quiet.notChecked).includes('licence not resolvable offline'));
      const fires = run(npmProject({ lockEntry: { license: 'UNLICENSED' }, rootLicense: 'MIT', extraFiles: { LICENSE: MIT_TEXT } }));
      assert.equal(ids(fires), 1);
    });
  }
});

describe('tech-dd-license: a valid SPDX id is never "missing"', () => {
  const run = (dir) => loadValidatedPack(path.join(REPO_ROOT, 'packs', 'tech-dd-license'), createCoreContext({ projectRoot: dir, repo: 'a/b', commitSha: 'abc' }))
    .run({ targetDir: dir, repo: 'a/b', commitSha: 'abc', timestamp: '2026-11-29T00:00:00.000Z' });
  const rules = (r) => (r.findings || []).map((f) => f.ruleId).filter((id) => /license/.test(id)).sort();

  it('W3C is quiet; FSL-1.1-MIT is a source-available finding; free text is still "missing"', () => {
    assert.deepEqual(rules(run(npmProject({ lockEntry: { license: 'W3C' }, rootLicense: 'MIT' }))), []);
    assert.deepEqual(rules(run(npmProject({ lockEntry: { license: 'FSL-1.1-MIT' }, rootLicense: 'MIT' }))), ['source-available-license']);
    assert.deepEqual(rules(run(npmProject({ lockEntry: { license: 'Custom Corp Licence' }, rootLicense: 'MIT' }))), ['missing-package-license']);
  });
});
