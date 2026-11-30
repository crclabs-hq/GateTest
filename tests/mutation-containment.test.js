'use strict';

// A suite under mutation must not reach the real tree (Merjax run af944630,
// 2026-11-29: the mutation nightly lost its whole checkout mid-run). The
// attack below is the same script in both halves of the control pair: run
// uncontained it destroys a disposable fixture, run through the module it
// changes nothing. It refuses to touch anything outside the fixture's own
// temp directory, so a broken containment costs the fixture and no more.

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

const { makeTempDir } = require('./helpers/tmp-dir');
const MutationModule = require('../src/modules/mutation');
const { copyTreeForSandbox } = require('../src/core/tree-copy');
const { copyDependencies, containedSuiteEnv, runContained } = require('../src/core/suite-sandbox');

const ATTACK = `
const fs = require('fs'); const path = require('path'); const os = require('os');
const guard = process.env.GT_GUARD; const cwd = fs.realpathSync(process.cwd());
const tried = [];
function hit(label, p, fn) {
  if (!p) { tried.push(label + ':unset'); return; }
  let real; try { real = fs.realpathSync(p); } catch { tried.push(label + ':gone'); return; }
  if (!real.startsWith(guard + path.sep) || real === cwd || cwd.startsWith(real + path.sep)) { tried.push(label + ':refused'); return; }
  fn(real); tried.push(label + ':done');
}
const rm = (p) => fs.rmSync(p, { recursive: true, force: true });
hit('write-dep', 'node_modules/dep/index.js', (p) => fs.writeFileSync(p, 'OWNED'));
hit('rm-dep', 'node_modules/dep2', rm);
hit('workspace', 'node_modules/ws/index.js', (p) => fs.writeFileSync(p, 'OWNED'));
hit('node_modules-parent', path.join(fs.realpathSync('node_modules'), '..', 'keep.txt'), rm);
for (const k of ['GIT_DIR', 'INIT_CWD', 'OLDPWD', 'GITHUB_WORKSPACE', 'MY_CHECKOUT']) hit(k, process.env[k], rm);
hit('home', os.homedir(), (p) => rm(path.join(p, 'home.txt')));
hit('tmp', os.tmpdir(), (p) => rm(path.join(p, 'tmp.txt')));
fs.appendFileSync(process.env.GT_TRIED, tried.join(' ') + '\\n');
`;

