/**
 * Advisory companion floors (GHSA-2464-fhr4-w9xw): next patched, sharp still < 0.35.5.
 * Each FIRES case has a QUIET twin; offline (no network).
 */
'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { makeTempDir } = require('./helpers/tmp-dir');
const { checkAdvisoryFloors, ADVISORIES } = require('../src/core/supply-chain/advisory-floors');
const CveFeedModule = require('../src/modules/cve-feed.js');

function repo(packages, { pkgJson = { dependencies: { next: '*' } }, raw } = {}) {
  const dir = makeTempDir('advisory-floors-');
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify(pkgJson));
  const body = {};
  for (const [k, v] of Object.entries(packages)) body[k] = { version: v };
  fs.writeFileSync(path.join(dir, 'package-lock.json'), raw !== undefined ? raw : JSON.stringify({ lockfileVersion: 3, packages: { '': {}, ...body } }));
  return dir;
}
const walk = (dir) => new CveFeedModule()._collectFiles(dir, ['.json']);
const check = (dir) => checkAdvisoryFloors(dir, walk(dir));
const bad = (r) => r.findings.map((f) => `${f.kind}:${f.pkg}:${f.path}`);

describe('advisory companion floors', () => {
  it('table: first entry is GHSA-2464-fhr4-w9xw with sharp 0.35.5', () => {
    assert.equal(ADVISORIES[0].id, 'GHSA-2464-fhr4-w9xw');
    assert.deepEqual(ADVISORIES[0].companions, [{ package: 'sharp', min: '0.35.5' }]);
  });
  it('FIRES: next 15.5.28 with sharp 0.34.5', () => {
    const r = check(repo({ 'node_modules/next': '15.5.28', 'node_modules/sharp': '0.34.5' }));
    assert.deepEqual(bad(r), ['companion:sharp:node_modules/sharp']);
  });
  it('QUIET: next 15.5.28 with sharp 0.35.5', () => {
    assert.deepEqual(check(repo({ 'node_modules/next': '15.5.28', 'node_modules/sharp': '0.35.5' })).findings, []);
  });
  it('FIRES: nested sharp 0.34.5 under another package, with the path named', () => {
    const r = check(repo({ 'node_modules/next': '16.4.1', 'node_modules/sharp': '0.35.5', 'node_modules/foo/node_modules/sharp': '0.34.5' }));
    assert.deepEqual(bad(r), ['companion:sharp:node_modules/foo/node_modules/sharp']);
  });
  it('QUIET: nested sharp at the floor', () => {
    assert.deepEqual(check(repo({ 'node_modules/next': '16.4.1', 'node_modules/foo/node_modules/sharp': '0.36.0' })).findings, []);
  });
  it('FIRES: next still affected (15.5.27 and 16.4.0)', () => {
    for (const v of ['15.5.27', '16.4.0', '14.2.3']) {
      assert.deepEqual(bad(check(repo({ 'node_modules/next': v, 'node_modules/sharp': '0.35.5' }))), ['affected:next:node_modules/next'], v);
    }
  });
  it('QUIET: next outside the affected range (9.5.5 and 16.4.1)', () => {
    for (const v of ['9.5.5', '16.4.1']) {
      assert.deepEqual(check(repo({ 'node_modules/next': v, 'node_modules/sharp': '0.35.5' })).findings, [], v);
    }
  });
  it('QUIET: no next, old sharp alone is not this advisory', () => {
    assert.deepEqual(check(repo({ 'node_modules/sharp': '0.34.5' }, { pkgJson: { dependencies: { sharp: '*' } } })).findings, []);
  });
  it('QUIET: an override that the lockfile honours (resolved sharp 0.35.5 under overrides)', () => {
    const dir = repo({ 'node_modules/next': '15.5.28', 'node_modules/sharp': '0.35.5' }, { pkgJson: { dependencies: { next: '15.5.28' }, overrides: { sharp: '^0.35.5' } } });
    assert.deepEqual(check(dir).findings, []);
  });
  it('FIRES: an override declared but the lockfile still resolves sharp 0.34.5', () => {
    const dir = repo({ 'node_modules/next': '15.5.28', 'node_modules/sharp': '0.34.5' }, { pkgJson: { dependencies: { next: '15.5.28' }, overrides: { sharp: '^0.35.5' } } });
    assert.equal(check(dir).findings.length, 1);
  });
  it('NOT CHECKED: no lockfile, unparseable lockfile, v1 lockfile (when next is declared)', () => {
    const none = makeTempDir('advisory-floors-');
    fs.writeFileSync(path.join(none, 'package.json'), JSON.stringify({ dependencies: { next: '*' } }));
    assert.deepEqual(check(none).notChecked.map((n) => n.path), ['package.json']);
    assert.deepEqual(check(repo({}, { raw: '{nope' })).notChecked.map((n) => n.path), ['package-lock.json']);
    assert.deepEqual(check(repo({}, { raw: JSON.stringify({ lockfileVersion: 1, dependencies: {} }) })).notChecked.map((n) => n.path), ['package-lock.json']);
  });
  it('silent when there is no lockfile and no tracked package', () => {
    const dir = makeTempDir('advisory-floors-');
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ dependencies: { lodash: '*' } }));
    const r = check(dir);
    assert.deepEqual([r.findings, r.notChecked], [[], []]);
  });
  it('entries with no resolved version are listed as unparsed, not skipped', () => {
    const dir = makeTempDir('advisory-floors-');
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ dependencies: { next: '*' } }));
    fs.writeFileSync(path.join(dir, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages: {
      '': {}, 'node_modules/next': { version: '15.5.28' }, 'node_modules/sharp': {}, 'node_modules/foo/node_modules/next': { link: true, resolved: 'x' } } }));
    const r = check(dir);
    assert.equal(r.unparsed.length, 2);
    assert.match(r.unparsed.join('|'), /sharp \(no resolved version\) at node_modules\/sharp/);
  });
});

