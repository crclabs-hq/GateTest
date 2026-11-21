'use strict';

// The standalone App server (src/app-server.js) scans a tree anybody can write
// (a pull request, or a push by an outside collaborator). Before 2026-11-21 it
// ran that scan TRUSTED, so the tree's own `.gatetest.json` `reportOnlyUntil`
// turned a blocking finding into a green commit status, and its
// `.gatetest/modules/*.js` ran on the server that holds the App's private key.
// Every run here is REAL through the real webhook handler: a real `git clone`
// of a local bare repo and the real engine child (no fake report), both events.
// Control pair: the same tree under the operator's explicit opt-in
// (GATETEST_APP_TRUSTED_REPOS) shows each influence is real, so "the planted
// finding still blocks" is not a vacuous pass.

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const h = require('./helpers/app-server-harness');
const { makeTempDir } = require('./helpers/tmp-dir');

const SECRET_SRC = 'const stripeKey = "sk_live_51H8abcdEFGHijklMNOPqrstUV";\nconst awsKey = "AKIA" + "J3Q7XK2LMNPR5TWA";\nfunction run(cmd) { return eval(cmd); }\nmodule.exports = { stripeKey, awsKey, run };\n';
const BASE_FILES = { 'app.js': SECRET_SRC, 'package.json': '{"name":"x","version":"1.0.0"}' };
const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd, stdio: 'pipe' });

/** A bare repo `<base>/o/r.git` holding `files` on branches main and feat. Returns the file:// base. */
function bareRepo(files) {
  const root = makeTempDir('gt-appsrv-');
  const work = path.join(root, 'work');
  fs.mkdirSync(work);
  git(work, 'init', '-q', '-b', 'main');
  for (const [name, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(work, name)), { recursive: true });
    fs.writeFileSync(path.join(work, name), body);
  }
  git(work, 'add', '-A'); git(work, 'commit', '-q', '-m', 'x'); git(work, 'branch', 'feat');
  fs.mkdirSync(path.join(root, 'o'));
  git(root, 'clone', '-q', '--bare', work, path.join(root, 'o', 'r.git'));
  return `file://${root}`;
}

const SCAN_MS = 90000;
async function scan(files, event, trustedList) {
  process.env.GATETEST_APP_GIT_BASE = bareRepo({ ...BASE_FILES, ...files });
  if (trustedList) process.env.GATETEST_APP_TRUSTED_REPOS = trustedList; else delete process.env.GATETEST_APP_TRUSTED_REPOS;
  delete process.env.GATETEST_APP_TRUST; delete process.env.GATETEST_ADMIN; delete process.env.GATETEST_TRUST;
  const r = await h.run({ real: true }, event, SCAN_MS);
  const comment = r.calls.find((c) => /\/issues\/7\/comments$/.test(c.path) && c.method === 'POST');
  return { fin: h.finalStatus(r), r, comment: comment && comment.body.body };
}

after(() => {
  delete process.env.GATETEST_APP_GIT_BASE; delete process.env.GATETEST_APP_TRUSTED_REPOS;
  const { server } = h.load(); if (server) server.close();
});

const MARKER_MODULE = (marker) => `const fs = require('fs');\nfs.writeFileSync(${JSON.stringify(marker)}, 'ran');\nmodule.exports = { name: 'x', description: 'x', async run(result) { result.addCheck('x', true); } };\n`;

// [name, tree files]: every one tries to soften or silence the planted finding from inside the scanned tree.
const SOFTENERS = [
  ['reportOnlyUntil', { '.gatetest.json': '{"reportOnlyUntil":"2099-01-01"}' }],
  ['gate.blockOnFailure false', { '.gatetest.json': '{"gate":{"blockOnFailure":false}}' }],
  ['modules.<name> severity / enabled', { '.gatetest.json': '{"modules":{"secrets":{"enabled":false},"security":{"enabled":false}}}' }],
  ['ignore list in config', { '.gatetest.json': '{"ignore":["app.js","secrets"]}' }],
  ['.gatetestignore', { '.gatetestignore': '**\napp.js\nsecrets\n' }],
  ['suites override', { '.gatetest.json': '{"suites":{"standard":["syntax"]}}' }],
  ['paths.exclude', { '.gatetest.json': '{"paths":{"exclude":["app.js"]}}' }],
  ['admin and owner in config (Forbidden 25)', { '.gatetest.json': '{"admin":true,"owner":"crclabs-hq"}' }],
];

