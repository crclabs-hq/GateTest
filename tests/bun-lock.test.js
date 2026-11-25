'use strict';

// bun.lock (text, Bun >= 1.2) is a lockfile. Found by the Tallrig benchmark 2026-11-21:
// `dependencies:no-lockfile` and `sbom:npm-lockfile` said "no lockfile" for a repo with one.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { makeTempDir } = require('./helpers/tmp-dir');
const { parseBunLock } = require('../src/core/lockfiles/bun-lock');
const DependenciesModule = require('../src/modules/dependencies');
const SbomModule = require('../src/modules/sbom');
const { lockfilePackages } = require('../src/core/supply-chain/policy');

const BUN_LOCK = `{
  // a comment Bun does not write today but JSONC allows
  "lockfileVersion": 1,
  "workspaces": {
    "": { "name": "root", "dependencies": { "zod": "^4.3.6", }, },
    "web": { "name": "@acme/web", },
  },
  "packages": {
    "zod": ["zod@4.3.6", "", {}, "sha512-aaa"],
    "@acme/web": ["@acme/web@workspace:web"],
    "web/@scope/pkg": ["@scope/pkg@1.2.3", "", { "dependencies": { "zod": "*" } }, "sha512-bbb"],
  }
}
`;

function makeResult() {
  return { checks: [], addCheck(name, passed, d = {}) { this.checks.push({ name, passed, ...d }); } };
}
function repo(files) {
  const dir = makeTempDir('gt-bun-');
  for (const [n, body] of Object.entries(files)) fs.writeFileSync(path.join(dir, n), body);
  return dir;
}
const PKG = JSON.stringify({ name: 'x', version: '1.0.0', dependencies: { zod: '^4.3.6' } });
async function runDeps(dir) {
  const r = makeResult();
  await new DependenciesModule().run(r, { projectRoot: dir });
  return r;
}
async function runSbom(dir) {
  const r = makeResult();
  await new SbomModule().run(r, { projectRoot: dir, noArtifacts: true });
  return r;
}
const noLock = (r) => r.checks.filter((c) => c.name.startsWith('dependencies:no-lockfile:'));

describe('bun.lock reader', () => {
  it('parses a real-shaped lockfile: trailing commas, comment, workspace, scoped package', () => {
    const lock = parseBunLock(BUN_LOCK);
    assert.equal(lock.ok, true);
    const ids = lock.packages.map((p) => `${p.name}@${p.version}`);
    assert.deepEqual(ids, ['zod@4.3.6', '@acme/web@workspace:web', '@scope/pkg@1.2.3']);
    assert.equal(lock.packages[2].path, 'web/@scope/pkg');
    assert.deepEqual(lock.workspaces, [{ path: '', name: 'root' }, { path: 'web', name: '@acme/web' }]);
  });
  it('control: commas and slashes inside strings survive', () => {
    const lock = parseBunLock('{"packages": {"a": ["a@1.0.0-x,]//y", "", {},],},}');
    assert.equal(lock.ok, true);
    assert.equal(lock.packages[0].version, '1.0.0-x,]//y');
  });
  it('malformed text is { ok: false }, never an empty list', () => {
    for (const bad of ['{"packages": {', 'not json', '[]', '{"lockfileVersion": 1}', '{"a": "unterminated}']) {
      const r = parseBunLock(bad);
      assert.equal(r.ok, false, bad);
      assert.ok(r.reason);
    }
  });
  it('policy.js reads bun.lock through the same reader; malformed is notChecked', () => {
    const ok = lockfilePackages('bun.lock', BUN_LOCK);
    assert.ok(ok.some((p) => p.name === 'zod' && p.version === '4.3.6'));
    assert.ok(lockfilePackages('bun.lock', '{"packages": {').notChecked);
  });
});

describe('bun.lock is a lockfile for package.json', () => {
  it('dependencies: package.json + bun.lock gives no "no lockfile" finding', async () => {
    assert.equal(noLock(await runDeps(repo({ 'package.json': PKG, 'bun.lock': BUN_LOCK }))).length, 0);
  });
  it('control: package.json alone still fires', async () => {
    assert.equal(noLock(await runDeps(repo({ 'package.json': PKG }))).length, 1);
  });
  it('control: package.json + bun.lockb stays quiet', async () => {
    assert.equal(noLock(await runDeps(repo({ 'package.json': PKG, 'bun.lockb': 'binary' }))).length, 0);
  });
  it('dependencies: a malformed bun.lock is not checked, never "no lockfile"', async () => {
    const r = await runDeps(repo({ 'package.json': PKG, 'bun.lock': '{"packages": {' }));
    assert.equal(noLock(r).length, 0);
    const nc = r.checks.find((c) => c.name === 'dependencies:lockfile:not-checked:bun.lock');
    assert.ok(nc && nc.notChecked === true && nc.passed === false);
  });
  it('sbom: package.json + bun.lock gives no missing-lockfile warning and inventories exact versions', async () => {
    const r = await runSbom(repo({ 'package.json': PKG, 'bun.lock': BUN_LOCK }));
    assert.equal(r.checks.filter((c) => c.name === 'sbom:npm-lockfile').length, 0);
    assert.ok(r.checks.find((c) => c.name === 'sbom:npm' && c.passed));
  });
  it('sbom: bun.lock packages become components with name and version', () => {
    const dir = repo({ 'package.json': JSON.stringify({ dependencies: { zod: '^4.3.6' } }), 'bun.lock': BUN_LOCK });
    const comps = new SbomModule()._parseNpm(dir, path.join(dir, 'package.json'), path.join(dir, 'bun.lock'));
    assert.deepEqual(comps.filter((c) => c.name === 'zod').map((c) => c.version), ['4.3.6']);
    const all = new SbomModule()._parseBunLockComponents(path.join(dir, 'bun.lock'));
    assert.ok(all.find((c) => c.name === '@scope/pkg' && c.version === '1.2.3'));
    assert.ok(!all.some((c) => c.version.startsWith('workspace:')), 'workspace links are not components');
  });
  it('control: sbom with package.json alone still warns', async () => {
    const r = await runSbom(repo({ 'package.json': PKG }));
    assert.equal(r.checks.filter((c) => c.name === 'sbom:npm-lockfile').length, 1);
  });
  it('sbom: a malformed bun.lock is not checked, never "no lockfile"', async () => {
    const r = await runSbom(repo({ 'package.json': PKG, 'bun.lock': '{"packages": {' }));
    assert.equal(r.checks.filter((c) => c.name === 'sbom:npm-lockfile').length, 0);
    assert.ok(r.checks.find((c) => c.name === 'sbom:not-checked:bun.lock' && c.notChecked === true));
  });
});
