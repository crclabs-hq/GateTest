'use strict';
// GT-F.163 Stage 0 regression tests for hostile-audit hardening:
// null-prototype lookup safety, linear-time pnpm regex, real uv.lock multi-line arrays &
// virtual packages, PEP 508 / VCS / garbage requirements.txt, three-state honesty in
// SbomModule & buildCycloneDx, malformed composer.lock / package.json, BOM, yarn integrity,
// size cap, and integrity-strip diff detection.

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
  LOCKFILE_PARSERS,
  MANIFEST_PARSERS,
  MANIFEST_BY_FILE,
} = require('../src/core/supply-chain/tuples');
const { buildCycloneDx } = require('../src/core/sbom-cyclonedx');
const SbomModule = require('../src/modules/sbom');

function makeResult() {
  return { checks: [], addCheck(name, passed, details = {}) { this.checks.push({ name, passed, ...details }); } };
}

describe('[GT-F.163] Finding 1: Null-prototype tables and Map safety', () => {
  it('lookup tables have null prototypes and reject __proto__, constructor, toString cleanly', () => {
    assert.equal(Object.getPrototypeOf(LOCKFILE_PARSERS), null);
    assert.equal(Object.getPrototypeOf(MANIFEST_PARSERS), null);
    assert.equal(Object.getPrototypeOf(MANIFEST_BY_FILE), null);
    for (const key of ['__proto__', 'constructor', 'toString', 'valueOf']) {
      const l = parseLockfileTuples(key, '{}');
      assert.equal(l.ok, false, `lockfile ${key}`);
      assert.deepEqual(l.tuples, []);
      assert.ok(l.notChecked && l.parseErrors.length === 1);

      const m = parseManifestTuples(key, '{}');
      assert.equal(m.ok, false, `manifest ${key}`);
      assert.deepEqual(m.tuples, []);
      assert.ok(m.notChecked && m.parseErrors.length === 1);
    }
  });

  it('SbomModule._parseNpm uses Map for exactVersions and handles prototype property names safely', (t) => {
    const dir = makeTempDir('gt-f163-proto-');
    t.after(() => removeTempDir(dir));
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ dependencies: { toString: '^1.0.0', express: '^4.19.0' } }));
    fs.writeFileSync(path.join(dir, 'package-lock.json'), JSON.stringify({
      lockfileVersion: 3,
      packages: { '': {}, 'node_modules/express': { version: '4.19.2' } },
    }));
    const comps = new SbomModule()._parseNpm(dir, path.join(dir, 'package.json'), path.join(dir, 'package-lock.json'));
    assert.equal(comps.find((c) => c.name === 'toString').version, '1.0.0');
    assert.equal(comps.find((c) => c.name === 'express').version, '4.19.2');
  });
});

describe('[GT-F.163] Finding 2: Linear-time pnpm-lock.yaml importer scanning (anti-ReDoS)', () => {
  it('finishes < 50ms on a 40k-char adversarial non-matching line under root importer', () => {
    const evil = `lockfileVersion: '9.0'\nimporters:\n  .:\n    dependencies:\n      ${'a'.repeat(40000)}!\npackages:\n  express@4.19.2:\n    resolution: {}\n`;
    const start = performance.now();
    const res = parseLockfileTuples('pnpm-lock.yaml', evil);
    const elapsed = performance.now() - start;
    assert.equal(res.ok, true);
    assert.ok(elapsed < 50, `expected linear time (<50ms), took ${elapsed.toFixed(1)}ms`);
  });
});

describe('[GT-F.163] Finding 3: Real-world uv.lock multi-line arrays & virtual/editable workspace blocks', () => {
  it('parses uv.lock with multi-line resolution-markers and versionless virtual/editable blocks', () => {
    const uvLock = [
      'version = 1',
      'revision = 1',
      'requires-python = ">=3.12"',
      'resolution-markers = [',
      '    "python_full_version >= \'3.12\'",',
      '    "sys_platform == \'linux\'",',
      ']',
      '',
      '[[package]]',
      'name = "my-workspace"',
      'source = { virtual = "." }',
      '',
      '[[package]]',
      'name = "my-editable-pkg"',
      'source = { editable = "packages/sub" }',
      '',
      '[[package]]',
      'name = "httpx"',
      'version = "0.27.2"',
      'source = { registry = "https://pypi.org/simple" }',
      '',
    ].join('\n');
    const res = parseLockfileTuples('uv.lock', uvLock);
    assert.equal(res.ok, true, res.notChecked || '');
    assert.deepEqual(res.parseErrors, []);
    assert.deepEqual(res.tuples.map((t) => `${t.name}@${t.version}`), ['httpx@0.27.2']);
  });

  it('still rejects truly truncated non-virtual [[package]] blocks and unterminated arrays', () => {
    assert.equal(parseLockfileTuples('uv.lock', 'version = 1\n[[package]]\nname = "broken"\n').ok, false);
    assert.equal(parseLockfileTuples('uv.lock', 'version = 1\nresolution-markers = [\n  "x"\n').ok, false);
  });
});

