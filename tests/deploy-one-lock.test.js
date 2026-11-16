// =============================================================================
// One deploy lock for every path that runs deploy-on-box.sh
// =============================================================================
// 2026-11-02 21:58Z: a human's `DEPLOY_RECOVER=1 bash deploy-on-box.sh` and the
// pull-deploy timer started `next build` together; the timer's run died with
// "Another next build process is already running" and left a false failure in
// /api/platform-status. pull-deploy.sh serialised itself; deploy-on-box.sh,
// run directly, took no lock. It now takes the same file (PULL_DEPLOY_LOCK),
// unless pull-deploy.sh already holds it on fd 200 (the nested path).
//
// The script's own lock block is cut out and run for real. macOS has no flock;
// a python fcntl shim stands in for it there (same -n / -w semantics), so the
// tests run on a dev machine. Where the real flock exists it is used.
// =============================================================================

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const DEPLOY = fs.readFileSync(path.join(ROOT, 'scripts', 'deploy', 'deploy-on-box.sh'), 'utf8').replace(/\r\n/g, '\n');
const PULL = fs.readFileSync(path.join(ROOT, 'scripts', 'deploy', 'pull-deploy.sh'), 'utf8').replace(/\r\n/g, '\n');
const START = DEPLOY.indexOf('# --- The deploy lock.');
const END_MARK = 'acquire_deploy_lock\n';
const END = DEPLOY.indexOf(END_MARK, START);
assert.ok(START > 0 && END > START, 'deploy-on-box.sh must carry its deploy lock block');
const BLOCK = DEPLOY.slice(START, END + END_MARK.length);

const has = (cmd) => spawnSync('bash', ['-c', `command -v ${cmd}`], { encoding: 'utf8' }).status === 0;
const HAVE_BASH = has('bash');
const SHIM = `#!/usr/bin/env python3
import fcntl, sys, time
a = sys.argv[1:]; wait = None; nb = False
while a and a[0].startswith('-'):
    o = a.pop(0)
    if o == '-n': nb = True
    elif o == '-w': wait = float(a.pop(0))
fd = int(a[0]); end = time.time() + (wait or 0)
while True:
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB); sys.exit(0)
    except OSError:
        if nb or time.time() >= end: sys.exit(1)
        time.sleep(0.05)
`;

function setup() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-onelock-'));
  const bin = path.join(tmp, 'bin');
  fs.mkdirSync(bin);
  let PATH = process.env.PATH;
  if (!has('flock')) {
    fs.writeFileSync(path.join(bin, 'flock'), SHIM, { mode: 0o755 });
    PATH = `${bin}${path.delimiter}${PATH}`;
  }
  return { tmp, env: { ...process.env, PATH, PULL_DEPLOY_LOCK: path.join(tmp, 'deploy.lock'), DEPLOY_LOCK_WAIT: '0' } };
}
const HAVE = HAVE_BASH && (has('flock') || has('python3'));
const SKIP = !HAVE && 'needs bash and flock (or python3 for the shim)';
// The lock block, then a marker line, then whatever the caller appends.
const script = (tail) => `set -euo pipefail\n${BLOCK}\necho BUILD-RAN\n${tail}\n`;
const run = (env, tail = '', input) => spawnSync('bash', input ? ['-s'] : ['-c', script(tail)], { input: input && script(tail), env, encoding: 'utf8' });
const clean = (t) => fs.rmSync(t, { recursive: true, force: true });

test('control: an uncontended run takes the lock and proceeds', { skip: SKIP }, () => {
  const { tmp, env } = setup();
  try {
    const r = run(env);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /lock: acquired/);
    assert.match(r.stdout, /BUILD-RAN/);
  } finally { clean(tmp); }
});

