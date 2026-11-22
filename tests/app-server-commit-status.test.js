'use strict';

// The standalone App server (src/app-server.js, `npm run app`, shipped in the
// npm package) posts a commit status after every push and pull_request scan.
// Before 2026-11-21 it set `success` from the scan child's EXIT CODE, which is 0
// for PARTIAL, so a budget-cut, not-checked, file-capped, empty or report-less
// scan got a green tick, and a thrown scan left the commit pending forever.
// This drives the real webhook handler (fake GitHub API, fake scan child) over
// the whole table, both event types: green only for the all-passed row (and the
// honest report-only wording), the state AND the description asserted per row.

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const h = require('./helpers/app-server-harness');
const { DESCRIPTION_MAX } = require('../src/core/commit-status');

const R = h.report;
const crash = { module: 'sast', error: 'boom', failedChecks: [], crashed: true };
const realFail = { module: 'security', error: 'x', failedChecks: [{ name: 'secret', file: 'a.js' }], crashed: false };
const budget = (ran, deferred) => ({ seconds: 30, intended: ran + deferred, ran, deferredCount: deferred, deferred: [] });

// [name, scenario, state, description pattern, must it be "not a pass"?]
const TABLE = [
  ['all passed (control)', { report: R() }, 'success', /^All clear — 40 checks passed$/, false],
  ['blocking findings', { report: R({ gateStatus: 'BLOCKED', failed: 2, failures: [realFail] }) }, 'failure', /^2 issues found \(40\/42 checks passed\)$/, false],
  ['module crashed (only)', { report: R({ gateStatus: 'BLOCKED', failures: [crash] }) }, 'error', /Partial: 1 module did not complete \(`sast`\)/, true],
  ['crashed + real failure', { report: R({ gateStatus: 'BLOCKED', failed: 1, failures: [crash, realFail] }) }, 'failure', /1 issue found.*1 module did not complete/, false],
  ['not-checked module (cveFeed offline)', { report: R({ skippedNotChecked: [{ module: 'cveFeed', reason: 'NOT CHECKED: offline' }] }) }, 'error', /Not checked: `cveFeed` — the rest ran/, true],
  ['wall-clock cap', { report: R({ skippedNotChecked: [{ module: 'cveFeed', reason: 'NOT CHECKED: 20 s wall-clock cap' }] }) }, 'error', /Not checked: `cveFeed`/, true],
  ['licensed module required, no key', { report: R({ gateStatus: 'NOT_CHECKED', modulesPassed: 0, modulesTotal: 0 }) }, 'error', /Not checked: not every module ran/, true],
  ['file cap hit', { report: R({ notChecked: [{ path: 'big.js', bytes: 9e6 }] }) }, 'error', /1 file over the size limit not read/, true],
  ['PARTIAL (budget)', { report: R({ gateStatus: 'PARTIAL', budget: budget(6, 4) }) }, 'error', /Partial: 6 of 10 modules ran and none blocked; 4 never started/, true],
  ['NOT_CHECKED (budget)', { report: R({ gateStatus: 'NOT_CHECKED', modulesPassed: 0, modulesTotal: 0, budget: budget(0, 10) }) }, 'error', /Not checked: the 30s budget ran out before any of 10 modules started/, true],
  ['PASSED label but budget deferred', { report: R({ budget: budget(6, 4) }) }, 'error', /Partial: 6 of 10 modules ran/, true],
  ['blocked and cut', { report: R({ gateStatus: 'BLOCKED', failed: 1, failures: [realFail], budget: budget(6, 4) }) }, 'failure', /Partial: 6 of 10 modules ran, and a finding in them blocks/, true],
  ['REPORT_ONLY with findings', { report: R({ gateStatus: 'REPORT_ONLY', failed: 3 }) }, 'success', /^Report only — 3 issues found, gate not applied$/, false],
  ['REPORT_ONLY clean', { report: R({ gateStatus: 'REPORT_ONLY' }) }, 'success', /^Report only — 0 issues found, gate not applied$/, false],
  ['empty tree', { report: R({ nothingChecked: true, modulesPassed: 0 }) }, 'error', /no source file was found to inspect/, true],
  ['no report, empty output (child timed out)', { output: '' }, 'error', /could not complete this scan.*not a pass/, true],
  ['no report, console says PARTIAL', { output: 'GATE: ◐ PARTIAL\nChecks: 3/3' }, 'error', /could not complete this scan.*not a pass/, true],
  ['no report, console says BLOCKED', { output: 'GATE: BLOCKED\nChecks: 1/3' }, 'failure', /^Blocked — the scan report was unreadable/, false],
  ['scan throws', { cloneThrows: true }, 'error', /could not complete this scan.*not a pass/, true],
];

after(() => { const { server } = h.load(); if (server) server.close(); });

for (const event of ['push', 'pull_request']) {
  for (const [name, scenario, state, pattern, notAPass] of TABLE) {
    test(`${event}: ${name} -> ${state}`, async () => {
      const r = await h.run(scenario, event, scenario.cloneThrows ? 4000 : 4000);
      assert.equal(r.statuses[0].state, 'pending', 'the interim status is posted first');
      const fin = h.finalStatus(r);
      assert.ok(fin, 'a final status is always posted, never left pending');
      assert.equal(fin.state, state);
      assert.match(fin.description, pattern);
      assert.ok(fin.description.length <= DESCRIPTION_MAX, `description fits the host limit (${fin.description.length})`);
      if (notAPass) assert.match(fin.description, /not a (full )?pass/, 'an incomplete run says it is not a pass');
      if (state === 'success') assert.doesNotMatch(fin.description, /not a (full )?pass|Not checked|Partial/);
      assert.doesNotMatch(JSON.stringify(r.calls), /x-access-token/, 'no clone credential in anything posted');
    });
  }
}

test('control pair: exactly the all-passed and report-only rows are green', () => {
  assert.deepEqual(TABLE.filter((row) => row[2] === 'success').map((row) => row[0]), ['all passed (control)', 'REPORT_ONLY with findings', 'REPORT_ONLY clean']);
});

test('a partial PR scan never headlines its comment as PASSED', async () => {
  const r = await h.run({ report: R({ gateStatus: 'PARTIAL', budget: budget(6, 4) }) }, 'pull_request');
  const comment = r.calls.find((c) => /\/issues\/7\/comments$/.test(c.path) && c.method === 'POST');
  assert.ok(comment, 'the PR comment is posted');
  assert.doesNotMatch(comment.body.body, /GateTest: PASSED/);
  assert.match(comment.body.body, /GateTest: NOT A PASS/);
  const clean = await h.run({ report: R() }, 'pull_request');
  assert.match(clean.calls.find((c) => /\/issues\/7\/comments$/.test(c.path) && c.method === 'POST').body.body, /GateTest: PASSED/);
});
