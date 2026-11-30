'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { makeTempDir, removeTempDir } = require('./helpers/tmp-dir');
const { scanPackageLock, scanSupplyChainDirectory } = require('../src/core/pkg-supply-chain-prover');
const { readRegistryConfig } = require('../src/core/lockfile-resolved-judge');

const SHA512 = 'sha512-v2kDEe57lecTulaDIuNTPy3Ry4gLGJ6Z1O3vE1krgXZNrsQ+LFTGHVxVjcXPs17LhbZVGedAJv8XZ1tvj5FvSg==';
const SHA = 'a'.repeat(40);
const pub = (n) => ({ version: '1.0.0', resolved: `https://registry.npmjs.org/${n}/-/${n}-1.0.0.tgz`, integrity: SHA512 });
const lock = (extra) => JSON.stringify({ lockfileVersion: 3, packages: { '': { name: 'app' }, 'node_modules/a': pub('a'), 'node_modules/b': pub('b'), ...extra } });
const OK_CFG = { status: 'ok', hosts: new Set(['registry.npmjs.org', 'registry.yarnpkg.com']), scopes: new Set() };
const scan = (extra, cfg = OK_CFG) => scanPackageLock(lock(extra), { registryConfig: cfg });
const issues = (r) => r.findings.map((f) => f.evidence.issue);
const entry = (resolved) => ({ version: '1.0.0', resolved, integrity: SHA512 });

