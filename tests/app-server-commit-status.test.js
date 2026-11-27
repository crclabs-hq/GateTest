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

for (const event of ['push', 'pull_request']) {
  test(`${event}: one transient failure of the final status post is retried, so the commit is not left pending`, async () => {
    await h.run({ report: R(), statusFailures: 1 }, event, 8000);
    await new Promise((res) => setTimeout(res, 1800)); // the retry waits 750 ms
    const finals = h.calls.filter((c) => /\/statuses\//.test(c.path) && c.body.state !== 'pending');
    assert.equal(finals.length, 2, 'posted, failed, posted again (one bounded retry)');
    assert.equal(finals[1].body.state, 'success');
  });

  test(`${event}: a status post that keeps failing is tried twice, logged scrubbed, and never throws`, async () => {
    const lines = [];
    const orig = console.error;
    console.error = (...a) => lines.push(a.map(String).join(' '));
    let r;
    try { r = await h.run({ report: R(), statusFailures: 5 }, event, 8000); await new Promise((res) => setTimeout(res, 2000)); } finally { console.error = orig; }
    assert.equal(h.calls.filter((c) => /\/statuses\//.test(c.path) && c.body.state !== 'pending').length, 2, 'bounded: exactly two attempts');
    assert.ok(lines.some((l) => /not accepted \(HTTP 502/.test(l)), 'the failure is logged');
    assert.doesNotMatch(lines.join('\n'), /x-access-token|ghs_HARNESS/);
  });
}

// Doctrine 6 on the status itself: a push has no comment, so an untrusted run that did not run lint and the
// repository's tests says so in the one place it can (derived from the report's deferred list, never hard-coded).
const dfr = (...mods) => mods.map((module) => ({ module, reason: 'hosted: not run', runsIn: 'your own CI' }));
for (const event of ['push', 'pull_request']) {
  test(`${event}: a clean run that did not run lint and tests says so within the limit`, async () => {
    const r = await h.run({ report: R({ deferred: dfr('lint', 'unitTests', 'integrationTests') }) }, event);
    const fin = h.finalStatus(r);
    assert.equal(fin.state, 'success');
    assert.equal(fin.description, 'All clear — 40 checks passed · lint and tests not run on this server');
    assert.ok(fin.description.length <= DESCRIPTION_MAX);
  });
  test(`${event}: a long list says how many, and a failing run keeps its finding count`, async () => {
    const six = await h.run({ report: R({ deferred: dfr('lint', 'unitTests', 'integrationTests', 'e2e', 'mutation', 'chaos') }) }, event);
    assert.equal(h.finalStatus(six).description, 'All clear — 40 checks passed · 6 checks not run on this server');
    const bad = await h.run({ report: R({ gateStatus: 'BLOCKED', failed: 12, failures: [realFail, crash], deferred: dfr('lint', 'unitTests', 'integrationTests', 'e2e', 'mutation', 'chaos') }) }, event);
    const fin = h.finalStatus(bad);
    assert.equal(fin.state, 'failure');
    assert.match(fin.description, /^12 issues found/);
    assert.ok(fin.description.length <= DESCRIPTION_MAX, `${fin.description.length}: ${fin.description}`);
    assert.match(fin.description, /not run/);
  });
  test(`${event}: nothing deferred, or an error state, is unchanged (control)`, async () => {
    assert.equal(h.finalStatus(await h.run({ report: R() }, event)).description, 'All clear — 40 checks passed');
    const err = h.finalStatus(await h.run({ report: R({ gateStatus: 'PARTIAL', budget: budget(6, 4), deferred: dfr('lint') }) }, event));
    assert.equal(err.state, 'error');
    assert.doesNotMatch(err.description, /not run on this server/);
  });
}
