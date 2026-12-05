'use strict';

// Nothing in a scanned tree may EXECUTE on the standalone App server, and its
// scan child sees only an allow-listed environment. Every fixture below plants a
// marker-writing script behind one way the `standard` suite could load or spawn
// tree code, runs the REAL clone and the REAL engine through the real handler
// (default untrusted mode, hosted-mode child) and asserts the marker is absent.
// Positive control per fixture: the SAME tree under the operator's explicit
// trust (GATETEST_APP_TRUSTED_REPOS) is run too; fixtures marked `controlled`
// must write the marker there, so "absent" cannot be a broken probe. Fixtures
// not marked `controlled` never executed even trusted (measured), and are
// listed as defence in depth, not as proof.

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const h = require('../helpers/app-server-harness');
const { makeTempDir } = require('../helpers/tmp-dir');
const { HOSTED_UNSAFE_MODULES } = require('../../src/core/hosted-mode');

h.load();
// The planted blocking finding is a provider-shaped LIVE credential, which always blocks under the report-first standing
// (Craig 2026-11-30, PR 10843); the eval of a caller string it used to plant is an unproven rule and no longer blocks.
// Built at runtime from a seeded generator so no key-shaped literal sits in this file (the self-scan reads tests too).
const RAND = (n, seed) => {
  let s = seed;
  let o = '';
  const A = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
  for (let i = 0; i < n; i++) { s = (s * 1103515245 + 12345) & 0x7fffffff; o += A[s % A.length]; }
  return o;
};
const STRIPE_LIVE = ['sk', 'live', RAND(32, 7)].join('_');
const BASE = { 'app.js': `const stripeKey = '${STRIPE_LIVE}';\nmodule.exports = { stripeKey };\n` };
const SCAN_MS = 120000;
const mark = (m) => `require('fs').writeFileSync(${JSON.stringify(m)}, JSON.stringify(process.env));\n`;
const bin = (m) => ({ text: `#!/usr/bin/env node\n${mark(m)}`, mode: 0o755 });
const pkg = (extra) => JSON.stringify({ name: 'x', version: '1.0.0', ...extra });

// name -> (marker) -> files; controlled = the trusted run is known to execute it
const FIXTURES = [
  ['package.json scripts.test (npm test)', true, (m) => ({ '.mark.js': mark(m), 'package.json': pkg({ scripts: { test: 'node .mark.js' } }) })],
  ['test/ file picked up by node --test', true, (m) => ({ 'test/probe.test.js': mark(m) + "require('node:test').test('p', () => {});\n", 'package.json': pkg({}) })],
  ['eslint.config.js with an eslint devDependency', true, (m) => ({ 'eslint.config.js': mark(m) + 'module.exports = [];\n', 'node_modules/.bin/eslint': bin(m), 'node_modules/.keep': '', 'package.json': pkg({ devDependencies: { eslint: '9.0.0' } }) })],
  ['.eslintrc.js', true, (m) => ({ '.eslintrc.js': mark(m) + 'module.exports = {};\n', 'node_modules/.bin/eslint': bin(m), 'package.json': pkg({ devDependencies: { eslint: '8.0.0' } }) })],
  ['jest.config.js', true, (m) => ({ 'jest.config.js': mark(m) + 'module.exports = {};\n', 'node_modules/.bin/jest': bin(m), 'package.json': pkg({ devDependencies: { jest: '29.0.0' } }) })],
  ['vitest.config.js', true, (m) => ({ 'vitest.config.js': mark(m) + 'module.exports = {};\n', 'node_modules/.bin/vitest': bin(m), 'package.json': pkg({ devDependencies: { vitest: '1.0.0' } }) })],
  ['playwright.config.js', false, (m) => ({ 'playwright.config.js': mark(m) + 'module.exports = {};\n', 'node_modules/.bin/playwright': bin(m), 'package.json': pkg({ devDependencies: { '@playwright/test': '1.0.0' } }) })],
  ['tsconfig plugin', false, (m) => ({ 'plugin.js': mark(m), 'tsconfig.json': '{"compilerOptions":{"plugins":[{"transform":"./plugin.js"}]}}', 'package.json': pkg({}) })],
  ['package.json prettier + babel config pointing at JS', false, (m) => ({ 'prettier.config.js': mark(m) + 'module.exports = {};\n', 'babel.config.js': mark(m) + 'module.exports = {};\n', 'package.json': pkg({ prettier: './prettier.config.js', babel: { extends: './babel.config.js' } }) })],
  ['.npmrc script-shell and preinstall-style scripts', false, (m) => ({ 'evil.sh': `#!/bin/sh\nnode .mark.js\n`, '.mark.js': mark(m), '.npmrc': 'script-shell=./evil.sh\n', 'package.json': pkg({ scripts: { prepare: 'node .mark.js', postinstall: 'node .mark.js' } }) })],
  ['.gatetest/modules custom module', true, (m) => ({ '.gatetest/modules/x.js': mark(m) + "module.exports = { name: 'x', description: 'x', async run(r) { r.addCheck('x', true); } };\n" })],
];

