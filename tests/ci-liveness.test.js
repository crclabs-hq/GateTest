/**
 * ciLiveness (#17804): Tallrig's CI is .gluecron/workflows; its 39 .github workflows are dead.
 * GateTest scanned the dead ones as live and never read the live ones. Control pair: the SAME
 * injection line fires in the live directory and stays quiet (counted once) in the retired one.
 */
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const os = require('os');

const CiSecurityModule = require('../src/modules/ci-security');
const { discoverCi, declaredLiveHosts, KNOWN_HOSTS } = require('../src/core/ci-hosts');
const { DEFAULT_CONFIG, KNOWN_ROOT_KEYS } = require('../src/core/config');
const { findUnknownKeys } = require('../src/core/config-keys');

// The real fault shape: a PR title expanded straight into a shell.
const INJECTABLE = [
  'name: deploy',
  'permissions: { contents: read }',
  'on: pull_request',
  'jobs:',
  '  build:',
  '    runs-on: ubuntu-latest',
  '    steps:',
  '      - run: echo "${{ github.event.pull_request.title }}"',
  '',
].join('\n');

function result() {
  return { checks: [], addCheck(name, passed, d = {}) { this.checks.push({ name, passed, ...d }); } };
}
function put(root, parts, name, body) {
  const dir = path.join(root, ...parts);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, name), body);
}
async function run(root, ciHost) {
  const r = result();
  const config = { projectRoot: root, get: (k) => (k === 'ci.host' ? ciHost : undefined) };
  await new CiSecurityModule().run(r, config);
  return r;
}
const failing = (r) => r.checks.filter((c) => !c.passed);
const where = (r) => failing(r).map((c) => `${c.file || ''} ${c.name}`).join('\n');

describe('ciLiveness — .gluecron/workflows is read as CI', () => {
  let tmp;
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-live-')); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  it('fires the injection rule on a .gluecron workflow with no declaration', async () => {
    put(tmp, ['.gluecron', 'workflows'], 'ci.yml', INJECTABLE);
    const r = await run(tmp, undefined);
    assert.match(where(r), /\.gluecron\/workflows\/ci\.yml/);
  });

  it('CONTROL: the same file is clean when the line is routed through env', async () => {
    put(tmp, ['.gluecron', 'workflows'], 'ci.yml', INJECTABLE.replace(
      '      - run: echo "${{ github.event.pull_request.title }}"',
      '      - env:\n          T: ${{ github.event.pull_request.title }}\n        run: echo "$T"'));
    const r = await run(tmp, 'gluecron');
    assert.strictEqual(where(r), '');
  });
});

describe('ciLiveness — GITHUB_TOKEN rules stay on GitHub', () => {
  it('no-permissions fires for .github/workflows and is quiet for the same file under .gluecron', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-perm-'));
    try {
      const body = 'name: x\non: push\njobs:\n  a:\n    runs-on: x\n    steps:\n      - run: echo hi\n';
      put(tmp, ['.github', 'workflows'], 'a.yml', body);
      put(tmp, ['.gluecron', 'workflows'], 'a.yml', body);
      const w = where(await run(tmp, undefined));
      assert.match(w, /no-permissions:\.github\/workflows\/a\.yml/);
      assert.doesNotMatch(w, /no-permissions:\.gluecron/);
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  });
});

