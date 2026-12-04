'use strict';

const path = require('path');
const { describe, test, expect } = require('bun:test');
const {
  READ_LOCKFILES,
  UNREAD_LOCKFILES,
  WALK_EXTENSIONS,
  LOCKFILE_MAX_BYTES,
  lockfileEcosystem,
  lockfileCoverage,
  stripXmlComments,
} = require('../src/core/supply-chain/lockfile-coverage');

function makeReader(contentsByRelPath, root) {
  const byAbs = new Map();
  for (const [relPath, text] of Object.entries(contentsByRelPath)) {
    byAbs.set(path.join(root, ...relPath.split('/')), text);
  }
  return (file) => (byAbs.has(file) ? byAbs.get(file) : null);
}

function absFiles(root, relPaths) {
  return relPaths.map((rp) => path.join(root, ...rp.split('/')));
}

describe('lockfile-coverage constants', () => {
  test('READ_LOCKFILES includes Maven, Go, and PyPI manifest lockfiles without overlapping UNREAD_LOCKFILES', () => {
    expect(READ_LOCKFILES).toContain('pom.xml');
    expect(READ_LOCKFILES).toContain('go.mod');
    expect(READ_LOCKFILES).toContain('requirements.txt');
    expect(READ_LOCKFILES).toContain('package-lock.json');
    expect(READ_LOCKFILES).toContain('go.sum');

    const unread = new Set(UNREAD_LOCKFILES);
    for (const name of READ_LOCKFILES) {
      expect(unread.has(name)).toBe(false);
    }
  });

  test('WALK_EXTENSIONS covers manifest and lockfile extensions including extensionless files', () => {
    for (const ext of ['.json', '.lock', '.xml', '.mod', '.txt', '.toml', '.gradle', '.kts', '.sum', '']) {
      expect(WALK_EXTENSIONS).toContain(ext);
    }
  });

  test('LOCKFILE_MAX_BYTES is 32 MiB', () => {
    expect(LOCKFILE_MAX_BYTES).toBe(32 * 1024 * 1024);
  });
});

describe('stripXmlComments', () => {
  test('returns XML unchanged when no comments are present', () => {
    const xml = '<project><dependencies><dependency/></dependencies></project>';
    expect(stripXmlComments(xml)).toBe(xml);
  });

  test('removes single, multiple, and multiline XML comments', () => {
    const xml = [
      '<project>',
      '  <!-- <dependency><artifactId>commented</artifactId></dependency> -->',
      '  <dependencies>',
      '    <!-- multi', 'line comment -->',
      '    <dependency><artifactId>real</artifactId></dependency>',
      '  </dependencies>',
      '</project>',
    ].join('\n');
    const stripped = stripXmlComments(xml);
    expect(stripped).not.toContain('commented');
    expect(stripped).not.toContain('line comment');
    expect(stripped).toContain('<artifactId>real</artifactId>');
  });

  test('drops unterminated XML comments through end of input', () => {
    expect(stripXmlComments('<project><!-- <dependency>unclosed')).toBe('<project>');
  });

  test('handles empty comments cleanly', () => {
    expect(stripXmlComments('a<!---->b')).toBe('ab');
  });
});

describe('lockfileEcosystem', () => {
  test('maps npm lockfiles to npm', () => {
    for (const name of ['package-lock.json', 'yarn.lock', 'pnpm-lock.yaml', 'bun.lock']) {
      expect(lockfileEcosystem(name)).toBe('npm');
    }
  });

  test('maps PyPI lockfiles and requirements*.txt variants to PyPI', () => {
    for (const name of [
      'poetry.lock',
      'uv.lock',
      'requirements.txt',
      'requirements-dev.txt',
      'requirements_prod.txt',
      'REQUIREMENTS.TXT',
    ]) {
      expect(lockfileEcosystem(name)).toBe('PyPI');
    }
  });

  test('maps Go, Maven, Packagist, crates.io, and RubyGems files to OSV ecosystems', () => {
    expect(lockfileEcosystem('go.sum')).toBe('Go');
    expect(lockfileEcosystem('go.mod')).toBe('Go');
    expect(lockfileEcosystem('pom.xml')).toBe('Maven');
    expect(lockfileEcosystem('composer.lock')).toBe('Packagist');
    expect(lockfileEcosystem('Cargo.lock')).toBe('crates.io');
    expect(lockfileEcosystem('Gemfile.lock')).toBe('RubyGems');
  });

  test('returns null for unread lockfiles, plain manifests, and unknown filenames', () => {
    for (const name of ['bun.lockb', 'package.json', 'build.gradle', 'requirements.in', 'README.md', '']) {
      expect(lockfileEcosystem(name)).toBeNull();
    }
  });
});