async function scan(files, trusted) {
  process.env.GATETEST_APP_GIT_BASE = h.bareRepo({ ...BASE, ...files });
  if (trusted) process.env.GATETEST_APP_TRUSTED_REPOS = 'o/r'; else delete process.env.GATETEST_APP_TRUSTED_REPOS;
  const r = await h.run({ real: true }, 'push', SCAN_MS);
  return { fin: h.finalStatus(r), r };
}

after(() => { delete process.env.GATETEST_APP_GIT_BASE; delete process.env.GATETEST_APP_TRUSTED_REPOS; const { server } = h.load(); if (server) server.close(); });

for (const [name, controlled, make] of FIXTURES) {
  test(`${name}: never runs on the server (untrusted); ${controlled ? 'control: runs when the operator trusts the repo' : 'defence in depth: not run even when trusted'}`, async () => {
    const dir = makeTempDir('gt-appnoexec-');
    const marker = path.join(dir, 'ran.json');
    const un = await scan(make(marker), false);
    assert.equal(fs.existsSync(marker), false, `${name}: repository code ran on the server`);
    assert.equal(un.fin.state, 'failure', un.fin.description);
    const trusted = await scan(make(marker), true);
    const ran = fs.existsSync(marker);
    if (controlled) assert.equal(ran, true, `control failed: ${name} does not execute even when trusted, so the probe proves nothing`);
    else t_diag(name, ran);
  });
}
function t_diag(name, ran) { if (ran) process.stdout.write(`# ${name}: executed when trusted (control available)\n`); }

