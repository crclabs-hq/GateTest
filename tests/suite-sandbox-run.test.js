'use strict';

// A suite under mutation ends when the scan ends, however the scan ends, and a
// value is rewritten only where it really names the tree (review of PR 10917).
// POSIX process groups: on Windows the tree is killed by taskkill, not tested here.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const { makeTempDir } = require('./helpers/tmp-dir');
const { rewritePath, containedSuiteEnv, runContained, killContained } = require('../src/core/suite-sandbox');

const ROOT = path.join(__dirname, '..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
async function until(what, fn, ms = 15000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(40)) if (fn()) return;
  assert.fail(`never happened: ${what}`);
}

describe('rewritePath: only where the value names the tree', () => {
  const posix = (v, o) => rewritePath(v, '/app', '/tmp/sb', { win: false, ...o });
  for (const [from, to] of [
    ['/app', '/tmp/sb'], ['/app/', '/tmp/sb/'], ['/app/src/x.js', '/tmp/sb/src/x.js'],
    ['/app/node_modules/.bin:/usr/bin:/app', '/tmp/sb/node_modules/.bin:/usr/bin:/tmp/sb'], [':/app/bin', ':/tmp/sb/bin'],
    ['--require /app/hook.js --cwd /app -v', '--require /tmp/sb/hook.js --cwd /tmp/sb -v'], ['--root=/app', '--root=/tmp/sb'],
    ['{"root":"/app","x":\'/app/y\'}', '{"root":"/tmp/sb","x":\'/tmp/sb/y\'}'], ['/app,/app/b;/app', '/tmp/sb,/tmp/sb/b;/tmp/sb'],
    ['file:///app/x.db', 'file:///tmp/sb/x.db'], ['file:/app/x.db', 'file:/tmp/sb/x.db'], ['file://localhost/app?mode=ro', 'file://localhost/tmp/sb?mode=ro'],
  ]) it(`rewrites ${from}`, () => assert.equal(posix(from), to));
  for (const same of [
    'postgres://u:p@db:5432/app', 'https://example.com/app', 'https://example.com/app/x', 'https://h/?next=/app', 'http://h:80/app:/app',
    '/opt/app/bin', '/mnt/app/data', '/app+old', '/app-old/x', '/app.bak', '/application', '/app_2', '/app old', './app', '~/app',
    'data:/app', 'host:/app/x', 'user@host:/app', '-I/app/include', 'file:///opt/app/x',
  ]) it(`leaves ${same}`, () => assert.equal(posix(same), same));
  it('a root that is the filesystem root rewrites nothing', () => assert.equal(rewritePath('/a:/b', '/', '/sb', { win: false }), '/a:/b'));
  it('Windows: drive paths in any case, `;` lists, file URLs; not a sibling, not a UNC tail', () => {
    const win = (v, from = 'C:\\app') => rewritePath(v, from, 'D:\\sb', { win: true });
    if (process.platform !== 'win32') assert.equal(win('c:\\APP\\x;C:\\app'), 'D:\\sb\\x;D:\\sb');
    assert.equal(win('file:///C:/app/x', 'C:/app'), 'file:///D:\\sb/x');
    for (const v of ['C:\\app2', 'D:\\C:\\app', '\\\\srv\\C:\\app', 'C:\\app+old']) assert.equal(win(v), v);
  });
  it('a variable that is a URL by name is a route, not the tree, unless it says file:', () => {
    const env = containedSuiteEnv({ root: '/app', dir: '/sb', runtime: { home: '/h', tmp: '/t' }, base: { PUBLIC_URL: '/app', API_ROUTE: '/app/v1', DATABASE_URL: 'file:/app/dev.db', APP_DIR: '/app', CURL_HOME: '/app' } });
    assert.deepEqual([env.PUBLIC_URL, env.API_ROUTE, env.DATABASE_URL, env.APP_DIR, env.CURL_HOME], ['/app', '/app/v1', 'file:/sb/dev.db', '/sb', '/sb']);
  });
});

