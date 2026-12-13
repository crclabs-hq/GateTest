'use strict';
// GT-F.163 Stage 0: Canonical dependency tuple consolidation (ADR-023 §6, Doctrine 4).
// Control pairs for every supported lockfile & manifest ecosystem, caller equivalence across
// policy / lockfile-drift / sbom / sbom-cyclonedx, and real-repo lockfile verification.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { makeTempDir, removeTempDir } = require('./helpers/tmp-dir');

const {
  parseLockfileTuples,
  parseManifestTuples,
  parseProjectTuples,
  diffTuples,
} = require('../src/core/supply-chain/tuples');
const { lockfilePackages, manifestPackages } = require('../src/core/supply-chain/policy');
const { npmLockDrift, yarnLockDrift, pnpmLockDrift } = require('../src/core/supply-chain/lockfile-drift');
const { buildCycloneDx } = require('../src/core/sbom-cyclonedx');
const SbomModule = require('../src/modules/sbom');

const ROOT = path.resolve(__dirname, '..');
const SHA512 = 'sha512-v2kDEe57lecTulaDIuNTPy3Ry4gLGJ6Z1O3vE1krgXZNrsQ+LFTGHVxVjcXPs17LhbZVGedAJv8XZ1tvj5FvSg==';

const VALID_LOCKFILES = {
  'package-lock.json': {
    eco: 'npm',
    text: JSON.stringify({
      name: 'demo-app',
      lockfileVersion: 3,
      packages: {
        '': { name: 'demo-app', version: '1.0.0', dependencies: { express: '^4.19.0' } },
        'node_modules/express': { version: '4.19.2', integrity: SHA512, license: 'MIT' },
        'node_modules/@scope/util': { version: '2.1.0', dev: true },
      },
    }),
    expected: [['npm', 'express', '4.19.2'], ['npm', '@scope/util', '2.1.0']],
    corrupt: ['{not valid json', '{}', '[]', '{"packages": {}}\0'],
  },
  'yarn.lock': {
    eco: 'npm',
    text: [
      '__metadata:', '  version: 8', '',
      '"lodash@npm:^4.17.21":', '  version: 4.17.21', `  integrity: ${SHA512}`, '',
      '"@scope/pkg@npm:^1.2.0":', '  version: 1.2.3', '',
    ].join('\n'),
    expected: [['npm', 'lodash', '4.17.21'], ['npm', '@scope/pkg', '1.2.3']],
    corrupt: ['lodash@^4.17.21:\n  resolved "https://example.invalid/x.tgz"\n', '<<<CORRUPT>>>\n', '  indented-without-header "1.0.0"\n'],
  },
  'pnpm-lock.yaml': {
    eco: 'npm',
    text: [
      "lockfileVersion: '9.0'", 'importers:', '  .:', '    dependencies:', '      express:', '        specifier: ^4.19.0', '        version: 4.19.2',
      'packages:', "  'express@4.19.2':", `    resolution: {integrity: ${SHA512}}`, "  '@scope/lib@3.0.1':", '    resolution: {}', '',
    ].join('\n'),
    expected: [['npm', 'express', '4.19.2'], ['npm', '@scope/lib', '3.0.1']],
    corrupt: ['not a pnpm lockfile\n', "lockfileVersion: '9.0'\n<<<CORRUPT>>>\n"],
  },
  'bun.lock': {
    eco: 'npm',
    text: '{\n  // comment\n  "lockfileVersion": 1,\n  "packages": {\n    "zod": ["zod@4.3.6", "", {}, "sha512-aaa"],\n    "web/@scope/pkg": ["@scope/pkg@1.2.3", "", {}, "sha512-bbb"],\n  }\n}\n',
    expected: [['npm', 'zod', '4.3.6'], ['npm', '@scope/pkg', '1.2.3']],
    corrupt: ['{"packages": {', '{"lockfileVersion": 1}', 'not json'],
  },
  'poetry.lock': {
    eco: 'pypi',
    text: '[[package]]\nname = "requests"\nversion = "2.32.3"\ncategory = "main"\n\n[[package]]\nname = "pytest"\nversion = "8.3.2"\ncategory = "dev"\n',
    expected: [['pypi', 'requests', '2.32.3'], ['pypi', 'pytest', '8.3.2']],
    corrupt: ['[[package]]\nname = "truncated-only"\n', '<<<CORRUPT>>>\n', '[[package]]\nname = "unterminated\n'],
  },
  'uv.lock': {
    eco: 'pypi',
    text: 'version = 1\n\n[[package]]\nname = "httpx"\nversion = "0.27.2"\n',
    expected: [['pypi', 'httpx', '0.27.2']],
    corrupt: ['[[package]]\nversion = "0.27.2"\n', '[broken-section\n'],
  },
  'Cargo.lock': {
    eco: 'cargo',
    text: 'version = 3\n\n[[package]]\nname = "serde"\nversion = "1.0.204"\n\n[[package]]\nname = "tokio"\nversion = "1.39.2"\n',
    expected: [['cargo', 'serde', '1.0.204'], ['cargo', 'tokio', '1.39.2']],
    corrupt: ['[[package]]\nname = "serde"\n', '{not toml}\n'],
  },
  'go.sum': {
    eco: 'go',
    text: 'golang.org/x/crypto v0.25.0 h1:abc=\ngolang.org/x/crypto v0.25.0/go.mod h1:def=\ngithub.com/gin-gonic/gin v1.10.0 h1:ghi=\n',
    expected: [['go', 'golang.org/x/crypto', 'v0.25.0'], ['go', 'github.com/gin-gonic/gin', 'v1.10.0']],
    corrupt: ['not-a-valid-go-sum-line\n', 'golang.org/x/crypto v0.25.0\n', 'golang.org/x/crypto badver h1:abc=\n'],
  },
  'Gemfile.lock': {
    eco: 'rubygems',
    text: 'GEM\n  remote: https://rubygems.org/\n  specs:\n    rack (3.1.7)\n    rails (7.2.1)\n\nPLATFORMS\n  ruby\n',
    expected: [['rubygems', 'rack', '3.1.7'], ['rubygems', 'rails', '7.2.1']],
    corrupt: ['<<<CORRUPT>>>\n', 'GEM\n  specs:\n    rails (7.2.1\n'],
  },
  'composer.lock': {
    eco: 'packagist',
    text: JSON.stringify({
      packages: [{ name: 'symfony/http-foundation', version: 'v7.1.3' }],
      'packages-dev': [{ name: 'phpunit/phpunit', version: '11.3.1' }],
    }),
    expected: [['packagist', 'symfony/http-foundation', 'v7.1.3'], ['packagist', 'phpunit/phpunit', '11.3.1']],
    corrupt: ['{broken json', '{"_readme": []}', '[]'],
  },
};