describe('lockfileCoverage', () => {
  const root = '/workspace/project';

  test('reports empty repository as having neither manifests nor lockfiles', () => {
    const result = lockfileCoverage(root, [], [], () => null);
    expect(result).toEqual({
      unreadFormats: [],
      noLockfile: [],
      hasManifest: false,
      hasLockfile: false,
    });
  });

  describe('Maven pom.xml and Gradle manifests', () => {
    test('reports pom.xml with declared dependency as noLockfile when no Maven deps were extracted', () => {
      const files = absFiles(root, ['pom.xml']);
      const read = makeReader(
        { 'pom.xml': '<project><dependencies><dependency><groupId>org.example</groupId></dependency></dependencies></project>' },
        root
      );
      const result = lockfileCoverage(root, files, [], read);
      expect(result).toEqual({
        unreadFormats: [],
        noLockfile: [{ ecosystem: 'Maven', label: 'Java', manifests: ['pom.xml'] }],
        hasManifest: true,
        hasLockfile: false,
      });
    });

    test('clears Maven from noLockfile when pinned Maven deps were read', () => {
      const files = absFiles(root, ['pom.xml']);
      const read = makeReader(
        { 'pom.xml': '<project><dependencies><dependency><artifactId>guava</artifactId></dependency></dependencies></project>' },
        root
      );
      const result = lockfileCoverage(root, files, [{ ecosystem: 'Maven', name: 'com.google.guava:guava', version: '33.0.0-jre' }], read);
      expect(result).toEqual({
        unreadFormats: [],
        noLockfile: [],
        hasManifest: true,
        hasLockfile: false,
      });
    });

    test('ignores commented-out <dependency> elements in pom.xml', () => {
      const files = absFiles(root, ['pom.xml']);
      const read = makeReader(
        { 'pom.xml': '<project><!-- <dependency><artifactId>unused</artifactId></dependency> --></project>' },
        root
      );
      const result = lockfileCoverage(root, files, [], read);
      expect(result.hasManifest).toBe(false);
      expect(result.noLockfile).toEqual([]);
    });

    test('treats pom.xml with zero dependencies as not declaring dependencies', () => {
      const files = absFiles(root, ['pom.xml']);
      const read = makeReader({ 'pom.xml': '<project><modelVersion>4.0.0</modelVersion></project>' }, root);
      const result = lockfileCoverage(root, files, [], read);
      expect(result.hasManifest).toBe(false);
      expect(result.noLockfile).toEqual([]);
    });

    test('marks build.gradle and build.gradle.kts as NOT CHECKED without reading their contents', () => {
      const files = absFiles(root, ['sub/build.gradle.kts', 'build.gradle']);
      let readCalls = 0;
      const result = lockfileCoverage(root, files, [], () => {
        readCalls += 1;
        return '';
      });
      expect(readCalls).toBe(0);
      expect(result.hasManifest).toBe(true);
      expect(result.noLockfile).toEqual([
        { ecosystem: 'Maven', label: 'Java', manifests: ['build.gradle', 'sub/build.gradle.kts'] },
      ]);
    });
  });

  describe('Go go.mod and go.sum', () => {
    test('reports go.mod with require directive when no Go deps were extracted', () => {
      const files = absFiles(root, ['go.mod']);
      const read = makeReader(
        { 'go.mod': ['module example.com/app', '', 'go 1.22', '', 'require golang.org/x/net v0.24.0'].join('\n') },
        root
      );
      const result = lockfileCoverage(root, files, [], read);
      expect(result).toEqual({
        unreadFormats: [],
        noLockfile: [{ ecosystem: 'Go', label: 'Go', manifests: ['go.mod'] }],
        hasManifest: true,
        hasLockfile: false,
      });
    });

    test('does not flag go.mod when Go deps were extracted and sets hasLockfile when go.sum is present', () => {
      const files = absFiles(root, ['go.mod', 'go.sum']);
      const read = makeReader(
        { 'go.mod': ['module example.com/app', 'require (', '  golang.org/x/net v0.24.0', ')'].join('\n') },
        root
      );
      const result = lockfileCoverage(root, files, [{ ecosystem: 'Go', name: 'golang.org/x/net', version: 'v0.24.0' }], read);
      expect(result).toEqual({
        unreadFormats: [],
        noLockfile: [],
        hasManifest: true,
        hasLockfile: true,
      });
    });

    test('treats go.mod without require directive as having no declared dependencies', () => {
      const files = absFiles(root, ['go.mod']);
      const read = makeReader({ 'go.mod': 'module example.com/stdlib-only\n\ngo 1.22\n' }, root);
      const result = lockfileCoverage(root, files, [], read);
      expect(result.hasManifest).toBe(false);
      expect(result.noLockfile).toEqual([]);
    });
  });

  describe('PyPI requirements*.txt, pyproject.toml, and Pipfile', () => {
    test('detects requirements*.txt and requirements/*.txt variants in sorted order without marking hasLockfile', () => {
      const files = absFiles(root, ['requirements/prod.txt', 'requirements-dev.txt', 'requirements.txt']);
      const read = makeReader(
        {
          'requirements/prod.txt': 'django>=5.0\n',
          'requirements-dev.txt': 'pytest>=8.0\n',
          'requirements.txt': 'requests>=2.31\n',
        },
        root
      );
      const result = lockfileCoverage(root, files, [], read);
      expect(result).toEqual({
        unreadFormats: [],
        noLockfile: [
          {
            ecosystem: 'PyPI',
            label: 'PyPI',
            manifests: ['requirements-dev.txt', 'requirements.txt', 'requirements/prod.txt'],
          },
        ],
        hasManifest: true,
        hasLockfile: false,
      });
    });

    test('ignores comment-only or blank requirements.txt files', () => {
      const files = absFiles(root, ['requirements.txt']);
      const read = makeReader({ 'requirements.txt': '# no dependencies yet\n\n   # another comment\n' }, root);
      const result = lockfileCoverage(root, files, [], read);
      expect(result.hasManifest).toBe(false);
      expect(result.noLockfile).toEqual([]);
    });

    test('detects pyproject.toml and Pipfile only when they declare dependencies', () => {
      const files = absFiles(root, ['pyproject.toml', 'Pipfile']);
      const emptyRead = makeReader(
        {
          'pyproject.toml': '[project]\nname = "demo"\n',
          Pipfile: '[source]\nurl = "https://pypi.org/simple"\n',
        },
        root
      );
      expect(lockfileCoverage(root, files, [], emptyRead).hasManifest).toBe(false);

      const declaredRead = makeReader(
        {
          'pyproject.toml': '[project]\ndependencies = ["httpx>=0.27"]\n',
          Pipfile: '[packages]\nflask = "*"\n',
        },
        root
      );
      const result = lockfileCoverage(root, files, [], declaredRead);
      expect(result.hasManifest).toBe(true);
      expect(result.noLockfile).toEqual([
        { ecosystem: 'PyPI', label: 'PyPI', manifests: ['Pipfile', 'pyproject.toml'] },
      ]);
    });
  });

  describe('other ecosystems, unread lockfiles, and error handling', () => {
    test('handles npm package.json with dependencies, empty objects, and malformed JSON', () => {
      const files = absFiles(root, ['package.json']);

      const emptyPkg = makeReader({ 'package.json': JSON.stringify({ name: 'a', dependencies: {}, devDependencies: {} }) }, root);
      expect(lockfileCoverage(root, files, [], emptyPkg).hasManifest).toBe(false);

      const peerPkg = makeReader({ 'package.json': JSON.stringify({ name: 'a', peerDependencies: { react: '^18.0.0' } }) }, root);
      expect(lockfileCoverage(root, files, [], peerPkg).noLockfile).toEqual([
        { ecosystem: 'npm', label: 'npm', manifests: ['package.json'] },
      ]);

      const brokenPkg = makeReader({ 'package.json': '{not valid json' }, root);
      expect(lockfileCoverage(root, files, [], brokenPkg).noLockfile).toEqual([
        { ecosystem: 'npm', label: 'npm', manifests: ['package.json'] },
      ]);
    });

    test('detects Rust, Ruby, and PHP manifests only when they declare dependencies', () => {
      const files = absFiles(root, ['Cargo.toml', 'Gemfile', 'composer.json']);
      const emptyRead = makeReader(
        {
          'Cargo.toml': '[package]\nname = "demo"\n',
          Gemfile: "source 'https://rubygems.org'\n",
          'composer.json': '{"name": "demo/app", "require": {}}',
        },
        root
      );
      expect(lockfileCoverage(root, files, [], emptyRead).hasManifest).toBe(false);

      const declaredRead = makeReader(
        {
          'Cargo.toml': '[workspace.dependencies]\nserde = "1"\n',
          Gemfile: "  gem 'rails', '~> 7.1'\n",
          'composer.json': '{"require-dev": {"phpunit/phpunit": "^11.0"}}',
        },
        root
      );
      const result = lockfileCoverage(root, files, [], declaredRead);
      expect(result.noLockfile).toEqual([
        { ecosystem: 'crates.io', label: 'Rust', manifests: ['Cargo.toml'] },
        { ecosystem: 'RubyGems', label: 'Ruby', manifests: ['Gemfile'] },
        { ecosystem: 'Packagist', label: 'PHP', manifests: ['composer.json'] },
      ]);
    });

    test('reports unread lockfile formats with relative POSIX paths and sets hasLockfile', () => {
      const files = absFiles(root, ['bun.lockb', 'services/api/Pipfile.lock', 'gradle/gradle.lockfile']);
      const result = lockfileCoverage(root, files, [], () => null);
      expect(result.hasLockfile).toBe(true);
      expect(result.hasManifest).toBe(false);
      expect(result.unreadFormats).toEqual([
        { path: 'bun.lockb', name: 'bun.lockb' },
        { path: 'services/api/Pipfile.lock', name: 'Pipfile.lock' },
        { path: 'gradle/gradle.lockfile', name: 'gradle.lockfile' },
      ]);
    });

    test('skips unreadable manifests when read returns null', () => {
      const files = absFiles(root, ['pom.xml', 'go.mod', 'requirements.txt']);
      const result = lockfileCoverage(root, files, [], () => null);
      expect(result).toEqual({
        unreadFormats: [],
        noLockfile: [],
        hasManifest: false,
        hasLockfile: false,
      });
    });

    test('in a polyglot repository, only reports ecosystems without extracted deps', () => {
      const files = absFiles(root, [
        'package.json',
        'package-lock.json',
        'go.mod',
        'pom.xml',
        'requirements.txt',
      ]);
      const read = makeReader(
        {
          'package.json': JSON.stringify({ dependencies: { lodash: '4.17.21' } }),
          'go.mod': 'module example.com/poly\nrequire golang.org/x/sys v0.20.0\n',
          'pom.xml': '<project><dependencies><dependency><artifactId>junit</artifactId></dependency></dependencies></project>',
          'requirements.txt': 'flask==3.0.0\n',
        },
        root
      );
      const deps = [
        { ecosystem: 'npm', name: 'lodash', version: '4.17.21' },
        { ecosystem: 'PyPI', name: 'flask', version: '3.0.0' },
      ];
      const result = lockfileCoverage(root, files, deps, read);
      expect(result).toEqual({
        unreadFormats: [],
        noLockfile: [
          { ecosystem: 'Go', label: 'Go', manifests: ['go.mod'] },
          { ecosystem: 'Maven', label: 'Java', manifests: ['pom.xml'] },
        ],
        hasManifest: true,
        hasLockfile: true,
      });
    });
  });
});