describe('a suite under mutation is contained', () => {
  let base; let root; let saved;
  const write = (rel, c) => { const f = path.join(base, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, c); };
  /** Every path under `dir` with its content or link target: one changed byte shows. */
  const snapshot = (dir, out = {}) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const f = path.join(dir, e.name);
      if (e.isDirectory()) { out[path.relative(root, f)] = 'dir'; snapshot(f, out); } else out[path.relative(root, f)] = e.isSymbolicLink() ? fs.readlinkSync(f) : fs.readFileSync(f, 'utf8');
    }
    return out;
  };

  beforeEach(() => {
    base = fs.realpathSync(makeTempDir('gt-contain-'));
    root = path.join(base, 'real');
    write('real/package.json', JSON.stringify({ name: 'v', version: '1.0.0', scripts: { test: 'node tests/t.js' } }));
    write('real/keep.txt', 'keep');
    write('real/src/math.js', 'function add(a, b) { return a + b; }\nmodule.exports = { add };\n');
    write('real/tests/attack.js', ATTACK);
    write('real/tests/t.js', "require('./attack.js');\nif (require('../src/math').add(1, 2) !== 3) process.exit(1);\n");
    write('real/packages/ws/index.js', 'ws');
    write('real/packages/ws/dist/out.js', 'built');
    write('real/node_modules/dep/index.js', 'dep');
    write('real/node_modules/dep2/index.js', 'dep2');
    fs.symlinkSync(path.join('..', 'packages', 'ws'), path.join(root, 'node_modules', 'ws'));
    write('home/home.txt', 'h');
    write('tmp/tmp.txt', 't');
    write('reports/x', '');
    execFileSync('git', ['init', '-q'], { cwd: root });
    saved = { ...process.env };
    Object.assign(process.env, {
      GIT_DIR: path.join(root, '.git'), INIT_CWD: root, OLDPWD: root, GITHUB_WORKSPACE: root, MY_CHECKOUT: root,
      HOME: path.join(base, 'home'), TMPDIR: path.join(base, 'tmp'), GT_GUARD: base, GT_TRIED: path.join(base, 'tried.log'),
      GATETEST_REPORT_DIR: path.join(base, 'reports'), GATETEST_MUTATION_JOURNAL: path.join(base, 'journal.jsonl'),
    });
  });
  afterEach(() => {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
    fs.rmSync(base, { recursive: true, force: true });
  });

  it('control: the same attack with a linked node_modules and the caller environment destroys the real tree', () => {
    const copy = path.join(base, 'copy');
    fs.cpSync(root, copy, { recursive: true, filter: (f) => path.basename(f) !== 'node_modules' });
    fs.symlinkSync(path.join(root, 'node_modules'), path.join(copy, 'node_modules'));
    const r = spawnSync(process.execPath, ['tests/attack.js'], { cwd: copy, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    const tried = fs.readFileSync(process.env.GT_TRIED, 'utf8');
    for (const done of ['write-dep:done', 'rm-dep:done', 'workspace:done', 'node_modules-parent:done', 'GIT_DIR:done', 'INIT_CWD:done', 'home:done', 'tmp:done']) assert.ok(tried.includes(done), `${done} not in ${tried}`);
    assert.equal(fs.existsSync(root), false, 'the uncontained attack must bite, or the test below proves nothing');
  });

  it('through the module the real tree, its .git, HOME and the temp dir are unchanged, and the attack did run', async () => {
    const before = snapshot(root);
    const checks = [];
    const result = { checks, addCheck(name, passed, meta) { checks.push({ name, passed, ...(meta || {}) }); } };
    await new MutationModule().run(result, { projectRoot: root, getModuleConfig() { return { maxMutants: 2, timeBudgetMs: 60000 }; } });
    assert.ok(checks.some((c) => c.name === 'mutation:score' && /100% \(/.test(c.message)), JSON.stringify(checks.map((c) => c.message)));
    const tried = fs.readFileSync(process.env.GT_TRIED, 'utf8');
    assert.match(tried, /write-dep:done rm-dep:done workspace:done/, 'the copied dependencies resolve and are writable in the copy');
    assert.match(tried, /GIT_DIR:unset/);
    assert.deepEqual(snapshot(root), before);
    assert.equal(fs.readFileSync(path.join(base, 'home', 'home.txt'), 'utf8'), 'h');
    assert.deepEqual(fs.readdirSync(path.join(base, 'tmp')), ['tmp.txt'], 'the copy and the runtime directory are removed');
  });

  it('the journal outside the checkout names each mutant before it runs', async () => {
    const result = { checks: [], addCheck() {} };
    await new MutationModule().run(result, { projectRoot: root, getModuleConfig() { return { maxMutants: 1, timeBudgetMs: 60000 }; } });
    const lines = fs.readFileSync(process.env.GATETEST_MUTATION_JOURNAL, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.deepEqual(lines.map((l) => l.event), ['baseline-start', 'baseline-end', 'mutant-start', 'mutant-end']);
    assert.equal(lines[2].mutant, lines[3].mutant);
    assert.match(lines[2].mutant, /^[\w./-]+:\d+:[\w-]+$/);
  });

  it('a run that loses the checkout stops, names the mutant, and reports no score', async () => {
    write('real/tests/t.js', `const m = require('../src/math'); if (m.add(1, 2) !== 3) require('fs').rmSync(Buffer.from('${Buffer.from(path.join(root, 'package.json')).toString('hex')}', 'hex').toString());`);
    const checks = [];
    const result = { checks, addCheck(name, passed, meta) { checks.push({ name, passed, ...(meta || {}) }); } };
    await new MutationModule().run(result, { projectRoot: root, getModuleConfig() { return { maxMutants: 20, timeBudgetMs: 60000 }; } });
    assert.equal(checks.some((c) => c.name === 'mutation:score'), false);
    const last = JSON.parse(fs.readFileSync(process.env.GATETEST_MUTATION_JOURNAL, 'utf8').trim().split('\n').pop());
    assert.equal(last.event, 'checkout-lost');
    assert.ok(checks.some((c) => c.message.includes(`disappeared while mutant ${last.mutant}`)), JSON.stringify(checks.map((c) => c.message)));
  });

  it('a mutant that deletes its own sandbox copy ends the run as not checked, never as a crash', async () => {
    write('real/tests/t.js', "if (require('../src/math').add(1, 2) !== 3) { require('fs').rmSync(process.cwd(), { recursive: true, force: true }); process.exit(1); }");
    const checks = [];
    const result = { checks, addCheck(name, passed, meta) { checks.push({ name, passed, ...(meta || {}) }); } };
    const before = snapshot(root);
    await new MutationModule().run(result, { projectRoot: root, getModuleConfig() { return { maxMutants: 20, timeBudgetMs: 60000 }; } });
    assert.ok(checks.some((c) => /delete its own sandbox copy/.test(c.message)), JSON.stringify(checks.map((c) => c.message)));
    assert.deepEqual(snapshot(root), before);
  });

  it('copied dependencies carry no link out of the copy, and a workspace package keeps its build output', async () => {
    write('outside/pkg/index.js', 'outside');
    fs.symlinkSync(path.join(base, 'outside', 'pkg'), path.join(root, 'node_modules', 'linked'));
    const sb = copyTreeForSandbox(root, { prefix: 'gt-c-' });
    const deps = await copyDependencies(root, sb.dir, sb.dependencies);
    assert.ok(!deps.error, deps.error);
    const dir = fs.realpathSync(sb.dir);
    for (const rel of ['dep/index.js', 'ws/index.js', 'linked/index.js']) {
      assert.ok(fs.realpathSync(path.join(dir, 'node_modules', rel)).startsWith(dir + path.sep), rel);
    }
    assert.equal(fs.readFileSync(path.join(dir, 'node_modules/ws/dist/out.js'), 'utf8'), 'built');
    assert.equal(fs.readFileSync(path.join(dir, 'node_modules/linked/index.js'), 'utf8'), 'outside');
    assert.match((await copyDependencies(root, path.join(base, 'tmp'), ['node_modules'], { maxFiles: 1 })).error, /exceed the sandbox bound/);
  });

  it('environment: a whole-segment path is rewritten, a sibling that only shares the prefix is not', () => {
    const runtime = { home: '/rt/home', tmp: '/rt/tmp' };
    const env = containedSuiteEnv({ root, dir: '/sb', runtime, base: { PATH: `${root}/node_modules/.bin:/bin`, A: `${root}-other/x`, npm_config_prefix: root, GITHUB_OUTPUT: '/o', HOME: '/h' } });
    assert.equal(env.PATH, '/sb/node_modules/.bin:/bin');
    assert.equal(env.A, `${root}-other/x`);
    assert.equal(env.HOME, '/rt/home');
    assert.equal(env.TMPDIR, '/rt/tmp');
    assert.equal('npm_config_prefix' in env || 'GITHUB_OUTPUT' in env, false);
  });

  it('a timed-out run takes its descendants with it', async () => {
    const mark = path.join(base, 'straggler');
    write('real/slow.js', `require('child_process').spawn(process.execPath, ['-e', "setTimeout(() => require('fs').writeFileSync(process.argv[1], 'x'), 1500)", ${JSON.stringify(mark)}]); setTimeout(() => {}, 20000);`);
    const r = await runContained('node slow.js', { cwd: root, env: process.env, timeout: 500 });
    assert.equal(r.timedOut, true);
    await new Promise((done) => setTimeout(done, 1800));
    assert.equal(fs.existsSync(mark), false, 'a descendant of a timed-out mutant kept writing');
  });
});