const VALID_MANIFESTS = {
  'package.json': {
    kind: 'npm',
    text: JSON.stringify({ dependencies: { express: '^4.19.0' }, devDependencies: { vitest: '^2.0.0' } }),
    expected: [['npm', 'express', '^4.19.0'], ['npm', 'vitest', '^2.0.0']],
    corrupt: ['{not json', '[]'],
  },
  'requirements.txt': {
    kind: 'pip',
    text: '# pinned and ranged\nrequests==2.32.3\nflask[async]==3.0.3\nurllib3>=2.0.0\n',
    expected: [['pypi', 'requests', '2.32.3'], ['pypi', 'flask', '3.0.3'], ['pypi', 'urllib3', '2.0.0']],
    corrupt: ['{"not": "requirements"}', 'flask[async==3.0.3\n'],
  },
  'pyproject.toml': {
    kind: 'pyproject',
    text: '[project]\nname = "demo"\ndependencies = [\n  "fastapi>=0.115.0",\n  "pydantic==2.9.2",\n]\n\n[tool.poetry.dependencies]\npython = "^3.12"\nhttpx = "^0.27.2"\n',
    expected: [['pypi', 'fastapi', '0.115.0'], ['pypi', 'pydantic', '2.9.2'], ['pypi', 'httpx', '^0.27.2']],
    corrupt: ['[project\nname = "broken"\n', '[project]\ndependencies = [\n  "fastapi>=0.115.0"\n'],
  },
  'go.mod': {
    kind: 'go',
    text: 'module example.com/app\n\ngo 1.22\n\nrequire (\n\tgolang.org/x/net v0.27.0\n)\n',
    expected: [['go', 'golang.org/x/net', 'v0.27.0']],
    corrupt: ['<<<CORRUPT>>>\n'],
  },
  'Cargo.toml': {
    kind: 'cargo',
    text: '[package]\nname = "demo"\n\n[dependencies]\nserde = "1.0"\ntokio = { version = "1.39", features = ["full"] }\n',
    expected: [['cargo', 'serde', '1.0'], ['cargo', 'tokio', '1.39']],
    corrupt: ['[dependencies\nserde = "1.0"\n'],
  },
  Gemfile: {
    kind: 'bundler',
    text: "source 'https://rubygems.org'\ngem 'rails', '~> 7.2'\ngem 'puma'\n",
    expected: [['rubygems', 'rails', '~> 7.2'], ['rubygems', 'puma', '']],
    corrupt: ["gem 'unterminated\n"],
  },
  'composer.json': {
    kind: 'composer',
    text: JSON.stringify({ require: { php: '^8.2', 'laravel/framework': '^11.0' }, 'require-dev': { 'phpunit/phpunit': '^11.0' } }),
    expected: [['packagist', 'laravel/framework', '^11.0'], ['packagist', 'phpunit/phpunit', '^11.0']],
    corrupt: ['{broken', '[]'],
  },
};