test('two concurrent runs: one builds, the other is busy (exit 18) and never reaches the build', { skip: SKIP }, async () => {
  const { tmp, env } = setup();
  try {
    const first = spawn('bash', ['-c', script('exec sleep 4')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    first.stdout.on('data', (d) => { out += d; });
    await new Promise((res) => { const t = setInterval(() => { if (/BUILD-RAN/.test(out)) { clearInterval(t); res(); } }, 50); });
    const second = run(env);
    assert.equal(second.status, 18, second.stdout + second.stderr);
    assert.match(second.stderr, /busy: another deploy is running \(pid \d+\)/);
    assert.doesNotMatch(second.stdout, /BUILD-RAN/, 'the loser must not reach the build');
    assert.notEqual(second.status, 1, 'busy is never reported as a build failure');
    first.kill();
  } finally { clean(tmp); }
});

test('a waiting second run proceeds once the holder finishes (bounded wait, not a refusal)', { skip: SKIP }, async () => {
  const { tmp, env } = setup();
  try {
    const first = spawn('bash', ['-c', script('exec sleep 1')], { env, stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    first.stdout.on('data', (d) => { out += d; });
    await new Promise((res) => { const t = setInterval(() => { if (/BUILD-RAN/.test(out)) { clearInterval(t); res(); } }, 50); });
    const second = run({ ...env, DEPLOY_LOCK_WAIT: '20' });
    assert.equal(second.status, 0, second.stdout + second.stderr);
    assert.match(second.stdout, /BUILD-RAN/);
  } finally { clean(tmp); }
});

test('nested: pull-deploy holds fd 200, the piped deploy-on-box takes nothing and does not deadlock', { skip: SKIP }, () => {
  const { tmp, env } = setup();
  try {
    const outer = `exec 200>"${env.PULL_DEPLOY_LOCK}"; flock -n 200 || exit 9; export PULL_DEPLOY_LOCK_HELD="${env.PULL_DEPLOY_LOCK}"; bash -s`;
    const r = spawnSync('bash', ['-c', outer], { input: script(''), env, encoding: 'utf8', timeout: 20000 });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /held by the calling pull-deploy run/);
    assert.match(r.stdout, /BUILD-RAN/);
    // an older pull-deploy exports no marker: the inode of fd 200 answers (Linux /dev/fd)
    const probe = spawnSync('bash', ['-c', `exec 200>"${env.PULL_DEPLOY_LOCK}"; [ /dev/fd/200 -ef "${env.PULL_DEPLOY_LOCK}" ]`], { env });
    if (probe.status === 0) {
      const old = spawnSync('bash', ['-c', outer.replace(/export PULL_DEPLOY_LOCK_HELD="[^"]*"; /, '')], { input: script(''), env, encoding: 'utf8', timeout: 20000 });
      assert.equal(old.status, 0, old.stdout + old.stderr);
      assert.match(old.stdout, /held by the calling pull-deploy run/);
    }
  } finally { clean(tmp); }
});

test('while pull-deploy holds the lock, a direct run is busy (the manual recovery cannot collide with the timer)', { skip: SKIP }, async () => {
  const { tmp, env } = setup();
  try {
    const holder = spawn('bash', ['-c', `exec 200>"${env.PULL_DEPLOY_LOCK}"; flock -n 200; echo $$ > "${env.PULL_DEPLOY_LOCK}.pid"; echo HELD; exec sleep 5`], { env, stdio: ['ignore', 'pipe', 'ignore'] });
    await new Promise((res) => holder.stdout.once('data', res));
    const r = run(env);
    assert.equal(r.status, 18, r.stdout + r.stderr);
    assert.match(r.stderr, new RegExp(`pid ${holder.pid}\\b`));
    holder.kill();
  } finally { clean(tmp); }
});

test('a stale lock is no permanent block: the holder dies and the next run takes the lock', { skip: SKIP }, async () => {
  const { tmp, env } = setup();
  try {
    const holder = spawn('bash', ['-c', `exec 200>"${env.PULL_DEPLOY_LOCK}"; flock -n 200; echo $$ > "${env.PULL_DEPLOY_LOCK}.pid"; echo HELD; exec sleep 30`], { env, stdio: ['ignore', 'pipe', 'ignore'] });
    await new Promise((res) => holder.stdout.once('data', res));
    assert.equal(run(env).status, 18, 'control: while the holder lives the lock is held');
    await new Promise((res) => { holder.once('exit', res); holder.kill('SIGKILL'); });
    assert.ok(fs.existsSync(`${env.PULL_DEPLOY_LOCK}.pid`), 'the dead holder left its lock and pid files behind');
    const r = run(env);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /BUILD-RAN/);
  } finally { clean(tmp); }
});

test('no flock: says NOT CHECKED and proceeds instead of pretending to lock', { skip: !HAVE_BASH && 'bash not available' }, () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-onelock-'));
  try {
    // PATH holds only bash's own directory: no flock anywhere.
    const only = fs.mkdtempSync(path.join(tmp, 'p-'));
    for (const n of ['mkdir', 'dirname', 'head', 'cat']) { try { fs.symlinkSync(spawnSync('bash', ['-c', `command -v ${n}`], { encoding: 'utf8' }).stdout.trim(), path.join(only, n)); } catch { /* absent tool */ } }
    const r = spawnSync('/bin/bash', ['-c', script('')], { env: { PATH: only, PULL_DEPLOY_LOCK: path.join(tmp, 'l') }, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stderr, /lock: NOT CHECKED - flock is not installed/);
    assert.match(r.stdout, /BUILD-RAN/);
  } finally { clean(tmp); }
});

test('wiring: pull-deploy keeps the lock on fd 200 for the whole run and pipes deploy-on-box.sh from it; both default to one file', () => {
  assert.match(PULL, /exec 200>"\$LOCK_FILE"\nif ! flock -n 200; then/);
  assert.match(PULL, /bash -s -- /);
  assert.match(PULL, /export PULL_DEPLOY_LOCK_HELD="\$LOCK_FILE"/);
  const dflt = '/var/lock/gatetest-pull-deploy.lock';
  assert.ok(PULL.includes(`PULL_DEPLOY_LOCK:-${dflt}`) && DEPLOY.includes(`PULL_DEPLOY_LOCK:-${dflt}`), 'one default lock path in both scripts');
  assert.match(DEPLOY, /\n#   18  busy:/, 'exit 18 is documented in the header');
});
