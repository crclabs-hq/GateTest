'use strict';

// GT-C.25: gitignore semantics for `**` in `.gatetest.json` `paths` and workspace
// negatives (glob-match.js, the one definition): a whole-segment `**` followed by `/`
// matches zero or more directories; a trailing `/**` names what is inside; `a**/b` is no globstar.

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { readPathFilter, pathInScope, compilePatterns } = require('../src/core/scan-paths');
const { listWorkspacePackages } = require('../src/core/workspaces');
const { matchPath, MAX_PATTERN } = require('../src/core/glob-match');
const { GateTestConfig } = require('../src/core/config');
const { GateTestRunner } = require('../src/core/runner');

const cfg = (paths) => ({ get: (k) => (k === 'paths' ? paths : undefined) });

describe('paths.exclude `**/fixtures/**`: root, one level, deep (firing) and near misses (quiet)', () => {
  const f = readPathFilter(cfg({ exclude: ['**/fixtures/**'] }));
  for (const p of ['fixtures/a.js', 'src/fixtures/a.js', 'a/b/c/fixtures/d/e.js']) {
    it(`fires: ${p} is out of scope`, () => assert.equal(pathInScope(f, p), false));
  }
  for (const p of ['myfixtures/a.js', 'src/fixtures-old/a.js', 'src/a.js', 'fixtures']) {
    it(`quiet: ${p} stays in scope`, () => assert.equal(pathInScope(f, p), true));
  }
});

describe('paths.include `a/**/b/**`: zero, one and many directories', () => {
  const f = readPathFilter(cfg({ include: ['a/**/b/**'] }));
  for (const p of ['a/b/x.js', 'a/q/b/x.js', 'a/q/r/b/x/y.js']) {
    it(`fires: ${p} is in scope`, () => assert.equal(pathInScope(f, p), true));
  }
  for (const p of ['a/mb/x.js', 'x/a/b/x.js', 'b/x.js', 'a/b']) {
    it(`quiet: ${p} is out of scope`, () => assert.equal(pathInScope(f, p), false));
  }
  it('a leading `**/` include reaches the root', () => {
    const g = readPathFilter(cfg({ include: ['**/src/**'] }));
    assert.equal(pathInScope(g, 'src/a.js'), true);
    assert.equal(pathInScope(g, 'pkg/src/a.js'), true);
    assert.equal(pathInScope(g, 'mysrc/a.js'), false);
  });
});

describe('segments, not substrings', () => {
  it('`a**/b` is unchanged (no zero-directory form); a trailing `/**` does not match its own directory', () => {
    assert.equal(matchPath('a**/b', 'a/b'), true, 'a** is the one-segment glob a*');
    assert.equal(matchPath('a**/b', 'a/x/b'), false, 'and has no directory-skipping form');
    assert.equal(matchPath('a**/b', 'a/b/b'), false);
    assert.equal(matchPath('a**/b', 'ax/b'), true);
    assert.equal(matchPath('a/**', 'a'), false);
    assert.equal(matchPath('a/**', 'a/x/y'), true);
    assert.equal(matchPath('**', 'a'), true);
  });
});

describe('the cap and a visible refusal are unchanged', () => {
  it('an over-cap pattern is reported and never matches, with or without `**/`', () => {
    const report = [];
    const re = compilePatterns([`**/${'a'.repeat(MAX_PATTERN)}/**`], report, 'exclude');
    assert.equal(re.every((r) => r.test(`${'a'.repeat(MAX_PATTERN)}/x`) === false), true);
    assert.equal(report.length, 1);
    assert.match(report[0].message, /was not applied/);
  });
  it('a pathological pattern (many `**/` and `*`) finishes quickly against a long path', () => {
    const pat = `${'**/a*a*a*/'.repeat(40)}b`;
    const long = `${'a/'.repeat(300)}c`;
    const t0 = Date.now();
    assert.equal(matchPath(pat, long), false);
    assert.ok(Date.now() - t0 < 5000, `took ${Date.now() - t0} ms`);
  });
});

describe('workspace negatives share the semantics (consumer: listWorkspacePackages)', () => {
  let tmp;
  const write = (rel, c) => { const p = path.join(tmp, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, c); };
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-wsneg-'));
    write('package.json', JSON.stringify({ name: 'root', workspaces: ['apps/*', '!apps/**/legacy'] }));
    write('apps/web/package.json', '{"name":"web"}');
    write('apps/legacy/package.json', '{"name":"old"}');
  });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });
  it('`!apps/**/legacy` drops apps/legacy (zero directories) and keeps apps/web', () => {
    assert.deepEqual(listWorkspacePackages(tmp).map((p) => p.rel), ['apps/web']);
  });
});

describe('end to end through the runner: a root fixtures/ finding goes, a neighbour stays', () => {
  let tmp;
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-paths-e2e-'));
    fs.writeFileSync(path.join(tmp, '.gatetest.json'), JSON.stringify({ paths: { exclude: ['**/fixtures/**'] } }));
  });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });
  it('findings under root fixtures/ are dropped, src/ and myfixtures/ stay', async () => {
    const runner = new GateTestRunner(new GateTestConfig(tmp));
    runner.register('ownWalk', {
      async run(result) {
        for (const file of ['fixtures/a.js', 'src/fixtures/b.js', 'src/c.js', 'myfixtures/d.js']) {
          result.addCheck(`rule:${file}`, false, { severity: 'error', file, line: 1, message: 'x' });
        }
      },
    });
    const summary = await runner.run(['ownWalk']);
    const kept = summary.results[0].checks.filter((c) => !c.passed).map((c) => c.name).sort();
    assert.deepEqual(kept, ['rule:myfixtures/d.js', 'rule:src/c.js']);
    assert.equal(summary.results[0].scopedOut, 2);
  });
});

describe('links.excludePatterns share the semantics (consumer: LinksModule)', () => {
  const LinksModule = require('../src/modules/links');
  const run = async (excludePatterns) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-links-gs-'));
    try {
      fs.mkdirSync(path.join(root, 'docs'), { recursive: true });
      fs.writeFileSync(path.join(root, 'docs/a.md'), '[x](legacy/old.md)\n[y](missing.md)\n');
      const checks = [];
      const result = { checks, addCheck(name, passed, details) { checks.push({ name, passed, ...(details || {}) }); } };
      await new LinksModule().run(result, { projectRoot: root, getModuleConfig: (m) => (m === 'links' ? { excludePatterns } : {}) });
      return (checks.find((c) => c.name === 'links:internal') || { details: [] }).details.map((d) => d.href).sort();
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  };
  it('`**/legacy/**` excludes a root-level legacy/ target; `**/old/**` (near miss) does not', async () => {
    assert.deepEqual(await run(['**/legacy/**']), ['missing.md']);
    assert.deepEqual(await run(['**/lega/**']), ['legacy/old.md', 'missing.md']);
  });
});