describe('[GT-F.163] Canonical lockfile tuple control pairs (valid vs corrupt/truncated)', () => {
  for (const [file, spec] of Object.entries(VALID_LOCKFILES)) {
    it(`${file}: extracts exact (ecosystem, name, version, sourceFile) and flags corrupt inputs as notChecked`, () => {
      const ok = parseLockfileTuples(file, spec.text);
      assert.equal(ok.ok, true, `${file} should parse cleanly: ${ok.notChecked}`);
      assert.equal(ok.ecosystem, spec.eco);
      assert.equal(ok.notChecked, null);
      assert.deepEqual(ok.parseErrors, []);
      assert.deepEqual(
        ok.tuples.map((t) => [t.ecosystem, t.name, t.version]),
        spec.expected,
      );
      assert.ok(ok.tuples.every((t) => t.sourceFile === file));

      for (const bad of spec.corrupt) {
        const fail = parseLockfileTuples(file, bad);
        assert.equal(fail.ok, false, `${file} must reject corrupt input: ${JSON.stringify(bad)}`);
        assert.deepEqual(fail.tuples, []);
        assert.ok(fail.notChecked && fail.parseErrors.length >= 1);
      }
    });
  }

  it('package-lock.json v1 nested dependencies and unsupported lockfiles behave honestly', () => {
    const v1 = parseLockfileTuples('package-lock.json', JSON.stringify({
      lockfileVersion: 1,
      dependencies: { a: { version: '1.0.0', dependencies: { b: { version: '2.0.0', integrity: SHA512 } } } },
    }));
    assert.equal(v1.ok, true);
    assert.deepEqual(v1.tuples.map((t) => `${t.name}@${t.version}`), ['a@1.0.0', 'b@2.0.0']);
    assert.equal(v1.tuples[1].integrity, SHA512);

    const unsupported = parseLockfileTuples('Pipfile.lock', '{}');
    assert.equal(unsupported.ok, false);
    assert.ok(unsupported.notChecked.includes('Pipfile.lock'));
    assert.equal(unsupported.parseErrors.length, 1);
  });
});

