'use strict';

// What a THROWING module does to the gate (#17804 review; compensation-scope crash).
//
// Measured on main before this change: runner.js `_runModule` caught the throw
// with `result.fail(err)` and nothing else, and `gateOpen = failed.length === 0
// && ...`: EVERY crashed module closed the gate, and the root cause named it
// only when it had recorded no failed check; a module that threw after
// recording a finding printed "GATE: BLOCKED / why: unknown / 0 blocking".
//
// Decision (orchestrator, 2026-10-31): every crash still closes the gate. What
// a module recorded before it threw proves nothing about the files it never
// reached, and the runner has no module-level severity definition (only the
// check-level isBlockingCheck), so an "advisory crash" cannot be told apart
// soundly. What is fixed is the LIE: the crash is named as the cause, with the
// error, as "NOT CHECKED, the module crashed", and listed in
// summary.notCheckedModules.
//
// Follow-up: advisory crash handling needs ONE module-level severity
// definition (e.g. a declared maxSeverity in the registry). Until then a crash
// fails closed.

const { describe, it } = require('node:test');
const assert = require('node:assert');
const path = require('path');
const { EventEmitter } = require('events');
const { GateTestRunner } = require('../src/core/runner');
const { GateTestConfig } = require('../src/core/config');
const { classifyRootCause } = require('../src/core/root-cause');
const { ConsoleReporter } = require('../src/reporters/console-reporter');
const { SarifReporter } = require('../src/reporters/sarif-reporter');
const { buildJsonOutput } = require('../src/core/json-output');

