'use strict';

// A module that THROWS after it already recorded findings used to read as a
// finding list: the gate printed BLOCKED with "why: unknown" and 0 blocking
// (#17804 review, compensation-scope crash). It is a crash: say so, name the
// module and the error, call it NOT CHECKED (Doctrine #1, #6). The gate stays
// BLOCKED: a module that did not finish is not a pass.

const { describe, it } = require('node:test');
const assert = require('node:assert');
const path = require('path');
const { GateTestRunner } = require('../src/core/runner');
const { GateTestConfig } = require('../src/core/config');
const { classifyRootCause } = require('../src/core/root-cause');

describe('module crash is NOT CHECKED, never a cause-less BLOCKED', () => {
  it('runner: a module that records a low-confidence finding and then throws is a crash with the error named', async () => {
    const runner = new GateTestRunner(new GateTestConfig(path.resolve(__dirname, '..')));
    runner.register('crashy', {
      async run(result) {
        result.addCheck('note-before-crash', false, { severity: 'warning', message: 'a finding' });
        throw new TypeError('Cannot read properties of undefined (reading \'length\')');
      },
    });
    const summary = await runner.run(['crashy']);
    assert.strictEqual(summary.gateStatus, 'BLOCKED');
    assert.strictEqual(summary.failedModules[0].crashed, true);
    assert.match(summary.failedModules[0].error, /reading 'length'/);
    const c = classifyRootCause({ results: summary.results, failedModules: summary.failedModules, diffOnly: false, changedFiles: null });
    assert.strictEqual(c.class, 'config-error');
    assert.match(c.why, /crashy — NOT CHECKED, the module crashed: .*reading 'length'/);
    assert.doesNotMatch(c.why, /^unknown/);
  });

  it('control: a module that FINISHES with a blocking finding is not called a crash', async () => {
    const runner = new GateTestRunner(new GateTestConfig(path.resolve(__dirname, '..')));
    runner.register('finder', {
      async run(result) {
        result.addCheck('real-finding', false, { severity: 'error', message: 'broken', file: 'a.js', line: 1 });
      },
    });
    const summary = await runner.run(['finder']);
    assert.strictEqual(summary.gateStatus, 'BLOCKED');
    assert.strictEqual(summary.failedModules[0].crashed, false);
    assert.notStrictEqual(classifyRootCause({ results: summary.results, failedModules: summary.failedModules, diffOnly: false, changedFiles: null }).class, 'config-error');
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