describe('ciLiveness — ci.host retires the other hosts', () => {
  let tmp;
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-retire-'));
    put(tmp, ['.github', 'workflows'], 'dead.yml', INJECTABLE);
    put(tmp, ['.github', 'workflows'], 'dead2.yml', INJECTABLE);
    put(tmp, ['.gluecron', 'workflows'], 'ci.yml', INJECTABLE);
  });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  it('without a declaration both directories are live (no guessing)', async () => {
    const r = await run(tmp, undefined);
    assert.match(where(r), /\.github\/workflows/);
    assert.match(where(r), /\.gluecron\/workflows/);
    assert.ok(!r.checks.some((c) => c.name === 'ci-security:retired-ci-not-scanned'));
  });

  it('ci.host=gluecron: .github findings vanish, the live file still fires, retired are counted once', async () => {
    const r = await run(tmp, 'gluecron');
    assert.doesNotMatch(where(r), /\.github\/workflows/);
    assert.match(where(r), /\.gluecron\/workflows\/ci\.yml/);
    const notes = r.checks.filter((c) => c.name === 'ci-security:retired-ci-not-scanned');
    assert.strictEqual(notes.length, 1);
    assert.match(notes[0].message, /2 workflow\(s\) in a retired CI host, not scanned/);
    assert.match(r.checks.find((c) => c.name === 'ci-security:scanning').message, /1 CI workflow/);
  });

  it('ci.host accepts a list: both live, nothing retired', async () => {
    const r = await run(tmp, ['github', 'gluecron']);
    assert.ok(!r.checks.some((c) => c.name === 'ci-security:retired-ci-not-scanned'));
  });

  it('an unknown host name is a warning and declares nothing (everything stays live)', async () => {
    const r = await run(tmp, 'gluecrone');
    assert.ok(r.checks.some((c) => c.name === 'ci-security:unknown-ci-host' && !c.passed));
    assert.ok(!r.checks.some((c) => c.name === 'ci-security:retired-ci-not-scanned'));
    assert.match(r.checks.find((c) => c.name === 'ci-security:scanning').message, /3 CI workflow/);
  });

  it('only retired CI present: says so, not "no CI found"', async () => {
    fs.rmSync(path.join(tmp, '.gluecron'), { recursive: true });
    const r = await run(tmp, 'gluecron');
    assert.match(r.checks.find((c) => c.name === 'ci-security:no-files').message, /No live CI/);
    assert.ok(r.checks.some((c) => c.name === 'ci-security:retired-ci-not-scanned'));
  });
});

describe('ciLiveness — woodpecker and the helper', () => {
  it('discovers .woodpecker/*.yml as CI', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-wp-'));
    try {
      put(tmp, ['.woodpecker'], 'build.yml', 'steps:\n  build:\n    commands:\n      - echo hi\n');
      assert.strictEqual(discoverCi(tmp, null).live.length, 1);
      assert.deepStrictEqual(discoverCi(tmp, 'github').retired.map((x) => x.host), ['woodpecker']);
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  });
  it('declaredLiveHosts: unset is null, a string and a list normalise', () => {
    assert.strictEqual(declaredLiveHosts(undefined).live, null);
    assert.deepStrictEqual([...declaredLiveHosts(' GitHub ').live], ['github']);
    assert.ok(KNOWN_HOSTS.has('merjax') && KNOWN_HOSTS.has('gluecron') && KNOWN_HOSTS.has('woodpecker'));
  });

  it('.merjax/workflows is live CI under ci.host=merjax without GitHub-only no-permissions noise', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-merjax-'));
    try {
      put(tmp, ['.github', 'workflows'], 'dead.yml', INJECTABLE);
      put(tmp, ['.merjax', 'workflows'], 'ci.yml', INJECTABLE);
      const r = await run(tmp, 'merjax');
      assert.doesNotMatch(where(r), /\.github\/workflows/);
      assert.match(where(r), /\.merjax\/workflows\/ci\.yml/);
      assert.doesNotMatch(where(r), /no-permissions:\.merjax/);
      assert.ok(r.checks.some((c) => c.name === 'ci-security:retired-ci-not-scanned'));
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  });
});

describe('ciLiveness — the schema knows the new keys (PR 7634 unknown-key warning)', () => {
  const schema = { rootKeys: KNOWN_ROOT_KEYS, defaults: DEFAULT_CONFIG, moduleNames: new Set() };
  it('ci.host, retiredHosts and dependencyPolicy are recognised', () => {
    const fileConfig = { ci: { host: 'gluecron' }, retiredHosts: ['gatetest.ai'], dependencyPolicy: { deny: [], exempt: [] } };
    assert.deepStrictEqual(findUnknownKeys(fileConfig, schema), []);
  });
  it('CONTROL: a typo inside ci is still reported', () => {
    const paths = findUnknownKeys({ ci: { hots: 'gluecron' } }, schema).map((e) => e.path);
    assert.deepStrictEqual(paths, ['ci.hots']);
  });
});
