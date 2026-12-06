'use strict';

/**
 * Root-licence compatibility table: one test per row, plus the nearest pair
 * the row must NOT absorb. A pair absent from ROOT_COMPAT keeps firing.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { makeTempDir } = require('./helpers/tmp-dir');
const { classifySpdxLicense, analyzeLicenseGraph } = require('../src/core/license-graph');
const { ROOT_COMPAT, isCompatibleWithRoot, normalizeLooseLicense } = require('../src/core/license-spdx');
const { createOfflineLicenseResolver } = require('../src/core/license-offline-resolve');

const ok = (dep, root) => isCompatibleWithRoot(classifySpdxLicense(dep), classifySpdxLicense(normalizeLooseLicense(root)));

/** Dependency licences each root must refuse (the nearest real incompatibility). */
const REFUSED = {
  'GPL-2.0-only': ['GPL-3.0-only', 'GPL-3.0-or-later', 'LGPL-3.0-only', 'AGPL-3.0-only', 'EPL-2.0'],
  'GPL-2.0-or-later': ['AGPL-3.0-only', 'EPL-1.0', 'CDDL-1.0'],
  'GPL-3.0-only': ['GPL-2.0-only', 'AGPL-3.0-only', 'EPL-2.0'],
  'GPL-3.0-or-later': ['GPL-2.0-only', 'AGPL-3.0-or-later', 'CDDL-1.1'],
  'AGPL-3.0-only': ['GPL-2.0-only', 'EPL-1.0', 'SSPL-1.0'],
  'AGPL-3.0-or-later': ['GPL-2.0-only', 'EPL-2.0', 'SSPL-1.0'],
  'CECILL-2.1': ['AGPL-3.0-only', 'EPL-2.0', 'SSPL-1.0'],
};

describe('ROOT_COMPAT table', () => {
  for (const [root, allowed] of Object.entries(ROOT_COMPAT)) {
    it(`${root} root absorbs exactly its row`, () => {
      for (const dep of allowed) assert.equal(ok(dep, root), true, `${dep} in ${root}`);
      assert.ok(REFUSED[root], `row ${root} has a refused control`);
      for (const dep of REFUSED[root]) assert.equal(ok(dep, root), false, `${dep} must still fire in ${root}`);
    });
  }

  it('non-GPL roots absorb nothing', () => {
    for (const root of ['MIT', 'Apache-2.0', 'UNLICENSED', 'LGPL-3.0-only', 'MPL-2.0', 'BSD-3-Clause']) {
      assert.equal(ok('GPL-2.0-or-later', root), false, root);
      assert.equal(ok('LGPL-2.1-only', root), false, root);
    }
    assert.equal(isCompatibleWithRoot(classifySpdxLicense('GPL-2.0-only'), null), false);
  });

  it('spellings a plugin uses for its own licence normalise onto a row', () => {
    for (const s of ['GPLv2 or later', 'GPL-2.0+', 'GNU General Public License v2.0 or later', 'GPL v2 or later']) assert.equal(ok('GPL-2.0-or-later', s), true, s);
    assert.equal(ok('GPL-3.0-only', 'GPLv2'), false, 'GPLv2-only root refuses GPL-3.0');
  });

  it('compound dependencies: AND needs every copyleft part covered; OR needs one', () => {
    assert.equal(ok('GPL-2.0-or-later AND AGPL-3.0-only', 'GPL-2.0-or-later'), false);
    assert.equal(ok('GPL-3.0-only OR AGPL-3.0-only', 'GPL-3.0-only'), true);
    assert.equal(ok('GPL-2.0-only WITH Classpath-exception-2.0', 'GPL-2.0-or-later'), true);
  });
});

describe('Go and Composer offline resolution', () => {
  const MIT = 'Permission is hereby granted, free of charge, to any person obtaining a copy of this software. The above copyright notice and this permission notice shall be included in all copies.';
  function put(root, rel, content) {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }

  it('Go: vendor/<mod>/LICENSE resolves; no vendor directory is NOT CHECKED', () => {
    const withVendor = makeTempDir('gt-go-v-');
    put(withVendor, 'go.mod', 'module example.com/app\n\nrequire github.com/go-chi/chi/v5 v5.0.0\n');
    put(withVendor, 'vendor/github.com/go-chi/chi/v5/LICENSE', MIT);
    const g = analyzeLicenseGraph(withVendor);
    assert.equal(g.packages.find((p) => p.name === 'github.com/go-chi/chi/v5').license.normalized, 'MIT');
    assert.equal(g.reportable.length, 0);
    const bare = makeTempDir('gt-go-b-');
    put(bare, 'go.mod', 'module example.com/app\n\nrequire github.com/go-chi/chi/v5 v5.0.0\n');
    const b = analyzeLicenseGraph(bare, { resolveLicense: createOfflineLicenseResolver(bare) });
    assert.equal(b.reportable.length, 0);
    assert.equal(b.summary.notCheckedPackages, 1);
  });

  it('Go: an on-disk module cache is read only through GOMODCACHE, with upper-case escaping', () => {
    const cache = makeTempDir('gt-gomod-');
    put(cache, 'github.com/!burnt!sushi/toml@v1.0.0/LICENSE', MIT);
    const proj = makeTempDir('gt-go-c-');
    put(proj, 'go.mod', 'module example.com/app\n\nrequire github.com/BurntSushi/toml v1.0.0\n');
    const prev = process.env.GOMODCACHE;
    process.env.GOMODCACHE = cache;
    try {
      const g = analyzeLicenseGraph(proj);
      assert.equal(g.packages[0].license.normalized, 'MIT');
      assert.match(g.packages[0].licenseSource, /^GOMODCACHE\//);
    } finally { if (prev === undefined) delete process.env.GOMODCACHE; else process.env.GOMODCACHE = prev; }
  });

  it('Composer: vendor/<pkg>/composer.json resolves a lock entry without a licence', () => {
    const dir = makeTempDir('gt-comp-');
    put(dir, 'composer.lock', JSON.stringify({ packages: [{ name: 'vendor/pkg', version: '1.0.0' }], 'packages-dev': [] }));
    put(dir, 'vendor/vendor/pkg/composer.json', JSON.stringify({ name: 'vendor/pkg', license: ['MIT'] }));
    assert.equal(analyzeLicenseGraph(dir).packages[0].license.normalized, 'MIT');
    const bare = makeTempDir('gt-comp2-');
    put(bare, 'composer.lock', JSON.stringify({ packages: [{ name: 'vendor/pkg', version: '1.0.0' }], 'packages-dev': [] }));
    assert.equal(analyzeLicenseGraph(bare).summary.notCheckedPackages, 1);
  });
});