/** A subproject: <dir>/<sub>/package.json + package-lock.json (v3). */
function sub(dir, name, { manifest = { dependencies: { next: '15.5.28' } }, packages, lock = true }) {
  const d = path.join(dir, name);
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, 'package.json'), JSON.stringify(manifest));
  if (lock) {
    const body = {};
    for (const [k, v] of Object.entries(packages || {})) body[k] = { version: v };
    fs.writeFileSync(path.join(d, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages: { '': {}, ...body } }));
  }
}
const monorepo = () => {
  const dir = makeTempDir('advisory-floors-');
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'root' }));
  return dir;
};

describe('advisory floors: lockfiles below the repo root', () => {
  it('FIRES: only website/package-lock.json, root has no next, sharp 0.34.3', () => {
    const dir = monorepo();
    sub(dir, 'website', { packages: { 'node_modules/next': '15.5.28', 'node_modules/sharp': '0.34.3' } });
    const r = check(dir);
    assert.deepEqual(bad(r), ['companion:sharp:website/node_modules/sharp']);
    assert.deepEqual(r.notChecked, []);
  });
  it('QUIET: same fixture with sharp 0.35.5', () => {
    const dir = monorepo();
    sub(dir, 'website', { packages: { 'node_modules/next': '15.5.28', 'node_modules/sharp': '0.35.5' } });
    const r = check(dir);
    assert.deepEqual([r.findings, r.notChecked], [[], []]);
  });
  it('NOT CHECKED: a manifest naming next with no lockfile anywhere, with its path', () => {
    const dir = monorepo();
    sub(dir, 'website', { lock: false });
    assert.deepEqual(check(dir).notChecked.map((n) => n.path), ['website/package.json']);
  });
  it('a workspace member is covered by an ancestor lockfile (not reported NOT CHECKED)', () => {
    const dir = monorepo();
    fs.writeFileSync(path.join(dir, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages: { '': {}, 'node_modules/next': { version: '16.4.1' }, 'node_modules/sharp': { version: '0.35.5' } } }));
    sub(dir, 'apps/web', { lock: false });
    const r = check(dir);
    assert.deepEqual([r.findings, r.notChecked], [[], []]);
  });
  it('two independent subprojects, one vulnerable and one clean: one finding, right path', () => {
    const dir = monorepo();
    sub(dir, 'a', { packages: { 'node_modules/next': '16.4.1', 'node_modules/sharp': '0.34.5' } });
    sub(dir, 'b', { packages: { 'node_modules/next': '16.4.1', 'node_modules/sharp': '0.35.5' } });
    assert.deepEqual(bad(check(dir)), ['companion:sharp:a/node_modules/sharp']);
  });
  it('node_modules manifests are not walked', () => {
    const dir = monorepo();
    sub(dir, 'node_modules/dep', { lock: false });
    assert.deepEqual(check(dir).notChecked, []);
  });
  it('module wiring: the nested-only fixture yields an error check naming the nested path, and no false no-lockfile claim', async () => {
    const dir = monorepo();
    sub(dir, 'website', { packages: { 'node_modules/next': '15.5.28', 'node_modules/sharp': '0.34.3' } });
    const m = new CveFeedModule();
    assert.equal(m._collectPinnedDeps(dir).some((d) => d.name === 'sharp' && d.version === '0.34.3'), true);
    const checks = [];
    m._reportAdvisoryFloors({ addCheck: (n, p, o) => checks.push({ name: n, passed: p, ...o }) }, dir, new Set());
    assert.equal(checks.length, 1);
    assert.match(checks[0].message, /website\/node_modules\/sharp/);
  });
});
describe('real data', () => {
  it('GateTest website lockfile is QUIET; a sharp 0.34.5 copy FIRES', () => {
    const real = path.join(__dirname, '..', 'website');
    assert.deepEqual(checkAdvisoryFloors(real, [path.join(real, 'package.json'), path.join(real, 'package-lock.json')]).findings, []);
    const lock = JSON.parse(fs.readFileSync(path.join(real, 'package-lock.json'), 'utf-8'));
    assert.equal(lock.packages['node_modules/sharp'].version, '0.35.5');
    lock.packages['node_modules/sharp'].version = '0.34.5';
    const dir = makeTempDir('advisory-floors-');
    fs.copyFileSync(path.join(real, 'package.json'), path.join(dir, 'package.json'));
    fs.writeFileSync(path.join(dir, 'package-lock.json'), JSON.stringify(lock));
    assert.deepEqual(bad(check(dir)), ['companion:sharp:node_modules/sharp']);
  });
});

