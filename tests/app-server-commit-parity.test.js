'use strict';

// Two mappings of "a finished scan -> commit state" exist because src/ cannot
// import website/: the hosted path (website/app/lib/gate-verdict.js
// commitStateOf, from a hosted scan result) and the standalone App server
// (src/core/commit-status.js, from the engine's JSON report). Both sit on
// src/core/gate-status.js; this feeds both the SAME run, written once in each
// shape, and fails the day they disagree. The website helper is loaded from
// this test only.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { commitStatusOf } = require('../src/core/commit-status');
const { report } = require('./helpers/app-server-harness');
const lib = (f) => path.resolve(__dirname, '..', 'website', 'app', 'lib', f);
const { computeGateVerdict, commitStateOf } = require(lib('gate-verdict.js'));

const ok = { name: 'lint', status: 'passed', checks: 3, issues: 0, duration: 5, details: [] };
const hosted = (o = {}) => ({ status: 'complete', engine: 'cli', totalIssues: 0, duration: 100, modules: [ok], engineMeta: { gateStatus: 'PASSED', deferred: [], budget: null }, ...o });
const cutBudget = { seconds: 30, intended: 80, ran: 64, deferredCount: 16, deferred: [] };
const finding = { module: 'security', rule: 'secret', severity: 'error', blocking: true, inDiff: true, file: 'src/a.js', line: 2, message: 'hard-coded secret' };
const blockedModule = { name: 'security', status: 'failed', checks: 3, issues: 1, duration: 5, details: [] };
const realFail = { module: 'security', error: 'x', failedChecks: [], crashed: false };

// [name, hosted scan result, engine report]
const TABLE = [
  ['clean', hosted(), report()],
  ['blocked', hosted({ totalIssues: 1, modules: [blockedModule], findings: [finding], engineMeta: { gateStatus: 'BLOCKED', deferred: [], budget: null } }), report({ gateStatus: 'BLOCKED', failed: 1, failures: [realFail] })],
  ['budget cut, nothing blocking', hosted({ engineMeta: { gateStatus: 'PARTIAL', deferred: [], budget: cutBudget } }), report({ gateStatus: 'PARTIAL', modulesTotal: 80, budget: cutBudget })],
  ['budget cut, nothing ran', hosted({ engineMeta: { gateStatus: 'NOT_CHECKED', deferred: [], budget: { ...cutBudget, ran: 0, deferredCount: 80 } } }), report({ gateStatus: 'NOT_CHECKED', modulesTotal: 0, budget: { ...cutBudget, ran: 0, deferredCount: 80 } })],
  ['budget cut, with a blocker', hosted({ totalIssues: 1, modules: [blockedModule], findings: [finding], engineMeta: { gateStatus: 'BLOCKED', deferred: [], budget: cutBudget } }), report({ gateStatus: 'BLOCKED', failed: 1, failures: [realFail], budget: cutBudget })],
  ['cut but labelled PASSED', hosted({ engineMeta: { gateStatus: 'PASSED', deferred: [], budget: cutBudget } }), report({ budget: cutBudget })],
  ['a module crashed, nothing else', hosted({ modules: [ok, { name: 'sast', status: 'skipped', crashed: 'boom', checks: 0, issues: 0, duration: 1, details: [] }], findings: [], findingSummary: { total: 0 }, engineMeta: { gateStatus: 'BLOCKED', deferred: [], budget: null } }), report({ gateStatus: 'BLOCKED', modulesTotal: 2, failures: [{ module: 'sast', error: 'boom', failedChecks: [], crashed: true }] })],
];

describe('hosted commitStateOf and the App server agree on the same run', () => {
  for (const [name, scan, rep] of TABLE) {
    it(name, () => {
      const hostedState = commitStateOf(scan, computeGateVerdict(scan, 'strict'));
      assert.equal(commitStatusOf(rep).state, hostedState);
    });
  }
  it('the table covers every state (control: it is not all one answer)', () => {
    const states = new Set(TABLE.map(([, scan]) => commitStateOf(scan, computeGateVerdict(scan, 'strict'))));
    assert.deepEqual([...states].sort(), ['error', 'failure', 'success']);
  });
});
