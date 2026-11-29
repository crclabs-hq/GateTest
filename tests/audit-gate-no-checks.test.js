'use strict';

/**
 * AUDIT-1 B and C (2026-11-11): the gate must not say PASSED when it should not.
 *
 * B. A module that adds zero checks was recorded `passed`, and a module the
 *    incremental list skipped was recorded `passed` too.
 * C. A licensed module that did not run for lack of an entitlement read as a
 *    bare PASSED in the full, nuclear and standard suites (only `--module
 *    noSlop` and `--suite no-slop` said NOT CHECKED).
 *
 * Everything runs through the real runner on temp repositories.
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { makeTempDir } = require('./helpers/tmp-dir');
const { GateTestRunner } = require('../src/core/runner');
const { GateTestConfig } = require('../src/core/config');
const { scanExitCode } = require('../src/core/json-output');
const { licensedNotRunSentence, presentedGateStatus } = require('../src/core/gate-status');
const { FIRST_PARTY_OWNER } = require('../src/core/admin-override');
const FP = require('../src/core/licensed-modules');
const { notCheckedVerdict, noChecksVerdict } = require('../src/core/not-checked');

function repo(config) {
  const root = makeTempDir('gt-audit1bc-');
  fs.writeFileSync(path.join(root, 'package.json'), '{"name":"x","version":"1.0.0"}\n');
  fs.mkdirSync(path.join(root, 'src'));
  fs.writeFileSync(path.join(root, 'src', 'a.js'), 'module.exports = 1;\n');
  if (config) fs.writeFileSync(path.join(root, '.gatetest.json'), JSON.stringify(config));
  return root;
}

async function run(root, modules, options = {}, config) {
  const cfg = new GateTestConfig(root);
  if (config) cfg.config = { ...cfg.config, ...config };
  const runner = new GateTestRunner(cfg, { ...options });
  for (const [name, mod] of Object.entries(modules)) runner.register(name, mod);
  const summary = await runner.run(Object.keys(modules));
  return { summary, byName: Object.fromEntries(runner.results.map((r) => [r.module, r])) };
}

const stub = { async run() { /* records nothing at all */ } };
const worker = { async run(result) { result.addCheck('w:clean', true, { message: 'looked, clean' }); } };
const na = { async run(result) { result.addCheck('n:none', true, { severity: 'info', notApplicable: true, message: 'nothing to inspect' }); } };

let prevKey;
before(() => { prevKey = process.env.GATETEST_API_KEY; delete process.env.GATETEST_API_KEY; });
after(() => { if (prevKey !== undefined) process.env.GATETEST_API_KEY = prevKey; });

describe('AUDIT-1 B: zero checks is not a pass', () => {
  it('a stub module that records nothing is skipped as "produced no checks", counted not-checked, never passed', async () => {
    const { summary, byName } = await run(repo(), { stub, worker });
    assert.equal(byName.stub.status, 'skipped');
    assert.match(byName.stub.error, /produced no checks/);
    assert.equal(byName.stub.toJSON().skipKind, 'not_checked');
    assert.equal(summary.modules.skipped, 1);
    assert.equal(summary.modules.passed, 1);
  });

  it('control: a module that records one clean check passed; a module that says not-applicable keeps its own reason', async () => {
    const { byName } = await run(repo(), { worker, na });
    assert.equal(byName.worker.status, 'passed');
    assert.equal(byName.na.status, 'skipped');
    assert.match(byName.na.error, /not applicable: nothing to inspect/);
  });

  it('a run made only of zero-check modules is nothingChecked (never "You\'re good")', async () => {
    const { summary } = await run(repo(), { stub });
    assert.equal(summary.nothingChecked, true);
  });

  it('the definition: no checks is a verdict, one check is not', () => {
    assert.equal(noChecksVerdict([]).kind, 'not_checked');
    assert.equal(noChecksVerdict([{ passed: true, severity: 'info' }]), null);
    assert.equal(notCheckedVerdict([]), null, 'the marked-check reader is unchanged');
  });

  it('a module the incremental skip list names is skipped, not passed; one that is not named still runs', async () => {
    const root = repo();
    const { byName } = await run(root, { deadCode: worker, other: worker }, { incrementalFiles: new Set([path.join(root, 'src', 'a.js')]) }, {
      incremental: { skipList: ['deadCode'], alwaysRunList: [] },
    });
    assert.equal(byName.deadCode.status, 'skipped');
    assert.match(byName.deadCode.error, /skipped in incremental mode/);
    assert.equal(byName.other.status, 'passed');
  });
});

