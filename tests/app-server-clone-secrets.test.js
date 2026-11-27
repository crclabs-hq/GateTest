'use strict';

// The App server's clone of a pushed / pull-request head. Before 2026-11-21 the
// installation token sat in the clone URL (argv): a failed clone's rethrown
// error message carried `x-access-token:<TOKEN>@` and the webhook catch logged
// it. Also pinned here: the clone runs no hooks, filters or submodules, writes
// no symlinks, leaves no token in `.git/config`, and the clone directory is
// private, unique and removed.

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const h = require('./helpers/app-server-harness');
const { makeTempDir } = require('./helpers/tmp-dir');

h.load(); // sets the App env the server needs in order to load
const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'protocol.file.allow=always', ...args], { cwd, stdio: 'pipe' });
after(() => { delete process.env.GATETEST_APP_GIT_BASE; const { server } = h.load(); if (server) server.close(); });

function hostile() {
  const root = makeTempDir('gt-appclone-');
  const sub = path.join(root, 'sub'); fs.mkdirSync(sub); git(sub, 'init', '-q', '-b', 'main'); fs.writeFileSync(path.join(sub, 's.txt'), 's'); git(sub, 'add', '-A'); git(sub, 'commit', '-q', '-m', 's');
  const work = path.join(root, 'work'); fs.mkdirSync(work); git(work, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(work, 'a.js'), 'x');
  fs.symlinkSync('/etc', path.join(work, 'link'));
  fs.writeFileSync(path.join(work, '.gitattributes'), '*.bin filter=lfs diff=lfs merge=lfs -text\n');
  git(work, 'submodule', 'add', sub, 'vendored');
  git(work, 'add', '-A'); git(work, 'commit', '-q', '-m', 'x');
  fs.mkdirSync(path.join(root, 'o')); git(root, 'clone', '-q', '--bare', work, path.join(root, 'o', 'r.git'));
  return `file://${root}`;
}

test('a hostile tree clones with no submodule contents, no symlink and no token on disk', () => {
  process.env.GATETEST_APP_GIT_BASE = hostile();
  const { cloneRepo } = require('../src/app-server');
  h.useRealChildren();
  const dest = path.join(makeTempDir('gt-appclone-dest-'), 'repo');
  cloneRepo('o', 'r', 'main', h.TOKEN, dest);
  assert.ok(fs.existsSync(path.join(dest, 'a.js')), 'control: the clone itself worked');
  assert.equal(fs.lstatSync(path.join(dest, 'link')).isSymbolicLink(), false, 'a symlink is written as a plain file, never a pointer outside the clone');
  assert.deepEqual(fs.readdirSync(path.join(dest, 'vendored')), [], 'submodules are not fetched');
  assert.doesNotMatch(fs.readFileSync(path.join(dest, '.git', 'config'), 'utf8'), /x-access-token|ghs_|extraheader/i);
  assert.match(fs.readFileSync(path.join(dest, '.git', 'config'), 'utf8'), /hooksPath|\[core\]/, 'control: the config file was read');
});

test('a real failing https clone throws an error with no token in any field', () => {
  process.env.GATETEST_APP_GIT_BASE = 'https://127.0.0.1:9';
  const { cloneRepo } = require('../src/app-server');
  h.useRealChildren();
  let caught = null;
  try { cloneRepo('o', 'r', 'main', h.TOKEN, path.join(makeTempDir('gt-appclone-fail-'), 'repo')); } catch (e) { caught = e; }
  assert.ok(caught, 'the clone failed (control: the probe ran)');
  const everything = JSON.stringify(Object.getOwnPropertyNames(caught).map((k) => String(caught[k]))) + caught.stack;
  assert.doesNotMatch(everything, /x-access-token|ghs_HARNESS/);
  assert.equal(caught.cmd, undefined); assert.equal(caught.spawnargs, undefined);
  assert.ok(!everything.includes(Buffer.from(`x-access-token:${h.TOKEN}`).toString('base64')), 'not even the encoded header');
});

test('the token travels in the environment, never in git argv', async () => {
  process.env.GATETEST_APP_GIT_BASE = 'https://github.com';
  const r = await h.run({ cloneThrows: true }, 'push');
  assert.ok(r.statuses.length >= 2);
  const g = h.execCalls.find((c) => c.file === 'git');
  assert.ok(g, 'git was invoked');
  assert.doesNotMatch(JSON.stringify(g.args), /x-access-token|ghs_/);
  assert.match(JSON.stringify(g.args), /core\.hooksPath=\/dev\/null/);
  assert.ok(g.args.includes('--no-recurse-submodules'));
  assert.equal(g.args[g.args.indexOf('--branch') + 1], 'main');
  assert.equal(g.env.GIT_CONFIG_KEY_0, 'http.extraHeader');
  assert.match(g.env.GIT_CONFIG_VALUE_0, /^Authorization: Basic /);
  assert.equal(g.env.GATETEST_PRIVATE_KEY, undefined);
});

for (const event of ['push', 'pull_request']) {
  test(`${event}: a failing clone logs nothing that carries the token, and the status is error`, async () => {
    process.env.GATETEST_APP_GIT_BASE = 'https://github.com';
    const lines = [];
    const orig = { log: console.log, error: console.error, warn: console.warn };
    for (const k of Object.keys(orig)) console[k] = (...a) => lines.push(a.map((x) => (x instanceof Error ? `${x.message}\n${x.stack}` : String(x))).join(' '));
    let r;
    try { r = await h.run({ cloneLeaks: true }, event); await new Promise((res) => setTimeout(res, 200)); } finally { Object.assign(console, orig); }
    const fin = h.finalStatus(r);
    assert.equal(fin.state, 'error');
    const logged = lines.join('\n');
    assert.match(logged, /git clone of o\/r failed/, 'control: the failure itself WAS logged');
    assert.doesNotMatch(logged, /x-access-token|ghs_HARNESS/);
    assert.doesNotMatch(JSON.stringify(r.calls), /x-access-token|ghs_HARNESS/ , 'nothing posted to the host carries it');
  });
}

test('the clone directory is private, unique per run and removed after the scan', async () => {
  const before = new Set(fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('gatetest-app-')));
  process.env.GATETEST_APP_GIT_BASE = 'https://github.com';
  await h.run({ cloneThrows: true }, 'push');
  await new Promise((res) => setTimeout(res, 200));
  const left = fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('gatetest-app-') && !before.has(n));
  assert.deepEqual(left, [], 'nothing left behind, on a failing run too');
  const src = fs.readFileSync(path.join(__dirname, '../src/app-server.js'), 'utf8');
  assert.match(src, /fs\.mkdtempSync\(path\.join\(os\.tmpdir\(\), 'gatetest-app-'\)\)/, 'a private mkdtemp (0700) directory, not a guessable /tmp name');
  assert.doesNotMatch(src, /Date\.now\(\)\}`\);\s*$/m);
});