describe('[GT-F.163] Canonical manifest tuple control pairs & diffTuples', () => {
  for (const [file, spec] of Object.entries(VALID_MANIFESTS)) {
    it(`${file} (${spec.kind}): extracts exact tuples by filename and kind, rejects malformed inputs`, () => {
      const byFile = parseManifestTuples(file, spec.text);
      const byKind = parseManifestTuples(spec.kind, spec.text, file);
      assert.equal(byFile.ok, true, byFile.notChecked || '');
      assert.deepEqual(byFile.tuples, byKind.tuples);
      assert.deepEqual(
        byFile.tuples.map((t) => [t.ecosystem, t.name, t.version]),
        spec.expected,
      );

      for (const bad of spec.corrupt) {
        const fail = parseManifestTuples(file, bad);
        assert.equal(fail.ok, false, `${file} must reject corrupt input: ${JSON.stringify(bad)}`);
        assert.deepEqual(fail.tuples, []);
        assert.ok(fail.notChecked && fail.parseErrors.length >= 1);
      }
    });
  }

  it('diffTuples detects added, version-changed, integrity-changed, and removed tuples', () => {
    const base = [
      { ecosystem: 'npm', name: 'lodash', version: '4.17.20', integrity: 'sha512-old' },
      { ecosystem: 'npm', name: 'express', version: '4.19.2', integrity: 'sha512-a' },
      { ecosystem: 'npm', name: 'old-pkg', version: '1.0.0' },
    ];
    const head = [
      { ecosystem: 'npm', name: 'lodash', version: '4.17.21', integrity: 'sha512-new' },
      { ecosystem: 'npm', name: 'express', version: '4.19.2', integrity: 'sha512-tampered' },
      { ecosystem: 'npm', name: 'fresh-pkg', version: '0.1.0' },
    ];
    const diff = diffTuples(base, head);
    assert.deepEqual(diff.added.map((t) => t.name), ['fresh-pkg']);
    assert.deepEqual(diff.changed.map((c) => c.after.name).sort(), ['express', 'lodash']);
    assert.deepEqual(diff.removed.map((t) => t.name), ['old-pkg']);
  });
});

