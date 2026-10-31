'use strict';

// What a THROWING module does to the gate (#17804 review; compensation-scope crash).
//
// Measured on main before this change: runner.js `_runModule` caught the throw
// with `result.fail(err)` and nothing else, and `gateOpen = failed.length === 0
// && ...`: EVERY crashed module closed the gate, advisory or not, and the root
// cause named it only when it had recorded no failed check; a module that threw
// after recording a finding printed "GATE: BLOCKED / why: unknown / 0 blocking".
// There is no module-level "blocking module" set in the runner. The one
// definition of blocking is the check-level `isBlockingCheck`
// (`result.blockingErrorChecks`), so that is what separates the two cases:
//   - a crash with a blocking check already recorded, or with NO checks
//     recorded (nothing shows it was advisory): fail closed, BLOCKED;
//   - a crash whose recorded checks are all non-blocking (warning / info /
//     below-threshold): advisory, reported NOT CHECKED beside the verdict, and
//     the gate stays open on its own.
// Either way the summary says NOT CHECKED, never a green tick.

const { describe, it } = require('node:test');
const assert = require('node:assert');
const path = require('path');
const { EventEmitter } = require('events');
const { GateTestRunner } = require('../src/core/runner');
const { GateTestConfig } = require('../src/core/config');
const { classifyRootCause } = require('../src/core/root-cause');
const { ConsoleReporter } = require('../src/reporters/console-reporter');

const ANSI_RE = /\u001b\[[0-9;]*m/g;
const BOOM = () => new TypeError('Cannot read properties of undefined (reading \'length\')');

function runnerWith(name, run) {
  const runner = new GateTestRunner(new GateTestConfig(path.resolve(__dirname, '..')));
  runner.register(name, { run });
  return runner;
}

function console_(summary) {
  const em = new EventEmitter();
  em.options = {};
  new ConsoleReporter(em);
  const lines = [];
  const orig = console.log;
  console.log = (...a) => lines.push(a.join(' '));
  try { em.emit('suite:end', summary); } finally { console.log = orig; }
  return lines.join('\n').replace(ANSI_RE, '');
}

const why = (summary) => classifyRootCause({ results: summary.results, failedModules: summary.failedModules, diffOnly: false, changedFiles: null });

describe('a crashed BLOCKING module still blocks (fail closed)', () => {
  it('records a blocking finding, then throws: BLOCKED, named NOT CHECKED, error shown', async () => {
    const summary = await runnerWith('crashy', async (result) => {
      result.addCheck('real-finding', false, { severity: 'error', message: 'broken', file: 'a.js', line: 1 });
      throw BOOM();
    }).run(['crashy']);
    assert.strictEqual(summary.gateStatus, 'BLOCKED');
    assert.deepStrictEqual(summary.notCheckedModules, [{ module: 'crashy', error: String(BOOM()), blocking: true }]);
    assert.match(why(summary).why, /crashy — NOT CHECKED, the module crashed: .*reading 'length'/);
    const out = console_(summary);
    assert.match(out, /GATE: BLOCKED/);
    assert.match(out, /NOT CHECKED — crashy crashed \(blocking\): .*reading 'length'/);
  });

  it('records NO checks, then throws: nothing shows it was advisory, so BLOCKED', async () => {
    const summary = await runnerWith('silent', async () => { throw BOOM(); }).run(['silent']);
    assert.strictEqual(summary.gateStatus, 'BLOCKED');
    assert.strictEqual(summary.notCheckedModules[0].blocking, true);
    assert.match(console_(summary), /NOT CHECKED — silent crashed \(blocking\)/);
  });
});

describe('a crashed ADVISORY module warns and does not block by itself', () => {
  it('records only a warning, then throws: gate PASSED, NOT CHECKED shown prominently, never a clean module', async () => {
    const summary = await runnerWith('advisory', async (result) => {
      result.addCheck('note', false, { severity: 'warning', message: 'a warning' });
      throw BOOM();
    }).run(['advisory']);
    assert.strictEqual(summary.gateStatus, 'PASSED');
    assert.deepStrictEqual(summary.notCheckedModules, [{ module: 'advisory', error: String(BOOM()), blocking: false }]);
    assert.strictEqual(summary.failedModules[0].crashed, true);
    assert.strictEqual(summary.failedModules[0].advisory, true);
    const out = console_(summary);
    assert.match(out, /NOT CHECKED — advisory crashed \(advisory, does not block by itself\): .*reading 'length'/);
    assert.match(out, /Failed modules:[\s\S]*NOT CHECKED \(the module crashed, advisory\)/);
  });

  it('control: an advisory crash next to a REAL blocking finding does not hide it, and is not named as the cause', async () => {
    const runner = new GateTestRunner(new GateTestConfig(path.resolve(__dirname, '..')));
    runner.register('advisory', { async run(result) { result.addCheck('note', false, { severity: 'warning', message: 'w' }); throw BOOM(); } });
    runner.register('finder', { async run(result) { result.addCheck('real', false, { severity: 'error', message: 'broken', file: 'a.js', line: 1 }); } });
    const summary = await runner.run(['advisory', 'finder']);
    assert.strictEqual(summary.gateStatus, 'BLOCKED');
    assert.notStrictEqual(why(summary).class, 'config-error');
    assert.match(console_(summary), /NOT CHECKED — advisory crashed \(advisory/);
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
    assert.doesNotMatch(console_(summary), /NOT CHECKED — /);
  });

  it('classifyRootCause: crashed:true wins over a non-empty failedChecks list; advisory:true is not the cause', () => {
    const base = { results: [], diffOnly: false, changedFiles: null };
    const c = classifyRootCause({ ...base, failedModules: [{ module: 'm', error: 'TypeError: boom', failedChecks: [{ name: 'x' }], crashed: true }] });
    assert.strictEqual(c.class, 'config-error');
    assert.match(c.why, /NOT CHECKED, the module crashed: TypeError: boom/);
    const adv = classifyRootCause({ ...base, failedModules: [{ module: 'm', error: 'TypeError: boom', failedChecks: [{ name: 'x' }], crashed: true, advisory: true }] });
    assert.notStrictEqual(adv.class, 'config-error');
  });
});