describe('[GT-F.163] Finding 4: requirements.txt PEP 508 / VCS / local paths vs corrupt garbage', () => {
  it('parses PEP 508 direct URLs, VCS URLs, local paths, markers, and hashes without bogus versions', () => {
    const req = [
      'requests==2.32.3 \\',
      '  --hash=sha256:abcdef',
      'httpx==0.27.2 --hash=sha256:123456 --hash=sha256:7890ab',
      'urllib3>=2.0.0,<3.0.0',
      'django>=4.2; python_version >= "3.10"',
      'my-direct @ https://example.invalid/my_direct-1.0.0-py3-none-any.whl',
      'git+https://github.com/org/repo.git@v1.0#egg=vcs-pkg',
      'https://example.invalid/bare-1.0.whl',
      '.',
      '.[dev]',
      '..[test]',
      './local-pkg',
      '../shared-pkg',
    ].join('\n');
    const res = parseManifestTuples('requirements.txt', req);
    assert.equal(res.ok, true, res.notChecked || '');
    assert.deepEqual(
      res.tuples.map((t) => [t.name, t.version, t.pinned]),
      [
        ['requests', '2.32.3', true],
        ['httpx', '0.27.2', true],
        ['urllib3', '2.0.0', false],
        ['django', '4.2', false],
        ['my-direct', '', false],
        ['vcs-pkg', '', false],
      ],
    );
  });

  it('finishes < 50ms on a 40k-space adversarial requirements.txt line (anti-ReDoS)', () => {
    const evil = `a${' '.repeat(40000)}!`;
    const start = performance.now();
    const res = parseManifestTuples('requirements.txt', evil);
    const elapsed = performance.now() - start;
    assert.equal(res.ok, false);
    assert.ok(elapsed < 50, `expected linear time (<50ms), took ${elapsed.toFixed(1)}ms`);
  });

  it('rejects corrupt plaintext garbage and incomplete operator lines as notChecked', () => {
    for (const bad of ['corrupt garbage file\n', 'foo bar baz\n', 'requests ==\n', 'flask[async==3.0\n']) {
      const res = parseManifestTuples('requirements.txt', bad);
      assert.equal(res.ok, false, `expected failure for ${JSON.stringify(bad)}`);
      assert.deepEqual(res.tuples, []);
      assert.ok(res.notChecked && res.parseErrors.length >= 1);
    }
  });
});