describe('[GT-F.163] Caller equivalence across tuples.js, policy, lockfile-drift, sbom, and sbom-cyclonedx', () => {
  it('policy, sbom-cyclonedx, and SbomModule agree on identical normalized tuples across ecosystems', (t) => {
    const dir = makeTempDir('gt-f163-equiv-');
    t.after(() => removeTempDir(dir));

    for (const file of ['package-lock.json', 'poetry.lock', 'Cargo.lock', 'go.sum', 'Gemfile.lock', 'composer.lock']) {
      fs.writeFileSync(path.join(dir, file), VALID_LOCKFILES[file].text);
    }
    fs.writeFileSync(path.join(dir, 'package.json'), VALID_MANIFESTS['package.json'].text);
    fs.writeFileSync(path.join(dir, 'requirements.txt'), VALID_MANIFESTS['requirements.txt'].text);

    // 1. Canonical tuples via parseProjectTuples + policy.lockfilePackages
    const project = parseProjectTuples(dir);
    assert.deepEqual(project.parseErrors, []);
    assert.deepEqual(project.notChecked, []);
    for (const file of project.parsedFiles) {
      const fromPolicy = lockfilePackages(file, fs.readFileSync(path.join(dir, file), 'utf8'));
      const fromCanon = parseLockfileTuples(file, fs.readFileSync(path.join(dir, file), 'utf8')).tuples;
      assert.deepEqual(fromPolicy, fromCanon, `policy must match tuples.js for ${file}`);
    }
    assert.deepEqual(
      manifestPackages('npm', VALID_MANIFESTS['package.json'].text, 'package.json'),
      parseManifestTuples('package.json', VALID_MANIFESTS['package.json'].text).tuples,
    );

    // 2. CycloneDX SBOM components match canonical tuples
    const cdx = buildCycloneDx(dir);
    assert.equal(cdx.status, 'generated');
    const cdxKeys = new Set(cdx.bom.components.map((c) => `${c.name}@${c.version}`));
    for (const tup of project.tuples) {
      assert.ok(cdxKeys.has(`${tup.name}@${tup.version}`), `CycloneDX missing ${tup.name}@${tup.version}`);
    }
    assert.ok(cdxKeys.has('requests@2.32.3') && cdxKeys.has('flask@3.0.3'));
    assert.ok(!cdxKeys.has('urllib3@2.0.0'), 'unpinned requirements.txt entry stays excluded from CycloneDX');

    // 3. SbomModule extractors agree with tuples.js
    const sbom = new SbomModule();
    assert.deepEqual(
      sbom._parseGoSum(path.join(dir, 'go.sum')).map((c) => `${c.name}@${c.version}`),
      parseLockfileTuples('go.sum', VALID_LOCKFILES['go.sum'].text).tuples.map((x) => `${x.name}@${x.version}`),
    );
    assert.deepEqual(
      sbom._parseCargoLock(path.join(dir, 'Cargo.lock')).map((c) => `${c.name}@${c.version}`),
      parseLockfileTuples('Cargo.lock', VALID_LOCKFILES['Cargo.lock'].text).tuples.map((x) => `${x.name}@${x.version}`),
    );
    assert.deepEqual(
      sbom._parseGemfileLock(path.join(dir, 'Gemfile.lock')).map((c) => `${c.name}@${c.version}`),
      parseLockfileTuples('Gemfile.lock', VALID_LOCKFILES['Gemfile.lock'].text).tuples.map((x) => `${x.name}@${x.version}`),
    );
    assert.deepEqual(
      sbom._parsePython(path.join(dir, 'poetry.lock')).map((c) => `${c.name}@${c.version}`),
      parseLockfileTuples('poetry.lock', VALID_LOCKFILES['poetry.lock'].text).tuples.map((x) => `${x.name}@${x.version}`),
    );
  });

  it('lockfile-drift delegates parsing to tuples.js and stays quiet on synced locks, flags drift and corrupt locks', () => {
    const pkg = { dependencies: { express: '^4.19.0' } };
    assert.deepEqual(npmLockDrift(pkg, VALID_LOCKFILES['package-lock.json'].text).filter((f) => f.kind !== 'orphan'), []);
    assert.ok(npmLockDrift(pkg, '{not json').notChecked);
    assert.deepEqual(pnpmLockDrift(pkg, VALID_LOCKFILES['pnpm-lock.yaml'].text), []);
    assert.ok(pnpmLockDrift(pkg, '<<<CORRUPT>>>').notChecked);
    assert.deepEqual(yarnLockDrift({ dependencies: { lodash: '^4.17.21' } }, VALID_LOCKFILES['yarn.lock'].text), []);
    assert.ok(yarnLockDrift({ dependencies: { lodash: '^4.17.21' } }, '<<<CORRUPT>>>').notChecked);
  });
});

describe('[GT-F.163] Real repository lockfiles (root + website package-lock.json)', () => {
  it('parses root package-lock.json and website/package-lock.json with 0 parse errors and CycloneDX component equivalence', () => {
    for (const [label, dir] of [['root', ROOT], ['website', path.join(ROOT, 'website')]]) {
      const lockPath = path.join(dir, 'package-lock.json');
      const raw = fs.readFileSync(lockPath, 'utf8');
      const res = parseLockfileTuples('package-lock.json', raw);
      assert.equal(res.ok, true, `${label} package-lock.json must parse cleanly`);
      assert.equal(res.notChecked, null);
      assert.deepEqual(res.parseErrors, []);
      assert.ok(res.tuples.length >= 100, `${label} expected >=100 tuples, got ${res.tuples.length}`);

      const cdx = buildCycloneDx(dir);
      assert.equal(cdx.status, 'generated');
      const expectedUnique = new Set(res.tuples.filter((t) => !t.link && !t.isLocal && t.version).map((t) => `${t.name}@${t.version}`));
      assert.equal(cdx.bom.components.length, expectedUnique.size, `${label} CycloneDX count must match unique canonical tuples`);
      assert.deepEqual(lockfilePackages('package-lock.json', raw), res.tuples);
    }
  });
});