describe('lockfile resolved host and git transport', () => {
  it('FIRES BLOCKED: strong sha512 with an off-registry host inside a public lockfile', () => {
    const r = scan({ 'node_modules/evil': entry('https://attacker.example/evil-1.0.0.tgz') });
    assert.equal(r.verdict, 'BLOCKED');
    assert.deepEqual(issues(r), ['off-registry-resolved-host']);
  });
  it('FIRES ADVISORY: scoped package on an unmapped host; a lockfile wholly on one mirror', () => {
    const scoped = scan({ 'node_modules/@acme/x': entry('https://mirror.example/x.tgz') }, { ...OK_CFG, scopes: new Set(['@acme']) });
    assert.equal(scoped.verdict, 'ADVISORY');
    const mirrored = scanPackageLock(JSON.stringify({ lockfileVersion: 3, packages: { 'node_modules/m': entry('https://mirror.example/m.tgz') } }), { registryConfig: OK_CFG });
    assert.equal(mirrored.verdict, 'ADVISORY');
  });
  it('FIRES v1 layout: nested dependency on an off-registry host', () => {
    const v1 = JSON.stringify({ lockfileVersion: 1, dependencies: { a: pub('a'), b: pub('b'), evil: entry('https://attacker.example/e.tgz') } });
    assert.equal(scanPackageLock(v1, { registryConfig: OK_CFG }).verdict, 'BLOCKED');
  });
  it('FIRES NOT CHECKED: no readable config means no pass for an off-registry host', () => {
    const e = { 'node_modules/evil': entry('https://attacker.example/e.tgz') };
    const r = scan(e, { status: 'not_checked', reason: '.npmrc unreadable (EACCES)' });
    assert.equal(r.verdict, 'NOT CHECKED');
    assert.equal(r.hostNotChecked.unjudged, 1);
    assert.equal(scanPackageLock(lock(e)).verdict, 'NOT CHECKED');
  });
  it('QUIET: npmjs and yarnpkg hosts, and a public-only lockfile with no config', () => {
    const r = scan({ 'node_modules/y': entry('https://registry.yarnpkg.com/y/-/y-1.0.0.tgz') });
    assert.equal(r.verdict, 'PASSED');
    assert.equal(scanPackageLock(lock({})).verdict, 'PASSED');
  });
  it('QUIET: file: path and link entries are a separate category, never host-judged', () => {
    const r = scan({ 'node_modules/loc': { version: '1.0.0', resolved: 'file:../loc' }, 'node_modules/ws': { resolved: 'packages/ws', link: true } });
    assert.equal(r.verdict, 'PASSED');
  });
  it('QUIET: git+https and git+ssh pins at a 40-hex commit', () => {
    const r = scan({
      'node_modules/g1': { version: '1.0.0', resolved: `git+https://github.com/o/r.git#${SHA}` },
      'node_modules/g2': { version: '1.0.0', resolved: `git+ssh://git@github.com/o/r.git#${SHA}` },
    });
    assert.equal(r.verdict, 'PASSED');
  });
  it('FIRES BLOCKED: git+http and git:// pins at a 40-hex commit are cleartext', () => {
    for (const ref of [`git+http://example.org/o/r.git#${SHA}`, `git://example.org/o/r.git#${SHA}`]) {
      const r = scan({ 'node_modules/g': { version: '1.0.0', resolved: ref } });
      assert.equal(r.verdict, 'BLOCKED', ref);
      assert.deepEqual(issues(r), ['cleartext-git-transport']);
    }
  });
  it('config: .npmrc scoped registry and .yarnrc.yml are parsed; declared host QUIET, other host FIRES', (t) => {
    const dir = makeTempDir('gt-lrh-'); t.after(() => removeTempDir(dir));
    fs.writeFileSync(path.join(dir, '.npmrc'), '@acme:registry=https://npm.acme.example/\n//npm.acme.example/:_authToken=${TOKEN}\n');
    fs.writeFileSync(path.join(dir, '.yarnrc.yml'), 'npmScopes:\n  corp:\n    npmRegistryServer: "https://yarn.corp.example"\n');
    const cfg = readRegistryConfig(dir, dir);
    assert.equal(cfg.status, 'ok');
    assert.ok(cfg.hosts.has('npm.acme.example') && cfg.hosts.has('yarn.corp.example'));
    assert.ok(cfg.scopes.has('@acme') && cfg.scopes.has('@corp'));
    const quiet = scan({ 'node_modules/@acme/x': entry('https://npm.acme.example/@acme/x/-/x-1.0.0.tgz') }, cfg);
    assert.equal(quiet.verdict, 'PASSED');
    const fires = scan({ 'node_modules/@acme/x': entry('https://other.example/x.tgz') }, cfg);
    assert.notEqual(fires.verdict, 'PASSED');
  });
  it('config: an unresolvable ${VAR} registry is not_checked; absent config is defaults only', (t) => {
    const dir = makeTempDir('gt-lrh2-'); t.after(() => removeTempDir(dir));
    assert.equal(readRegistryConfig(dir, dir).status, 'ok');
    fs.writeFileSync(path.join(dir, '.npmrc'), 'registry=${REGISTRY_URL}\n');
    assert.equal(readRegistryConfig(dir, dir).status, 'not_checked');
  });
  it('directory scan reads .npmrc beside the lockfile', (t) => {
    const dir = makeTempDir('gt-lrh3-'); t.after(() => removeTempDir(dir));
    fs.writeFileSync(path.join(dir, 'package-lock.json'), lock({ 'node_modules/p': entry('https://priv.example/p.tgz') }));
    assert.equal(scanSupplyChainDirectory(dir).summary.blocked, 1);
    fs.writeFileSync(path.join(dir, '.npmrc'), 'registry=https://priv.example/\n');
    assert.equal(scanSupplyChainDirectory(dir).verdict, 'PASSED');
  });
  it('FIRES: a non-default port on a public registry host is another service; QUIET: the default https port', () => {
    const r = scan({ 'node_modules/p': entry('https://registry.npmjs.org:4873/p/-/p-1.0.0.tgz') });
    assert.equal(r.verdict, 'BLOCKED');
    assert.equal(scan({ 'node_modules/q': entry('https://registry.npmjs.org:443/q/-/q-1.0.0.tgz') }).verdict, 'PASSED');
  });
  it('a declared registry with a port is judged by host and port', (t) => {
    const dir = makeTempDir('gt-lrh4-'); t.after(() => removeTempDir(dir));
    fs.writeFileSync(path.join(dir, '.npmrc'), 'registry=https://priv.example:4873/\n');
    const cfg = readRegistryConfig(dir, dir);
    assert.equal(scan({ 'node_modules/p': entry('https://priv.example:4873/p.tgz') }, cfg).verdict, 'PASSED');
    assert.notEqual(scan({ 'node_modules/p': entry('https://priv.example/p.tgz') }, cfg).verdict, 'PASSED');
  });
  it('FIRES NOT CHECKED: yarn.lock or pnpm-lock.yaml present; QUIET: package-lock alone', (t) => {
    for (const name of ['yarn.lock', 'pnpm-lock.yaml']) {
      const dir = makeTempDir('gt-lrh5-'); t.after(() => removeTempDir(dir));
      fs.writeFileSync(path.join(dir, 'package-lock.json'), lock({}));
      assert.equal(scanSupplyChainDirectory(dir).verdict, 'PASSED');
      fs.writeFileSync(path.join(dir, name), '# lock\n');
      const r = scanSupplyChainDirectory(dir);
      assert.equal(r.verdict, 'NOT CHECKED', name);
      assert.equal(r.hostNotChecked[0].file, name);
      assert.match(r.reason, /not judged/);
    }
  });
  it('missing integrity: FIRES on a registry-resolved entry', () => {
    const fires = scan({ 'node_modules/n': { version: '1.0.0', resolved: 'https://registry.npmjs.org/n/-/n-1.0.0.tgz' } });
    assert.equal(fires.verdict, 'BLOCKED');
    assert.deepEqual(issues(fires), ['missing-integrity-hash']);
  });
  it('FIRES advisory: a bare entry with resolved and integrity stripped is reported, capped, never blocks', () => {
    const r = scan({ 'node_modules/evil': { version: '1.0.0' } });
    assert.equal(r.verdict, 'ADVISORY');
    assert.equal(r.findings[0].rule, 'pkg-lockfile-unresolved-entry');
    assert.deepEqual(r.findings[0].evidence.sample, ['node_modules/evil']);
    const many = {};
    for (let i = 0; i < 9; i += 1) many[`node_modules/bare${i}`] = { version: '1.0.0' };
    const capped = scan(many).findings[0].evidence;
    assert.equal(capped.count, 9);
    assert.equal(capped.sample.length, 5);
  });
  it('FIRES advisory: a stripped dev:true entry is reported and the count names it as dev, runtime keys first', () => {
    const r = scan({ 'node_modules/d': { version: '1.0.0', dev: true }, 'node_modules/evil': { version: '1.0.0' } });
    assert.equal(r.verdict, 'ADVISORY');
    const ev = r.findings[0].evidence;
    assert.deepEqual([ev.count, ev.runtime, ev.dev], [2, 1, 1]);
    assert.deepEqual(ev.sample, ['node_modules/evil', 'node_modules/d']);
    assert.match(r.findings[0].message, /1 runtime, 1 dev-only/);
    assert.equal(scan({ 'node_modules/d': { version: '1.0.0', dev: true } }).verdict, 'ADVISORY');
  });
  it('QUIET: link, inBundle, workspace and file: entries are classified legitimate', () => {
    const quiet = scan({
      'node_modules/lnk': { resolved: 'packages/lnk', link: true },
      'node_modules/bundled': { version: '1.0.0', inBundle: true },
      'node_modules/ws': { resolved: 'workspaces/ws', link: true },
      'workspaces/ws': { name: 'ws', version: '1.0.0' },
      'node_modules/loc': { version: '1.0.0', resolved: 'file:../loc' },
    });
    assert.equal(quiet.verdict, 'PASSED');
    assert.equal(quiet.summary.unresolvedEntries, 0);
  });
  it('missing integrity: an unsafe-pin ref still FIRES; a malformed integrity still FIRES', () => {
    const ref = scan({ 'node_modules/u': { version: '1.0.0', resolved: 'git+https://github.com/o/r.git#main' } });
    assert.equal(ref.verdict, 'BLOCKED');
    const bad = scan({ 'node_modules/m': { version: '1.0.0', integrity: 'sha1-deadbeef' } });
    assert.deepEqual(issues(bad), ['invalid-integrity-hash']);
  });
});