const ANSI_RE = /\u001b\[[0-9;]*m/g;
const BOOM = () => new TypeError('Cannot read properties of undefined (reading \'length\')');

function runnerWith(name, run) {
  const runner = new GateTestRunner(new GateTestConfig(path.resolve(__dirname, '..')));
  runner.register(name, { run });
  return runner;
}

function consoleOut(summary) {
  const em = new EventEmitter();
  em.options = {};
  new ConsoleReporter(em);
  const lines = [];
  const orig = console.log;
  console.log = (...a) => lines.push(a.join(' '));
  try { em.emit('suite:end', summary); } finally { console.log = orig; }
  return lines.join('\n').replace(ANSI_RE, '');
}

const cause = (summary) => classifyRootCause({ results: summary.results, failedModules: summary.failedModules, diffOnly: false, changedFiles: null });

function assertCrashBlocks(summary, name) {
  assert.strictEqual(summary.gateStatus, 'BLOCKED');
  assert.deepStrictEqual(summary.notCheckedModules, [{ module: name, error: String(BOOM()) }]);
  assert.strictEqual(summary.failedModules[0].crashed, true);
  const c = cause(summary);
  assert.strictEqual(c.class, 'config-error');
  assert.match(c.why, new RegExp(`${name} — NOT CHECKED, the module crashed: .*reading 'length'`));
  assert.doesNotMatch(c.why, /^unknown/);
  const out = consoleOut(summary);
  assert.match(out, /GATE: BLOCKED/);
  assert.match(out, new RegExp(`NOT CHECKED — ${name} crashed: .*reading 'length'`));
  assert.match(out, /Failed modules:[\s\S]*NOT CHECKED \(the module crashed\)/);
}

describe('every crash blocks, and is named as the cause', () => {
  it('a crash after a BLOCKING check blocks', async () => {
    const summary = await runnerWith('crashy', async (result) => {
      result.addCheck('real-finding', false, { severity: 'error', message: 'broken', file: 'a.js', line: 1 });
      throw BOOM();
    }).run(['crashy']);
    assertCrashBlocks(summary, 'crashy');
  });

  it('a crash with NO checks recorded blocks', async () => {
    assertCrashBlocks(await runnerWith('silent', async () => { throw BOOM(); }).run(['silent']), 'silent');
  });

  it('a crash after only PASSED / INFO checks also blocks, with the crash named as the cause', async () => {
    const summary = await runnerWith('quiet', async (result) => {
      result.addCheck('scanning', true, { severity: 'info', message: 'Scanning 12 files' });
      result.addCheck('note', false, { severity: 'info', message: 'an info note' });
      throw BOOM();
    }).run(['quiet']);
    assertCrashBlocks(summary, 'quiet');
  });

  it('a crash after a WARNING (what used to print "why: unknown" with 0 blocking) blocks and is named', async () => {
    const summary = await runnerWith('warny', async (result) => {
      result.addCheck('note-before-crash', false, { severity: 'warning', message: 'a finding' });
      throw BOOM();
    }).run(['warny']);
    assertCrashBlocks(summary, 'warny');
  });

  it('control: a crash beside a real finding in another module is still the named cause (not a hidden second block)', async () => {
    const runner = new GateTestRunner(new GateTestConfig(path.resolve(__dirname, '..')));
    runner.register('crashy', { async run(result) { result.addCheck('note', false, { severity: 'warning', message: 'w' }); throw BOOM(); } });
    runner.register('finder', { async run(result) { result.addCheck('real', false, { severity: 'error', message: 'broken', file: 'a.js', line: 1 }); } });
    const summary = await runner.run(['crashy', 'finder']);
    assert.strictEqual(summary.gateStatus, 'BLOCKED');
    assert.deepStrictEqual(summary.notCheckedModules.map((m) => m.module), ['crashy']);
    assert.strictEqual(cause(summary).class, 'config-error');
  });
});

describe('control: a module that FINISHES is never called a crash', () => {
  it('a blocking finding without a throw is BLOCKED with no NOT CHECKED line', async () => {
    const summary = await runnerWith('finder', async (result) => {
      result.addCheck('real-finding', false, { severity: 'error', message: 'broken', file: 'a.js', line: 1 });
    }).run(['finder']);
    assert.strictEqual(summary.gateStatus, 'BLOCKED');
    assert.deepStrictEqual(summary.notCheckedModules, []);
    assert.strictEqual(summary.failedModules[0].crashed, false);
    assert.notStrictEqual(cause(summary).class, 'config-error');
    assert.doesNotMatch(consoleOut(summary), /NOT CHECKED — /);
  });

  it('a clean module passes with an empty notCheckedModules', async () => {
    const summary = await runnerWith('clean', async (result) => { result.addCheck('ok', true, { severity: 'info', message: 'fine' }); }).run(['clean']);
    assert.strictEqual(summary.gateStatus, 'PASSED');
    assert.deepStrictEqual(summary.notCheckedModules, []);
  });

  it('classifyRootCause: crashed:true wins over a non-empty failedChecks list', () => {
    const c = classifyRootCause({
      results: [], diffOnly: false, changedFiles: null,
      failedModules: [{ module: 'm', error: 'TypeError: boom', failedChecks: [{ name: 'x' }], crashed: true }],
    });
    assert.strictEqual(c.class, 'config-error');
    assert.match(c.why, /NOT CHECKED, the module crashed: TypeError: boom/);
  });
});

describe('--json and SARIF say the module crashed', () => {
  async function crashWithFinding() {
    const runner = new GateTestRunner(new GateTestConfig(path.resolve(__dirname, '..')));
    runner.register('crashy', { async run(result) { result.addCheck('real', false, { severity: 'error', message: 'found before the crash', file: 'a.js', line: 1 }); throw BOOM(); } });
    runner.register('fine', { async run(result) { result.addCheck('ok', true, { severity: 'info', message: 'fine' }); } });
    return runner.run(['crashy', 'fine']);
  }

  it('JSON: notCheckedModules, a crashed flag on the module (status stays "failed"), partial findings, and the headline names both', async () => {
    const out = buildJsonOutput(await crashWithFinding(), { projectRoot: process.cwd(), suite: 'standard', exitCode: 1 });
    assert.deepStrictEqual(out.notCheckedModules, [{ module: 'crashy', error: String(BOOM()) }]);
    const crashy = out.modules.list.find((m) => m.module === 'crashy');
    const fine = out.modules.list.find((m) => m.module === 'fine');
    assert.strictEqual(crashy.status, 'failed');
    assert.strictEqual(crashy.crashed, true);
    assert.strictEqual(crashy.notChecked, true);
    assert.strictEqual(fine.crashed, false);
    const found = out.issues.find((i) => i.message === 'found before the crash');
    assert.ok(found, 'the finding recorded before the crash is still reported');
    assert.strictEqual(found.partial, true);
    assert.match(out.summary, /1 error/);
    assert.match(out.summary, /NOT CHECKED: crashy crashed \(findings from it are partial\)/);
  });

  it('JSON control: no crash means an empty notCheckedModules and partial:false', async () => {
    const runner = new GateTestRunner(new GateTestConfig(path.resolve(__dirname, '..')));
    runner.register('finder', { async run(result) { result.addCheck('real', false, { severity: 'error', message: 'broken', file: 'a.js', line: 1 }); } });
    const out = buildJsonOutput(await runner.run(['finder']), { projectRoot: process.cwd(), suite: 'standard', exitCode: 1 });
    assert.deepStrictEqual(out.notCheckedModules, []);
    assert.ok(out.issues.every((i) => i.partial === false));
    assert.doesNotMatch(out.summary, /NOT CHECKED/);
  });

  it('SARIF: one toolExecutionNotification per crash, and the invocation is not successful', async () => {
    const summary = await crashWithFinding();
    const reporter = new SarifReporter({ on() {}, projectRoot: process.cwd() }, { projectRoot: process.cwd() });
    const inv = reporter._buildSarif(summary).runs[0].invocations[0];
    assert.strictEqual(inv.executionSuccessful, false);
    assert.strictEqual(inv.toolExecutionNotifications.length, 1);
    assert.strictEqual(inv.toolExecutionNotifications[0].level, 'error');
    assert.match(inv.toolExecutionNotifications[0].message.text, /NOT CHECKED — the crashy module crashed: .*reading 'length'/);
    assert.strictEqual(inv.toolExecutionNotifications[0].properties.module, 'crashy');
  });

  it('SARIF control: no crash, no notifications', async () => {
    const runner = new GateTestRunner(new GateTestConfig(path.resolve(__dirname, '..')));
    runner.register('fine', { async run(result) { result.addCheck('ok', true, { severity: 'info', message: 'fine' }); } });
    const reporter = new SarifReporter({ on() {}, projectRoot: process.cwd() }, { projectRoot: process.cwd() });
    assert.deepStrictEqual(reporter._buildSarif(await runner.run(['fine'])).runs[0].invocations[0].toolExecutionNotifications, []);
  });
});