describe('[GT-F.163] Finding 5: Three-state honesty in SbomModule & buildCycloneDx + bun.lock diagnostic', () => {
  it('preserves bun.lock diagnostic through parseLockfileTuples -> SbomModule._bunLockRead', (t) => {
    const dir = makeTempDir('gt-f163-bundiag-');
    t.after(() => removeTempDir(dir));
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ dependencies: { zod: '^4.0.0' } }));
    fs.writeFileSync(path.join(dir, 'bun.lock'), '{"packages": {');

    const parsed = parseLockfileTuples('bun.lock', '{"packages": {');
    assert.equal(parsed.ok, false);
    assert.ok(parsed.diagnostic, 'expected diagnostic preserved on bun.lock failure');

    const r = makeResult();
    new SbomModule().run(r, { projectRoot: dir, noArtifacts: true });
    const nc = r.checks.find((c) => c.name === 'sbom:not-checked:bun.lock');
    assert.ok(nc && nc.notChecked === true && nc.passed === false);
    assert.ok(!r.checks.some((c) => c.name === 'sbom:npm' && c.passed), 'must not emit green sbom:npm over corrupt bun.lock');
  });

  it('SbomModule emits sbom:not-checked (never green 0 packages) for corrupt Cargo.lock / go.sum / Gemfile.lock / poetry.lock / Pipfile.lock', (t) => {
    const cases = [
      ['Cargo.lock', '[[package]]\nname = "truncated"\n', 'sbom:rust'],
      ['go.sum', '<<<CORRUPT>>>\n', 'sbom:go'],
      ['Gemfile.lock', '<<<CORRUPT>>>\n', 'sbom:ruby'],
      ['poetry.lock', '[[package]]\nname = "truncated"\n', 'sbom:python'],
      ['Pipfile.lock', '{}', 'sbom:python'],
    ];
    for (const [file, body, greenCheck] of cases) {
      const dir = makeTempDir('gt-f163-sbom-nc-');
      t.after(() => removeTempDir(dir));
      fs.writeFileSync(path.join(dir, file), body);
      const r = makeResult();
      new SbomModule().run(r, { projectRoot: dir, noArtifacts: true });
      const nc = r.checks.find((c) => c.name === `sbom:not-checked:${file}`);
      assert.ok(nc && nc.notChecked === true && nc.passed === false, `expected notChecked for ${file}`);
      assert.ok(!r.checks.some((c) => c.name === greenCheck && c.passed), `must not pass ${greenCheck} for corrupt ${file}`);
      assert.ok(!r.checks.some((c) => c.name === 'sbom:generated'), `must not emit sbom:generated for corrupt-only ${file}`);
    }
  });

  it('buildCycloneDx reports corrupt lockfile in notChecked even when another lockfile succeeds in a polyglot repo', (t) => {
    const dir = makeTempDir('gt-f163-poly-');
    t.after(() => removeTempDir(dir));
    fs.writeFileSync(path.join(dir, 'package-lock.json'), JSON.stringify({
      name: 'poly-app', lockfileVersion: 3, packages: { '': {}, 'node_modules/lodash': { version: '4.17.21' } },
    }));
    fs.writeFileSync(path.join(dir, 'Cargo.lock'), '[[package]]\nname = "truncated"\n');
    fs.writeFileSync(path.join(dir, 'go.sum'), 'binary\0corrupt');
    const res = buildCycloneDx(dir);
    assert.equal(res.status, 'generated');
    assert.deepEqual(res.parsed, ['package-lock.json']);
    const cargoNc = res.notChecked.find((n) => n.file === 'Cargo.lock');
    assert.ok(cargoNc && cargoNc.ecosystem === 'cargo' && /truncated/.test(cargoNc.reason));
    const goNc = res.notChecked.find((n) => n.file === 'go.sum');
    assert.ok(goNc && goNc.ecosystem === 'go' && /binary/.test(goNc.reason));
  });
});

describe('[GT-F.163] Finding 6 & Polish: malformed composer/npm blocks, BOM, yarn integrity, size cap, integrity strip', () => {
  it('rejects non-array composer.lock packages-dev and non-object package.json dep blocks without throwing', () => {
    for (const bad of ['{"packages": [], "packages-dev": "oops"}', '{"packages": 123, "packages-dev": []}']) {
      const r = parseLockfileTuples('composer.lock', bad);
      assert.equal(r.ok, false);
      assert.ok(r.notChecked && r.parseErrors.length === 1);
    }
    for (const bad of ['{"dependencies": "invalid"}', '{"dependencies": ["express"]}', '{"devDependencies": 42}']) {
      const r = parseManifestTuples('package.json', bad);
      assert.equal(r.ok, false);
      assert.ok(r.notChecked && r.parseErrors.length === 1);
    }
  });

  it('handles UTF-8 BOM, restricts yarn integrity to 2-space indent, enforces size cap, and flags integrity stripping', (t) => {
    const bomLock = `\uFEFF${JSON.stringify({ lockfileVersion: 3, packages: { '': {}, 'node_modules/a': { version: '1.0.0' } } })}`;
    assert.equal(parseLockfileTuples('package-lock.json', bomLock).tuples.length, 1);

    const yarnNested = [
      'foo@^1.0.0:',
      '  version "1.0.0"',
      '  dependencies:',
      '    integrity "^2.0.0"',
      '  integrity sha512-REALHASH==',
      '',
    ].join('\n');
    const yr = parseLockfileTuples('yarn.lock', yarnNested);
    assert.equal(yr.ok, true);
    assert.equal(yr.tuples[0].integrity, 'sha512-REALHASH==');

    const dir = makeTempDir('gt-f163-cap-');
    t.after(() => removeTempDir(dir));
    fs.writeFileSync(path.join(dir, 'Cargo.lock'), '[[package]]\nname = "serde"\nversion = "1.0.0"\n');
    const capped = parseProjectTuples(dir, { maxBytes: 10 });
    assert.equal(capped.tuples.length, 0);
    assert.equal(capped.notChecked.length, 1);
    assert.match(capped.notChecked[0].reason, /exceeds size cap/);

    const stripped = diffTuples(
      [{ ecosystem: 'npm', name: 'express', version: '4.19.2', integrity: 'sha512-present' }],
      [{ ecosystem: 'npm', name: 'express', version: '4.19.2' }],
    );
    assert.equal(stripped.changed.length, 1);
    assert.equal(stripped.changed[0].after.name, 'express');
  });
});