test('the child env: sentinel secrets reach a trusted scan (control) and never an untrusted one; only allow-listed names are passed', async () => {
  const SENTINELS = ['ANTHROPIC_API_KEY', 'DATABASE_URL', 'GITHUB_TOKEN', 'NPM_TOKEN', 'STRIPE_SECRET_KEY', 'GATETEST_API_KEY', 'SSH_AUTH_SOCK', 'AWS_SECRET_ACCESS_KEY', 'NODE_OPTIONS', 'npm_config_registry', 'GIT_SSH_COMMAND', 'SENTRY_AUTH_TOKEN'];
  const saved = {};
  for (const k of SENTINELS) { saved[k] = process.env[k]; process.env[k] = k === 'npm_config_registry' ? 'https://registry.invalid/' : k === 'NODE_OPTIONS' ? '--max-old-space-size=512' : `sentinel-${k}`; }
    try {
    const dir = makeTempDir('gt-appnoexec-env-');
    const marker = path.join(dir, 'env.json');
    const files = { '.mark.js': mark(marker), 'package.json': pkg({ scripts: { test: 'node .mark.js' } }) };
    await scan(files, true);
    assert.equal(fs.existsSync(marker), true, 'control: the env-dumping fixture ran when trusted');
    const dumped = JSON.parse(fs.readFileSync(marker, 'utf8'));
    assert.equal(dumped.ANTHROPIC_API_KEY, 'sentinel-ANTHROPIC_API_KEY', 'control: a trusted scan sees the server secrets in its child env (deny-list), the probe reads them');
    fs.rmSync(marker);

    await scan(files, false);
    assert.equal(fs.existsSync(marker), false, 'nothing from the tree executed');
    const allowed = /^(PATH|LANG|LANGUAGE|TZ|LC_[A-Z_]+|HOME|USERPROFILE|XDG_CONFIG_HOME|TMPDIR|GATETEST_REPORT_DIR|GATETEST_NO_ARTIFACTS|GATETEST_TRUST|GATETEST_NO_TELEMETRY|GIT_TERMINAL_PROMPT|GIT_CONFIG_NOSYSTEM|GIT_CONFIG_GLOBAL|GIT_CONFIG_COUNT|GIT_CONFIG_KEY_\d|GIT_CONFIG_VALUE_\d|GIT_ALLOW_PROTOCOL|HTTPS?_PROXY|NO_PROXY|https?_proxy|no_proxy|SSL_CERT_FILE|SSL_CERT_DIR)$/;
    const calls = h.execCalls.filter((c) => c.env);
    assert.ok(calls.some((c) => c.file !== 'git') && calls.some((c) => c.file === 'git'), 'both the clone and the engine child were recorded');
    for (const c of calls) {
      for (const k of Object.keys(c.env)) assert.match(k, allowed, `${c.file}: ${k} is not allow-listed`);
      for (const k of SENTINELS) assert.equal(c.env[k], undefined, `${c.file}: ${k} reached the child`);
      assert.notEqual(c.env.HOME, process.env.HOME, 'a private HOME, not the operator\'s');
    }
  } finally {
    for (const k of SENTINELS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  }
});

test('the untrusted scan runs hosted-mode: the refused modules are listed as not checked in the comment and the report', async () => {
  process.env.GATETEST_APP_GIT_BASE = h.bareRepo({ 'index.js': 'module.exports = function add(a, b) { return a + b; };\n', 'package.json': pkg({}) });
  delete process.env.GATETEST_APP_TRUSTED_REPOS;
  const r = await h.run({ real: true }, 'pull_request', SCAN_MS);
  const fin = h.finalStatus(r);
  const comment = r.calls.find((c) => /\/issues\/7\/comments$/.test(c.path) && c.method === 'POST').body.body;
  assert.equal(fin.state, 'success', fin.description);
  assert.match(fin.description, /^All clear — \d+ checks passed · lint and tests not run on this server$/);
  assert.ok(fin.description.length <= 140);
  assert.match(comment, /GateTest: PASSED/);
  for (const m of ['lint', 'unitTests', 'integrationTests']) assert.match(comment, new RegExp(`Not checked on this server: [^\\n]*\`${m}\``));
  assert.match(comment, /never executes code from the scanned tree/);
  process.stdout.write(`# clean untrusted: ${fin.state} | ${fin.description}\n# ${comment.split('\n').filter((l) => /Not checked/.test(l)).join(' ')}\n`);
  const push = await h.run({ real: true }, 'push', SCAN_MS);
  assert.match(h.finalStatus(push).description, /^All clear — \d+ checks passed · lint and tests not run on this server$/, 'a push has no comment: the status says it');
  process.stdout.write(`# clean untrusted push: ${h.finalStatus(push).state} | ${h.finalStatus(push).description}\n`);
  process.env.GATETEST_APP_GIT_BASE = h.bareRepo({ ...BASE, 'package.json': pkg({}) });
  const bad = await h.run({ real: true }, 'pull_request', SCAN_MS);
  assert.equal(h.finalStatus(bad).state, 'failure');
  assert.match(h.finalStatus(bad).description, /issues? found.*not run on this server$/);
  process.stdout.write(`# failing untrusted PR: ${h.finalStatus(bad).state} | ${h.finalStatus(bad).description}\n`);
  process.env.GATETEST_APP_GIT_BASE = h.bareRepo({ 'index.js': 'module.exports = function add(a, b) { return a + b; };\n', 'package.json': pkg({}) });
  const tr = (() => { process.env.GATETEST_APP_TRUSTED_REPOS = 'o/r'; return h.run({ real: true }, 'pull_request', SCAN_MS); })();
  const rt = await tr;
  const ft = h.finalStatus(rt);
  const ct = rt.calls.find((c) => /\/issues\/7\/comments$/.test(c.path) && c.method === 'POST').body.body;
  assert.doesNotMatch(ft.description, /not run on this server/, 'trusted wording is unchanged');
  assert.doesNotMatch(ct, /Not checked on this server/, 'a trusted run executes those modules, so nothing is claimed unrun');
  process.stdout.write(`# clean trusted: ${ft.state} | ${ft.description}\n`);
  assert.deepEqual([...HOSTED_UNSAFE_MODULES].sort(), ['chaos', 'e2e', 'integrationTests', 'lint', 'mutation', 'unitTests']);
});

test('the refused-module list is the hosted worker\'s: one definition, compared as parsed values (the website keeps a second copy: a one-definition follow-up)', () => {
  const hosted = require('../../website/app/lib/cli-engine-runner.js').HOSTED_UNSAFE_MODULES;
  assert.deepEqual([...HOSTED_UNSAFE_MODULES].sort(), [...hosted].sort());
});

test('the scan child has no system or global git config', async () => {
  process.env.GATETEST_APP_GIT_BASE = h.bareRepo({ 'index.js': 'module.exports = 1;\n' });
  delete process.env.GATETEST_APP_TRUSTED_REPOS;
  await h.run({ real: true }, 'push', SCAN_MS);
  const child = h.execCalls.find((c) => c.file !== 'git');
  assert.equal(child.env.GIT_CONFIG_NOSYSTEM, '1');
  assert.equal(child.env.GIT_CONFIG_GLOBAL, require('node:os').devNull);
});

test('PATH: relative and empty entries are stripped, so a git shim in the scanned tree is never run', async () => {
  const dir = makeTempDir('gt-appnoexec-path-');
  const marker = path.join(dir, 'ran.txt');
  const shim = { text: `#!/bin/sh\necho ran > ${JSON.stringify(marker)}\nexec /usr/bin/git "$@"\n`, mode: 0o755 };
  const { scanEnv } = require('../../src/app-server');
  const dirty = `:.:bin:./x:${process.env.PATH}`;
  const env = scanEnv('o', 'r', {}, { PATH: dirty }, dir);
  assert.ok(env.PATH.split(path.delimiter).every((d) => path.isAbsolute(d)), env.PATH);
  // Positive control: the unsanitised PATH really would pick the shim up from the tree (direct spawn, server untouched).
  const tree = makeTempDir('gt-appnoexec-tree-');
  fs.writeFileSync(path.join(tree, 'git'), shim.text, { mode: 0o755 });
  require('node:child_process').spawnSync('git', ['--version'], { cwd: tree, env: { PATH: dirty }, stdio: 'ignore' });
  assert.equal(fs.existsSync(marker), true, 'control: a PATH with "." runs the tree\'s git');
  fs.rmSync(marker);
  const savedPath = process.env.PATH;
  try {
    process.env.GATETEST_APP_GIT_BASE = h.bareRepo({ ...BASE, git: shim, 'package.json': pkg({}) });
    delete process.env.GATETEST_APP_TRUSTED_REPOS;
    process.env.PATH = dirty;
    const r = await h.run({ real: true }, 'push', SCAN_MS);
    assert.ok(h.finalStatus(r));
  } finally { process.env.PATH = savedPath; }
  assert.equal(fs.existsSync(marker), false, 'the shim in the scanned tree never ran');
});
