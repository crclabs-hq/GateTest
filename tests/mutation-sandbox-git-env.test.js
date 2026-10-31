'use strict';

// GT-F.2 review blocker: the sandbox's git calls and the suite runs must never
// act on the user's REAL repository. A hook (the husky pre-push the
// integrations install) exports GIT_DIR / GIT_WORK_TREE / GIT_INDEX_FILE; a
// git call that inherited them committed the sandbox into the real history.
// The decoy below stands in for the real repo: byte-identical before and after.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const MutationModule = require('../src/modules/mutation');
const { scrubbedSuiteEnv, customerSuiteEnv, sandboxGitEnv } = require('../src/core/suite-env');
const { copyTreeForSandbox, initSandboxIndex, removeTree } = require('../src/core/tree-copy');

const GIT_VARS = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE'];

function decoyRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-decoy-'));
  const git = (...a) => execFileSync('git', a, { cwd: dir, stdio: 'pipe', env: { ...process.env, GIT_DIR: undefined } });
  fs.writeFileSync(path.join(dir, 'real.txt'), 'real history\n');
  git('init', '-q');
  git('add', '-A');
  git('-c', 'user.name=d', '-c', 'user.email=d@d', 'commit', '-q', '-m', 'real commit');
  return dir;
}

/** Every file under the decoy's .git, hashed; a new object, ref or index byte shows. */
function snapshot(dir) {
  const out = {};
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const f = path.join(d, e.name);
      if (e.isDirectory()) walk(f);
      else out[path.relative(dir, f)] = crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
    }
  };
  walk(path.join(dir, '.git'));
  return out;
}

function project() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-mut-env-'));
  const write = (rel, c) => { const f = path.join(root, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, c); };
  write('package.json', JSON.stringify({ name: 'e', version: '1.0.0', scripts: { test: 'node test.js' } }));
  fs.mkdirSync(path.join(root, 'node_modules'));
  write('src/math.js', 'function add(a, b) {\n  return a + b;\n}\nmodule.exports = { add };\n');
  // The suite runs git itself: with a leaked GIT_DIR this would commit to the decoy.
  write('test.js', [
    "const cp = require('child_process');",
    "for (const k of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE']) if (process.env[k]) { console.error('not ok: ' + k + ' leaked'); process.exit(1); }",
    "cp.execFileSync('git', ['add', '-A']);",
    "cp.execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'from the suite']);",
    "if (require('./src/math').add(1, 2) !== 3) process.exit(1);",
  ].join('\n'));
  execFileSync('git', ['init', '-q'], { cwd: root, env: { ...process.env, GIT_DIR: undefined } });
  execFileSync('git', ['add', '-A'], { cwd: root, env: { ...process.env, GIT_DIR: undefined } });
  return root;
}

