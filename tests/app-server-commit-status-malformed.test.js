'use strict';

// commitStatusOf (src/core/commit-status.js) used to read a hand-built or older
// report leniently: numeric strings, a string where a list belongs, `"true"`
// for a boolean, an empty module list or a crashed module behind a PASSED label
// all came out `success`. Now an unreadable or inconsistent report is `error`,
// never a green tick. Each shape runs through the real webhook handler on both
// events; the control is the all-clean report, still green, and a real clean
// engine report (tests/heavy/app-server-untrusted.test.js drives the real engine).

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const h = require('./helpers/app-server-harness');
const { commitStatusOf } = require('../src/core/commit-status');

const R = h.report;
const mut = (f, o) => { const r = R(o); f(r); return r; };
const crash = { module: 'sast', error: 'boom', failedChecks: [], crashed: true };

const BAD = [
  ['summary.checks as numeric strings', mut((r) => { r.summary.checks = { passed: '40', failed: '0', total: '40', infoFindings: '0' }; })],
  ['checks missing', mut((r) => { delete r.summary.checks; })],
  ['skippedNotChecked a string', mut((r) => { r.summary.skippedNotChecked = 'cveFeed'; })],
  ['skippedNotChecked an object', mut((r) => { r.summary.skippedNotChecked = { module: 'cveFeed' }; })],
  ['notChecked a string', mut((r) => { r.summary.notChecked = 'big.js'; })],
  ['notChecked an object', mut((r) => { r.summary.notChecked = { path: 'big.js' }; })],
  ['nothingChecked "true"', mut((r) => { r.summary.nothingChecked = 'true'; })],
  ['budget.deferredCount "3"', mut((r) => { r.summary.budget = { seconds: 30, intended: 10, ran: 7, deferredCount: '3', deferred: [] }; })],
  ['modules [] with PASSED', mut((r) => { r.summary.modules = []; })],
  ['modules total 0 with PASSED', R({ modulesPassed: 0, modulesTotal: 0 }) && mut((r) => { r.summary.modules = { passed: 0, total: 0 }; })],
  ['summary missing with PASSED', mut((r) => { delete r.summary; })],
  ['PASSED with a crashed failure', R({ failures: [crash] })],
  ['older report lacking the fields', { gatetest: { gateStatus: 'PASSED' }, summary: { checks: { passed: 5, failed: 0, total: 5 }, modules: { passed: 1, total: 1 } } }],
  ['failures not a list', mut((r) => { r.failures = 'none'; })],
  ['unknown verdict label', R({ gateStatus: 'GREAT' })],
  ['PASSED with blocking errors counted', mut((r) => { r.summary.checks.blockingErrors = 2; })],
  ['PASSED with a non-crash failed module', R({ failures: [{ module: 'security', error: 'x', failedChecks: [], crashed: false }] })],
  ['PASSED with modules unaccounted for', mut((r) => { r.summary.modules = { passed: 4, total: 10, skipped: 1 }; })],
  ['PASSED with zero checks', mut((r) => { r.summary.checks = { passed: 0, failed: 0, total: 0 }; })],
  ['PASSED where passed + failed does not add up', mut((r) => { r.summary.checks.total = 99; })],
  ['REPORT_ONLY with the same untyped fields', mut((r) => { r.summary.checks.failed = '3'; }, { gateStatus: 'REPORT_ONLY' })],
];

after(() => { const { server } = h.load(); if (server) server.close(); });

test('control: the real-shaped clean report is still green and report-only keeps its words', () => {
  assert.deepEqual(commitStatusOf(R()), { state: 'success', description: 'All clear — 40 checks passed' });
  assert.equal(commitStatusOf(R({ gateStatus: 'REPORT_ONLY', failed: 2 })).description, 'Report only — 2 issues found, gate not applied');
});

for (const event of ['push', 'pull_request']) {
  for (const [name, report] of BAD) {
    test(`${event}: ${name} -> error, never success`, async () => {
      const r = await h.run({ report }, event);
      const fin = h.finalStatus(r);
      assert.ok(fin);
      assert.equal(fin.state, 'error', fin.description);
      assert.match(fin.description, /not a pass/);
    });
  }
}

test('control: real-shaped PASSED with warnings and skipped modules stays green', () => {
  const r = mut((x) => { x.summary.checks = { passed: 72, failed: 4, total: 76, infoFindings: 1, blockingErrors: 0 }; x.summary.modules = { passed: 44, failed: 0, skipped: 2, total: 46 }; });
  assert.equal(commitStatusOf(r).state, 'success');
});

test('commitStatusOf is total: a malformed report never throws and never reads as a pass', () => {
  for (const [, report] of BAD) {
    const out = commitStatusOf(report);
    assert.notEqual(out.state, 'success');
  }
  for (const odd of [[], 'PASSED', 7, { gatetest: 'PASSED' }, { gatetest: {} }, { gatetest: { gateStatus: 5 } }]) assert.equal(commitStatusOf(odd).state, 'error');
});