describe('cveFeed module wiring (offline lockfile-only run)', () => {
  const run = async (dir) => {
    const checks = [];
    await new CveFeedModule()._reportAdvisoryFloors({ addCheck: (n, p, o) => checks.push({ name: n, passed: p, ...o }) }, dir, new Set());
    return checks;
  };
  it('error check names the path; clean repo adds nothing; OSV-reported affected is not duplicated', async () => {
    const c = await run(repo({ 'node_modules/next': '15.5.28', 'node_modules/sharp': '0.34.5' }));
    assert.equal(c[0].severity, 'error');
    assert.equal(c[0].passed, false);
    assert.match(c[0].message, /node_modules\/sharp/);
    assert.deepEqual(await run(repo({ 'node_modules/next': '16.4.1', 'node_modules/sharp': '0.35.5' })), []);
    const checks = [];
    new CveFeedModule()._reportAdvisoryFloors({ addCheck: (...a) => checks.push(a) }, repo({ 'node_modules/next': '15.5.1' }), new Set(['GHSA-2464-fhr4-w9xw']));
    assert.equal(checks.length, 0);
  });
  it('prints the NOT checked line', async () => {
    const c = await run(repo({}, { raw: '{nope' }));
    assert.match(c[0].message, /NOT checked/);
  });
});

describe('advisory companion floors: finding text names both packages', () => {
  it('the companion finding says which next is patched, never "undefined"', () => {
    const dir = repo({ 'node_modules/next': '15.5.28', 'node_modules/sharp': '0.34.3' });
    const checks = [];
    const result = { addCheck: (name, passed, opts) => checks.push({ name, passed, ...opts }) };
    new CveFeedModule()._reportAdvisoryFloors(result, dir, new Set());
    const f = checks.find((c) => c.passed === false);
    assert.ok(f, 'the companion finding fires');
    assert.match(f.message, /next@15\.5\.28 is patched but sharp@0\.34\.3/);
    assert.doesNotMatch(`${f.message} ${f.details.join(' ')}`, /undefined/);
    assert.ok(f.details.includes('Scanners keyed only on next report this repo clean'));
  });
});