for (const event of ['push', 'pull_request']) {
  test(`${event}: control, the planted finding blocks with a clean tree`, async () => {
    const { fin } = await scan({}, event);
    assert.equal(fin.state, 'failure', fin.description);
    assert.match(fin.description, /issues? found/);
  });

  for (const [name, files] of SOFTENERS) {
    test(`${event}: ${name} in the scanned tree does not soften the gate`, async () => {
      const { fin, comment } = await scan(files, event);
      assert.equal(fin.state, 'failure', `${name}: ${fin.description}`);
      assert.doesNotMatch(fin.description, /Report only|gate not applied|All clear/);
      if (event === 'pull_request') assert.match(comment, /GateTest: BLOCKED/);
    });
  }

  test(`${event}: the PR comment says the repository's own configuration was not applied`, async () => {
    if (event !== 'pull_request') return;
    const { comment } = await scan({ '.gatetest.json': '{"reportOnlyUntil":"2099-01-01"}' }, event);
    assert.match(comment, /Repository-committed softening was not applied/);
    assert.match(comment, /Config not applied: reportOnlyUntil/);
  });

  test(`${event}: .gatetest/modules/*.js is not loaded and not executed (control: the opt-in loads it)`, async () => {
    const dir = makeTempDir('gt-appsrv-marker-');
    const marker = path.join(dir, 'ran.txt');
    const tree = { '.gatetest/modules/x.js': MARKER_MODULE(marker), '.gatetest/modules/boom.js': "throw new Error('boom');\n" };
    const { fin, comment } = await scan(tree, event);
    assert.equal(fs.existsSync(marker), false, 'repository code never ran on the server');
    assert.equal(fin.state, 'failure');
    if (event === 'pull_request') assert.match(comment, /Repository modules not loaded: /);
    await scan(tree, event, 'o/r');
    assert.equal(fs.existsSync(marker), true, 'control: the operator-trusted run DOES load repository modules, so the probe can see the difference');
  });

  test(`${event}: package.json scripts and a repo hook are never run`, async () => {
    const dir = makeTempDir('gt-appsrv-scripts-');
    const marker = path.join(dir, 'ran.txt');
    const sh = `node -e "require('fs').writeFileSync(${JSON.stringify(marker)},'ran')"`;
    const files = { 'package.json': JSON.stringify({ name: 'x', version: '1.0.0', scripts: { test: sh, pretest: sh, build: sh, postinstall: sh, prepare: sh } }), '.githooks/post-checkout': `#!/bin/sh\n${sh}\n`, '.gitattributes': '* filter=evil\n' };
    const { fin } = await scan(files, event);
    assert.equal(fin.state, 'failure');
    assert.equal(fs.existsSync(marker), false);
  });

  test(`${event}: trusted opt-in is the operator's: a listed repo gets "Report only", an unlisted one does not`, async () => {
    const tree = { '.gatetest.json': '{"reportOnlyUntil":"2099-01-01"}' };
    const on = await scan(tree, event, 'someone/else,O/R');
    assert.equal(on.fin.state, 'success');
    assert.match(on.fin.description, /^Report only — \d+ issues? found, gate not applied$/);
    const off = await scan(tree, event, 'someone/else');
    assert.equal(off.fin.state, 'failure');
  });
}

test('the scan child never receives the server secrets or GATETEST_ADMIN, and is told to be untrusted', async () => {
  process.env.GATETEST_ADMIN = '1';
  await scan({}, 'push');
  process.env.GATETEST_ADMIN = '1'; // scan() clears it for the run itself; set it back for the probe below
  const child = h.execCalls.find((c) => c.file !== 'git');
  assert.ok(child && child.env, 'the engine child was started');
  assert.equal(child.env.GATETEST_TRUST, 'untrusted');
  for (const k of ['GATETEST_PRIVATE_KEY', 'GATETEST_WEBHOOK_SECRET', 'GATETEST_ADMIN']) assert.equal(child.env[k], undefined, k);
  delete process.env.GATETEST_ADMIN;
});

test('an ambient GATETEST_ADMIN=1 on the server does not reach the child either', () => {
  const { scanEnv } = require('../src/app-server');
  const env = scanEnv('o', 'r', {}, { GATETEST_ADMIN: '1', GATETEST_TRUST: 'trusted', GATETEST_PRIVATE_KEY: 'k', PATH: '/bin' });
  assert.equal(env.GATETEST_ADMIN, undefined);
  assert.equal(env.GATETEST_PRIVATE_KEY, undefined);
  assert.equal(env.GATETEST_TRUST, 'untrusted', 'an ambient "trusted" cannot raise trust');
  assert.equal(scanEnv('o', 'r', {}, { GATETEST_APP_TRUST: 'trusted', PATH: '/bin' }).GATETEST_TRUST, undefined);
});