describe('AUDIT-1 C: a licensed module that did not run is not a bare PASSED', () => {
  // `noSlop` is the registry's licensed module; the stub stands in for its body.
  const noSlop = { async run(result) { result.addCheck('s:clean', true, { message: 'no slop' }); } };

  it('full-style run without an entitlement: PASSED, exit 0 even under --strict, the module is listed as not checked', async () => {
    const { summary, byName } = await run(repo(), { worker, noSlop }, { suite: 'full' });
    assert.equal(byName.noSlop.status, 'skipped');
    assert.equal(summary.gateStatus, 'PASSED');
    assert.equal(scanExitCode(summary), 0);
    assert.equal(scanExitCode(summary, { strict: true }), 0, 'a licence gap never turns a clean run red');
    assert.equal(summary.licenseNotChecked, undefined);
    assert.equal(summary.licensedNotRun[0].module, 'noSlop');
    const line = licensedNotRunSentence(summary);
    assert.match(line, /noSlop/);
    assert.match(line, /needs a GateTest key/);
    assert.equal(presentedGateStatus(summary), 'PASSED');
  });

  it('control: a customer config naming the first-party owner is NOT an entitlement (Phase 1)', async () => {
    const { summary, byName } = await run(repo({ owner: FIRST_PARTY_OWNER }), { worker, noSlop }, { suite: 'full' });
    assert.notEqual(byName.noSlop.status, 'passed');
    assert.ok(summary.licensedNotRun, 'the licensed module is reported as not run');
  });

  it('control: with the entitlement (our own first-party grant) the module runs and the gate is PASSED', async (t) => {
    FP.grantFirstParty();
    t.after(() => FP._revokeFirstParty());
    const root = repo({ owner: FIRST_PARTY_OWNER });
    const { summary, byName } = await run(root, { worker, noSlop }, { suite: 'full' });
    assert.equal(byName.noSlop.status, 'passed');
    assert.equal(summary.gateStatus, 'PASSED');
    assert.equal(summary.licensedNotRun, undefined);
  });

  it('control: a HOSTED run (the platform chose the suite; its tier entitlement is reported elsewhere) is unchanged', async () => {
    const { summary } = await run(repo(), { worker, noSlop }, { suite: 'full', hosted: true });
    assert.equal(summary.gateStatus, 'PASSED');
    assert.equal(summary.licensedNotRun, undefined);
  });

  it('control: a run with no licensed module in it is PASSED as before', async () => {
    const { summary } = await run(repo(), { worker }, { suite: 'full' });
    assert.equal(summary.gateStatus, 'PASSED');
  });

  it('control: the module asked for by name or by its own suite stays NOT_CHECKED (exit 3)', async () => {
    const { summary } = await run(repo(), { noSlop }, { suite: 'no-slop' });
    assert.equal(summary.gateStatus, 'NOT_CHECKED');
    assert.equal(scanExitCode(summary), 3);
  });

  it('a real blocking finding elsewhere still BLOCKS (a licence gap never hides it)', async () => {
    const blocker = { async run(result) { result.addCheck('b:bad', false, { severity: 'error', message: 'bad', confidence: 1 }); } };
    const { summary } = await run(repo(), { blocker, noSlop }, { suite: 'full' });
    assert.equal(summary.gateStatus, 'BLOCKED');
  });
});