describe('mutation sandbox never acts on a repository named by GIT_* variables', () => {
  it('scrubbedSuiteEnv strips every GIT_* and GATETEST_* variable; sandboxGitEnv pins to the sandbox', () => {
    const env = scrubbedSuiteEnv({ GIT_DIR: 'x', GIT_ALTERNATE_OBJECT_DIRECTORIES: 'y', GIT_AUTHOR_NAME: 'a', GIT_SSH: 's', GATETEST_X: '1', PATH: '/bin' });
    assert.deepEqual(env, { PATH: '/bin' });
    const g = sandboxGitEnv('/tmp/sb/gt-1', '/tmp/home-x');
    assert.equal(g.HOME, '/tmp/home-x', 'git older than 2.32 ignores GIT_CONFIG_GLOBAL: HOME is the isolation there');
    assert.equal(g.GIT_DIR, path.join('/tmp/sb/gt-1', '.git'));
    assert.equal(g.GIT_WORK_TREE, '/tmp/sb/gt-1');
    assert.equal(g.GIT_CEILING_DIRECTORIES, '/tmp/sb');
  });

  it('control pair: the mutation path strips GIT_AUTHOR_NAME, the customer path keeps it; both strip GIT_DIR', () => {
    const base = { GIT_AUTHOR_NAME: 'ci', GIT_DIR: '/r/.git', PATH: '/bin' };
    assert.deepEqual(customerSuiteEnv(base), { GIT_AUTHOR_NAME: 'ci', PATH: '/bin' });
    assert.deepEqual(scrubbedSuiteEnv(base), { PATH: '/bin' });
  });

  it('a hostile global config in HOME is not read by the sandbox git calls', () => {
    const decoyHome = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-hostile-home-'));
    const marker = path.join(decoyHome, 'ran');
    fs.writeFileSync(path.join(decoyHome, '.gitconfig'), `[core]\n\thooksPath = ${decoyHome}/hooks\n`);
    fs.mkdirSync(path.join(decoyHome, 'hooks'));
    fs.writeFileSync(path.join(decoyHome, 'hooks', 'pre-commit'), `#!/bin/sh\ntouch ${marker}\n`, { mode: 0o755 });
    const root = project();
    const savedHome = process.env.HOME;
    process.env.HOME = decoyHome;
    let sb;
    try {
      sb = copyTreeForSandbox(root, { prefix: 'gt-home-' });
      assert.deepEqual(initSandboxIndex(sb.dir), { ok: true });
      assert.equal(fs.existsSync(marker), false, 'the user global config / hook ran');
    } finally {
      if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome;
      if (sb && sb.dir) removeTree(sb.dir);
      for (const d of [decoyHome, root]) fs.rmSync(d, { recursive: true, force: true });
    }
  });

  for (const vars of [['GIT_DIR'], ['GIT_DIR', 'GIT_WORK_TREE'], ['GIT_INDEX_FILE'], ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE']]) {
    it(`decoy untouched with ${vars.join(' + ')} exported; the sandbox gets its own index`, async () => {
      const decoy = decoyRepo();
      const root = project();
      const saved = Object.fromEntries(GIT_VARS.map((k) => [k, process.env[k]]));
      const reports = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-mut-rep-'));
      const prevReports = process.env.GATETEST_REPORT_DIR;
      process.env.GATETEST_REPORT_DIR = reports;
      const before = snapshot(decoy);
      try {
        if (vars.includes('GIT_DIR')) process.env.GIT_DIR = path.join(decoy, '.git');
        if (vars.includes('GIT_WORK_TREE')) process.env.GIT_WORK_TREE = decoy;
        if (vars.includes('GIT_INDEX_FILE')) process.env.GIT_INDEX_FILE = path.join(decoy, '.git', 'index');
        const checks = [];
        const result = { checks, addCheck(name, passed, meta) { checks.push({ name, passed, ...(meta || {}) }); } };
        await new MutationModule().run(result, { projectRoot: root, getModuleConfig() { return { maxMutants: 1, timeBudgetMs: 60000 }; } });
        assert.ok(checks.some((c) => c.name === 'mutation:score'), JSON.stringify(checks.map((c) => c.message)));
      } finally {
        for (const k of GIT_VARS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
        if (prevReports === undefined) delete process.env.GATETEST_REPORT_DIR; else process.env.GATETEST_REPORT_DIR = prevReports;
      }
      try {
        assert.deepEqual(snapshot(decoy), before, 'the decoy repository changed (HEAD, index, refs or objects)');
      } finally {
        for (const d of [decoy, root, reports]) fs.rmSync(d, { recursive: true, force: true });
      }
    });
  }

  it('positive control: initSandboxIndex under a hostile GIT_DIR builds the index in the sandbox, not the decoy', () => {
    const decoy = decoyRepo();
    const root = project();
    const before = snapshot(decoy);
    const saved = process.env.GIT_DIR;
    process.env.GIT_DIR = path.join(decoy, '.git');
    let sb;
    try {
      sb = copyTreeForSandbox(root, { prefix: 'gt-env-' });
      assert.ok(!sb.error, sb.error);
      assert.deepEqual(initSandboxIndex(sb.dir), { ok: true });
      assert.ok(fs.existsSync(path.join(sb.dir, '.git', 'index')), 'the sandbox has its own index');
      assert.deepEqual(snapshot(decoy), before, 'the decoy changed');
    } finally {
      if (saved === undefined) delete process.env.GIT_DIR; else process.env.GIT_DIR = saved;
      if (sb && sb.dir) removeTree(sb.dir);
      fs.rmSync(decoy, { recursive: true, force: true });
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
