'use strict';
// GT-F.263: a scan killed by SIGTERM / SIGINT used to vanish (no report). A
// kill is now a cut: the report is written with the completed modules as they
// are, the module in flight is NOT CHECKED (interrupted), unreached modules
// are NOT CHECKED, and the exit is 128 + the signal, never 0. A scan stuck in
// SYNCHRONOUS work cannot report (a JS handler needs the event loop) but must
// still die: the supervising parent stops it within the grace period.
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { makeTempDir } = require('./helpers/tmp-dir');
const supervisor = require('../src/core/interrupt-supervisor');

const CLI = path.join(__dirname, '..', 'bin', 'gatetest.js');
const BASE = path.join(__dirname, '..', 'src', 'modules', 'base-module.js');
const MODULE = (body) => `'use strict';
const BaseModule = require(${JSON.stringify(BASE)});
module.exports = class extends BaseModule {
  constructor() { super('x', 'fixture'); }
  async run(result) { ${body} }
};
`;
const MODULES = 'firstDone,slowOne,neverReached';

function fixture(slowBody) {
  const root = makeTempDir('gt-sigterm-');
  fs.mkdirSync(path.join(root, '.gatetest', 'modules'), { recursive: true });
  fs.writeFileSync(path.join(root, 'index.js'), 'module.exports = 1;\n');
  const put = (n, body) => fs.writeFileSync(path.join(root, '.gatetest', 'modules', `${n}.js`), MODULE(body));
  put('firstDone', "result.addCheck('first-ran', true);");
  put('slowOne', slowBody(root));
  put('neverReached', "result.addCheck('never', true);");
  return root;
}
const MARK = (root) => `require('fs').writeFileSync(${JSON.stringify(path.join(root, 'started'))}, String(process.pid));`;
const ASYNC_SLOW = (root) => `${MARK(root)} await new Promise((r) => setTimeout(r, 30000));`;
const SYNC_BUSY = (root) => `${MARK(root)} for (;;) { /* synchronous busy loop */ }`;

/** Run the CLI, send `signal` once the slow module has started, resolve with the outcome and the time from signal to close. */
function runAndKill(root, signal, { json = true, env = {} } = {}) {
  return new Promise((resolve, reject) => {
    const args = [CLI, '--project', root, '--module', MODULES, '--no-artifacts', ...(json ? ['--format', 'json'] : [])];
    const child = spawn(process.execPath, args, { env: { ...process.env, GATETEST_NO_TELEMETRY: '1', ...env } });
    let out = ''; let err = ''; let sentAt = 0;
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    const guard = setTimeout(() => { child.kill('SIGKILL'); reject(new Error(`timed out\n${err}`)); }, 40000);
    const poll = setInterval(() => {
      if (fs.existsSync(path.join(root, 'started'))) { clearInterval(poll); sentAt = Date.now(); child.kill(signal); }
    }, 25);
    child.on('close', (code, sig) => { clearTimeout(guard); clearInterval(poll); resolve({ code, sig, out, err, ms: Date.now() - sentAt }); });
  });
}

describe('a killed scan still reports', () => {
  for (const [signal, code] of [['SIGTERM', 143], ['SIGINT', 130]]) {
    test(`${signal}: JSON written, in-flight module interrupted, rest not checked, exit ${code}`, async () => {
      const dir = fixture(ASYNC_SLOW);
      const { code: exit, out, err } = await runAndKill(dir, signal);
      assert.equal(exit, code, err);
      const doc = JSON.parse(out);
      assert.notEqual(doc.gateStatus, 'PASSED');
      assert.deepEqual(doc.interrupted, { signal, running: ['slowOne'], notStarted: ['neverReached'] });
      // The kill is its own field: the budget fields keep meaning "--budget" only.
      assert.equal(doc.budgetLimited, false);
      assert.equal(doc.budget.deferredCount, 0);
      assert.ok(doc.modules.list.some((m) => m.module === 'firstDone' && m.status === 'passed'), 'completed module reported as is');
      const reasons = Object.fromEntries(doc.deferred.map((d) => [d.module, d.reason]));
      assert.match(reasons.slowOne, /interrupted by \w+ while running/);
      assert.match(reasons.neverReached, /interrupted by \w+ before it started/);
      assert.match(doc.summary, /interrupted by \w+: 1 interrupted while running, 1 never started/);
      assert.doesNotMatch(doc.summary, /budget/);
    });
  }

  test('text mode says interrupted, with separate counts, and never "budget"', async () => {
    const dir = fixture(ASYNC_SLOW);
    const { code, out } = await runAndKill(dir, 'SIGTERM', { json: false });
    assert.equal(code, 143);
    assert.match(out, /interrupted by SIGTERM/);
    assert.match(out, /1 interrupted while running, 1 never started/);
    assert.doesNotMatch(out, /budget/i);
    assert.doesNotMatch(out, /GATE: PASSED/);
  });

  test('CONTROL: the same fixture left alone completes, nothing interrupted, exit 0', () => {
    const dir = fixture(() => "result.addCheck('slow-ran', true);");
    const r = spawnSync(process.execPath, [CLI, '--project', dir, '--module', MODULES, '--format', 'json', '--no-artifacts'],
      { encoding: 'utf8', timeout: 60000, env: { ...process.env, GATETEST_NO_TELEMETRY: '1' } });
    assert.equal(r.status, 0, r.stderr);
    const doc = JSON.parse(r.stdout);
    assert.equal(doc.interrupted, null);
    assert.doesNotMatch(r.stdout, /interrupted by/);
    assert.equal(doc.gateStatus, 'PASSED');
  });
});