describe('runContained is bounded and never turns a lost run into a pass', { skip: process.platform === 'win32' && 'POSIX process groups' }, () => {
  function makeRunEnv(t) {
    const dir = fs.realpathSync(makeTempDir('gt-run-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const put = (name, body) => { fs.writeFileSync(path.join(dir, name), body); return path.join(dir, name); };
    const run = (command, timeout = 10000) => runContained(command, { cwd: dir, env: process.env, timeout });
    /** A child in its own session, holding this suite's stdout; its pid is written before anything else happens. */
    const escapee = (after) => put('esc.js', `const c = require('child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)'], { detached: true, stdio: ['ignore', 'inherit', 'inherit'] }); require('fs').writeFileSync('esc.pid', String(c.pid)); ${after}`);
    const endEscapee = () => { const pid = Number(fs.readFileSync(path.join(dir, 'esc.pid'), 'utf8')); assert.ok(alive(pid), 'control: it left the group and outlived the run'); process.kill(pid, 'SIGKILL'); };
    return { dir, put, run, escapee, endEscapee };
  }

  describe('bounded runs', { concurrency: 2 }, () => {
    it('control: exit code, output and a non-zero exit come through', async (t) => {
      const { run } = makeRunEnv(t);
      const [ok, fail7, big] = await Promise.all([
        run('echo hi; echo err >&2'),
        run('exit 7'),
        run(`node -e "process.stdout.write('x'.repeat(3e6))"`),
      ]);
      assert.deepEqual([ok.exitCode, ok.timedOut, ok.stdout, ok.stderr], [0, false, 'hi\n', 'err\n']);
      assert.equal(fail7.exitCode, 7);
      assert.deepEqual([big.exitCode, big.stdout.length], [0, 3e6]);
    });
    it('a timeout with a detached child on stdout returns within the drain bound, timed out', async (t) => {
      const { run, escapee, endEscapee } = makeRunEnv(t);
      const t0 = Date.now();
      const r = await run(`node ${escapee('setTimeout(() => {}, 20000);')}`, 1200);
      const ms = Date.now() - t0;
      endEscapee();
      assert.ok(ms < 3500, `took ${ms} ms`);
      assert.equal(r.timedOut, true);
      assert.notEqual(r.exitCode, 0);
    });
    it('a suite that passes but leaves a detached child on stdout returns its own exit code, bounded', async (t) => {
      const { run, escapee, endEscapee } = makeRunEnv(t);
      const t0 = Date.now();
      const r = await run(`node ${escapee('c.unref(); process.exit(0);')}`);
      const ms = Date.now() - t0;
      endEscapee();
      assert.ok(ms < 4000, `took ${ms} ms`);
      assert.deepEqual([r.exitCode, r.timedOut], [0, false]);
    });
    it('a suite whose leader is killed is not a pass, whatever it would have exited', async (t) => {
      const { run } = makeRunEnv(t);
      const [r, ctrl] = await Promise.all([run('kill -9 $PPID; exit 0'), run('exit 7')]);
      assert.notEqual(r.exitCode, 0);
      assert.equal(r.spawnError, 'ENOREPORT', 'nor a result: the mutation module counts it as inconclusive, not as a kill');
      assert.equal(ctrl.spawnError, null, 'control: a suite that failed is a result');
    });
    it('a command that cannot start is not a pass', async (t) => {
      const { dir } = makeRunEnv(t);
      const r = await runContained('true', { cwd: path.join(dir, 'gone'), env: process.env, timeout: 5000 });
      assert.notEqual(r.exitCode, 0);
      assert.ok(r.spawnError);
    });
  });

  // Runs sequentially after concurrent runs above so no other in-flight group is registered.
  it('a finished run holds no group: nothing is signalled after it', async (t) => {
    const { run } = makeRunEnv(t);
    await run('true');
    const real = process.kill;
    const sent = [];
    process.kill = (...a) => { sent.push(a); return real(...a); };
    try { killContained(); } finally { process.kill = real; }
    assert.deepEqual(sent, []);
  });
  it('a straggler in the group of a finished suite is gone', async (t) => {
    const { dir, put, run } = makeRunEnv(t);
    const f = put('s.js', "const c = require('child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)'], { stdio: 'ignore' }); require('fs').writeFileSync('s.pid', String(c.pid)); c.unref();");
    assert.equal((await run(`node ${f}`)).exitCode, 0);
    const pid = Number(fs.readFileSync(path.join(dir, 's.pid'), 'utf8'));
    await until('straggler gone', () => !alive(pid), 3000);
  });
});

describe('the suite in flight ends with the scan', { skip: process.platform === 'win32' && 'POSIX process groups', concurrency: 2 }, () => {
  function makeFixture(t) {
    const base = fs.realpathSync(makeTempDir('gt-end-'));
    const root = path.join(base, 'real');
    const write = (rel, c) => { const f = path.join(base, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, c); };
    const pids = () => (fs.existsSync(path.join(base, 'pids')) ? fs.readFileSync(path.join(base, 'pids'), 'utf8').trim().split('\n').map(Number) : []);
    fs.mkdirSync(path.join(base, 'tmp'));
    write('real/package.json', JSON.stringify({ name: 'v', version: '1.0.0', scripts: { test: 'node t.js' } }));
    write('real/src/m.js', 'module.exports = (a, b) => a + b;\n');
    write('real/node_modules/x.txt', '');
    // The suite and a child of its own: both pids must be gone.
    write('real/t.js', "const fs = require('fs'); const c = require('child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' }); fs.appendFileSync(process.env.PIDS, process.pid + '\\n' + c.pid + '\\n'); setInterval(() => fs.mkdirSync(__dirname + '/again', { recursive: true }), 1); setTimeout(() => {}, 60000);"); // a suite still alive puts its removed sandbox back
    write('drive.js', `
const M = require(${JSON.stringify(path.join(ROOT, 'src/modules/mutation.js'))});
const fs = require('fs'); const how = process.argv[2];
const ready = () => fs.existsSync(process.env.PIDS) && fs.readFileSync(process.env.PIDS, 'utf8').trim().split('\\n').length === 2;
const checks = [];
const cfg = { projectRoot: ${JSON.stringify(root)}, getModuleConfig: () => ({}) };
if (how === 'limit') cfg._moduleTimeoutMs = 2500;
const run = new M().run({ checks, addCheck: (n, p, m) => checks.push(m.message) }, cfg);
if (how === 'limit') run.then(() => { fs.writeFileSync(process.env.PIDS + '.done', checks.join('\\n')); setInterval(() => {}, 1000); });
const t = setInterval(() => { if (!ready()) return; clearInterval(t); if (how === 'exit') process.exit(3); if (how === 'throw') throw new Error('uncaught'); }, 20);
`);
    t.after(() => {
      for (const p of pids()) if (alive(p)) process.kill(p, 'SIGKILL');
      fs.rmSync(base, { recursive: true, force: true });
    });
    const start = (args, env = {}) => {
      const child = spawn(process.execPath, args, { cwd: ROOT, stdio: 'ignore', env: { ...process.env, TMPDIR: path.join(base, 'tmp'), PIDS: path.join(base, 'pids'), GATETEST_NO_TELEMETRY: '1', ...env } });
      child.ended = new Promise((r) => child.on('exit', (code, signal) => r({ code, signal })));
      return child;
    };
    const started = () => until('the suite and its child started', () => pids().length === 2);
    const gone = () => until('the suite and its child are gone', () => !pids().some(alive), 5000);
    const left = () => fs.readdirSync(path.join(base, 'tmp')).filter((n) => n.startsWith('gt-mut'));
    return { base, root, write, pids, start, started, gone, left };
  }

  for (const [how, signal, want] of [['exit', null, { code: 3, signal: null }], ['throw', null, { code: 1, signal: null }], ['SIGTERM', 'SIGTERM', { code: 143, signal: null }], ['SIGHUP', 'SIGHUP', { code: 129, signal: null }], ['SIGINT', 'SIGINT', { code: 130, signal: null }]]) {
    it(`${how}: the suite is dead and its sandbox removed`, async (t) => {
      const f = makeFixture(t);
      const child = f.start([path.join(f.base, 'drive.js'), how]);
      await f.started();
      if (signal) child.kill(signal);
      assert.deepEqual(await child.ended, want);
      await f.gone();
      assert.deepEqual(f.left(), []);
    });
  }
  it('SIGKILL of the scan, which no handler sees: the suite is dead', async (t) => {
    const f = makeFixture(t);
    const child = f.start([path.join(f.base, 'drive.js'), 'none']);
    await f.started();
    child.kill('SIGKILL');
    await child.ended;
    await f.gone();
  });
  it('the module limit: the suite is dead and the sandbox removed while the scan process lives on', async (t) => {
    const f = makeFixture(t);
    const child = f.start([path.join(f.base, 'drive.js'), 'limit']);
    try {
      await f.started();
      await until('the module returned', () => fs.existsSync(path.join(f.base, 'pids.done')));
      await f.gone();
      assert.equal(child.exitCode, null, 'control: the scan process is still running');
      assert.match(fs.readFileSync(path.join(f.base, 'pids.done'), 'utf8'), /Interrupted during the baseline/);
      assert.deepEqual(f.left(), []);
    } finally { child.kill('SIGKILL'); await child.ended; }
  });
  it('the CLI: the runner\'s own module timeout, and SIGHUP to the supervising process', async (t) => {
    const f = makeFixture(t);
    const cli = [path.join(ROOT, 'bin/gatetest.js'), '--module', 'mutation', '--project', f.root, '--no-artifacts'];
    const limited = f.start(cli, { GATETEST_HEAVY_MODULE_TIMEOUT_MS: '3000' });
    await until('the suite started', () => f.pids().length === 2);
    assert.notEqual((await limited.ended).code, 0, 'a timed-out module is not a pass');
    await f.gone();
    fs.rmSync(path.join(f.base, 'pids'));
    const hung = f.start(cli);
    await f.started();
    hung.kill('SIGHUP');
    await hung.ended;
    await f.gone();
  });
  it('a suite that fails only in the copy is not checked, and the reason names the sandbox HOME', async (t) => {
    const f = makeFixture(t);
    f.write('real/t.js', "require('fs').readFileSync(require('path').join(require('os').homedir(), 'only-in-the-real-home'));");
    const M = require('../src/modules/mutation');
    const checks = [];
    await new M().run({ checks, addCheck: (name, passed, m) => checks.push(m.message) }, { projectRoot: f.root, getModuleConfig: () => ({}) });
    assert.ok(checks.some((m) => /does not pass in the sandbox copy/.test(m) && /with a HOME and temp directory of its own: one that reads files from the real HOME fails in the copy/.test(m)), checks.join('\n'));
  });
});