describe('a scan stuck in synchronous work still dies on one SIGTERM', () => {
  for (const signal of ['SIGTERM', 'SIGINT']) {
    test(`${signal} ends a busy-loop module within the grace period plus one second, never PASSED`, async () => {
      const dir = fixture(SYNC_BUSY);
      const GRACE = 1000;
      const { code, out, ms } = await runAndKill(dir, signal, { env: { GATETEST_INTERRUPT_GRACE_MS: String(GRACE) } });
      assert.equal(code, signal === 'SIGTERM' ? 143 : 130);
      assert.ok(ms < GRACE + 1000, `took ${ms} ms`);
      assert.doesNotMatch(out, /PASSED/);
    });
  }
});

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

describe('a SIGKILLed supervisor does not orphan the scan', () => {
  for (const [name, body] of [['an event-loop module', ASYNC_SLOW], ['a synchronous busy loop', SYNC_BUSY]]) {
    test(`the scan child is gone within 2 s of SIGKILL on the parent (${name})`, async () => {
      const dir = fixture(body);
      const parent = spawn(process.execPath, [CLI, '--project', dir, '--module', MODULES, '--no-artifacts', '--format', 'json'],
        { env: { ...process.env, GATETEST_NO_TELEMETRY: '1' }, stdio: 'ignore' });
      const started = path.join(dir, 'started');
      const deadline = Date.now() + 30000;
      while (!fs.existsSync(started) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
      await new Promise((r) => setTimeout(r, 50));
      const childPid = Number(fs.readFileSync(started, 'utf8'));
      assert.ok(childPid > 0 && childPid !== parent.pid && alive(childPid), 'the scan runs in its own child process');
      parent.kill('SIGKILL');
      const killedAt = Date.now();
      try {
        while (alive(childPid) && Date.now() - killedAt < 2000) await new Promise((r) => setTimeout(r, 25));
        assert.equal(alive(childPid), false, `child ${childPid} still alive ${Date.now() - killedAt} ms after its parent was SIGKILLed`);
      } finally {
        if (alive(childPid)) process.kill(childPid, 'SIGKILL');
      }
    });
  }
});

describe('interrupt supervisor', () => {
  test('only a scan is supervised: info and subcommand invocations keep the default signal behaviour', () => {
    for (const argv of [[], ['--suite', 'quick'], ['--module', 'security'], ['scan', '--parallel']]) assert.equal(supervisor.isScanInvocation(argv), true, argv.join(' '));
    for (const argv of [['--list'], ['--version'], ['--help'], ['sweep'], ['--suite', 'quick', '--watch'], ['verify-report', 'x.json']]) assert.equal(supervisor.isScanInvocation(argv), false, argv.join(' '));
  });

  test('a signal that arrives before the run exists is applied when it attaches', () => {
    const before = process.listeners('SIGTERM');
    const sup = supervisor.installInterruptHandlers(['--suite', 'quick']);
    const mine = process.listeners('SIGTERM').filter((l) => !before.includes(l));
    const quiet = console.error; console.error = () => {};
    try {
      mine[0]('SIGTERM');
      const seen = [];
      sup.attach({ interrupt: (s) => seen.push(s) });
      assert.deepEqual(seen, ['SIGTERM']);
      assert.equal(sup.exitCode(), 143);
    } finally {
      console.error = quiet;
      for (const l of mine) { process.removeListener('SIGTERM', l); }
      for (const l of process.listeners('SIGINT')) if (!before.includes(l) && l.toString().includes('state.signal')) process.removeListener('SIGINT', l);
    }
  });

  test('CONTROL: a non-scan invocation installs no handler', () => {
    const before = process.listeners('SIGTERM').length;
    const sup = supervisor.installInterruptHandlers(['--list']);
    assert.equal(process.listeners('SIGTERM').length, before);
    assert.equal(sup.exitCode(), null);
  });
});
