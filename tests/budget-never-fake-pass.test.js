'use strict';
/**
 * A --budget cut is never a pass (move 4 gap).
 *
 * Audited on main 9b42cb60, 2026-10-15: `gatetest --suite quick --budget 0`
 * over a repo whose one file is `return eval(userInput);` printed gluecron:allow-static-scan - comment quoting the audited eval call, not executable code
 *
 *     GATE: PASSED (budget-limited: 47 modules deferred)
 *     Modules:  0/0 passed
 *     ✓ You're good. Nothing is blocking this commit.
 *
 * and exited 0 — zero modules ran. Only --strict turned it into a failure.
 *
 * Control pair, end to end on the same fixture: WITHOUT a budget the eval() gluecron:allow-static-scan — comment, not code
 * blocks (codeQuality, exit 1) — so the fixture really is blocking; WITH
 * `--budget 0` the verdict is NOT_CHECKED, exit 3, and no surface says
 * "PASSED" or "Nothing is blocking". Every assertion marked "red on old
 * code" fails on 9b42cb60.
 */

const { describe, test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { spawnSync } = require('node:child_process');

const { GateTestRunner } = require('../src/core/runner');
const { resolveGateStatus, budgetVerdictSentence } = require('../src/core/gate-status');
const { gateExitCode, NOT_CHECKED_EXIT_CODE, GATE_STATUSES } = require('../src/core/report-schema');
const { scanExitCode } = require('../src/core/json-output');
const { USAGE_EXIT_CODE } = require('../src/core/cli-args');
const { plainSummaryLines } = require('../src/core/plain-summary');
const { ConsoleReporter } = require('../src/reporters/console-reporter');
const { renderBody, gateOutcome } = require('../scripts/post-scan-summary-comment');

const BIN = path.join(__dirname, '..', 'bin', 'gatetest.js');
// eslint-disable-next-line no-control-regex
const ANSI_RE = /\x1b\[[0-9;]*m/g;
const FAKE_PASS_RE = /GATE: PASSED|You're good|Nothing (NEW )?is blocking/;

const fixtures = [];
after(() => { for (const d of fixtures) fs.rmSync(d, { recursive: true, force: true }); });

/** The audited repo: one source file whose only line is a blocking eval(). gluecron:allow-static-scan — comment, not code */
function evalFixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-budget-eval-'));
  fixtures.push(dir);
  fs.mkdirSync(path.join(dir, 'src'));
  fs.writeFileSync(path.join(dir, 'package.json'), '{ "name": "m4fix", "version": "1.0.0" }\n');
  fs.writeFileSync(path.join(dir, 'src', 'index.js'),
    'function run(userInput) {\n  return eval(userInput);\n}\nmodule.exports = { run };\n'); // gluecron:allow-static-scan - fixture string planting eval for the detector test
  return dir;
}

function runCli(args, extraEnv = {}) {
  const env = { ...process.env, GATETEST_NO_TELEMETRY: '1', GATETEST_NO_ARTIFACTS: '1', NO_COLOR: '1', GATETEST_ADMIN: '', ...extraEnv };
  delete env.GATETEST_BUDGET_S;
  const res = spawnSync(process.execPath, [BIN, ...args], { encoding: 'utf8', timeout: 110000, env });
  return { ...res, all: `${res.stdout}\n${res.stderr}`.replace(ANSI_RE, '') };
}

// The in-process runs register their own modules; the end-of-scan summary walks the project root, so it is an empty
// temp dir, never the checkout (untracked worktrees beside it make that walk tens of GB).
const RUN_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-budget-run-'));
fixtures.push(RUN_ROOT);

function makeRunner(options) {
  return new GateTestRunner({ projectRoot: RUN_ROOT }, options);
}
const okModule = (delayMs = 0) => ({
  async run(result) {
    if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
    result.addCheck('ok', true);
  },
});
const blockingModule = (delayMs = 0) => ({
  async run(result) {
    if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
    result.addCheck('eval-usage', false, { severity: 'error', confidence: 1, message: 'eval() usage detected', file: 'src/index.js' }); // gluecron:allow-static-scan — finding message string in a test fixture
  },
});

describe('resolveGateStatus — one decision, every branch', () => {
  test('no budget cut → the verdicts that existed before (control)', () => {
    assert.equal(resolveGateStatus({ gateOpen: true, reportOnly: false, modulesRan: 3, budgetDeferred: 0 }), 'PASSED');
    assert.equal(resolveGateStatus({ gateOpen: false, reportOnly: false, modulesRan: 3, budgetDeferred: 0 }), 'BLOCKED');
    assert.equal(resolveGateStatus({ gateOpen: true, reportOnly: true, modulesRan: 3, budgetDeferred: 0 }), 'REPORT_ONLY');
  });

  test('a budget cut is NOT_CHECKED when nothing ran, PARTIAL when some did — never PASSED', () => {
    assert.equal(resolveGateStatus({ gateOpen: true, reportOnly: false, modulesRan: 0, budgetDeferred: 42 }), 'NOT_CHECKED');
    assert.equal(resolveGateStatus({ gateOpen: true, reportOnly: false, modulesRan: 5, budgetDeferred: 37 }), 'PARTIAL');
  });

  test('a real blocking finding in a module that ran still BLOCKS under a budget', () => {
    assert.equal(resolveGateStatus({ gateOpen: false, reportOnly: false, modulesRan: 5, budgetDeferred: 37 }), 'BLOCKED');
  });

  test('both new values are members of the one enum', () => {
    assert.ok(GATE_STATUSES.includes('PARTIAL'));
    assert.ok(GATE_STATUSES.includes('NOT_CHECKED'));
  });
});

describe('exit codes — one map, NOT_CHECKED is distinct', () => {
  test('PASSED 0, PARTIAL 0, REPORT_ONLY 0, BLOCKED 1, NOT_CHECKED 3, unknown → 1', () => {
    assert.equal(gateExitCode('PASSED'), 0);
    assert.equal(gateExitCode('PARTIAL'), 0);
    assert.equal(gateExitCode('REPORT_ONLY'), 0);
    assert.equal(gateExitCode('BLOCKED'), 1);
    assert.equal(gateExitCode('NOT_CHECKED'), 3);
    assert.equal(NOT_CHECKED_EXIT_CODE, 3);
    assert.equal(gateExitCode('SOMETHING_NEW'), 1, 'an unknown verdict is never a fake pass');
    assert.notEqual(NOT_CHECKED_EXIT_CODE, USAGE_EXIT_CODE);
  });

  test('--strict turns either budget state into a usage failure (2); a real PASSED stays 0 (control)', () => {
    assert.equal(scanExitCode({ gateStatus: 'PARTIAL' }, { strict: true }), USAGE_EXIT_CODE);
    assert.equal(scanExitCode({ gateStatus: 'NOT_CHECKED' }, { strict: true }), USAGE_EXIT_CODE);
    assert.equal(scanExitCode({ gateStatus: 'PASSED' }, { strict: true }), 0);
    assert.equal(scanExitCode({ gateStatus: 'BLOCKED' }, { strict: true }), 1);
    assert.equal(scanExitCode({ gateStatus: 'NOT_CHECKED' }), NOT_CHECKED_EXIT_CODE);
    assert.equal(scanExitCode({ gateStatus: 'PARTIAL' }), 0);
  });
});

describe('runner — the verdict a budget cut produces', () => {
  test('control: the blocking module with no budget BLOCKS; with --budget 0 it is NOT_CHECKED (red on old code: PASSED)', async () => {
    const free = makeRunner({ parallel: false });
    free.register('codeQuality', blockingModule());
    assert.equal((await free.run(['codeQuality'])).gateStatus, 'BLOCKED');

    const cut = makeRunner({ parallel: false, budgetMs: 0 });
    cut.register('codeQuality', blockingModule());
    const summary = await cut.run(['codeQuality']);
    assert.equal(summary.gateStatus, 'NOT_CHECKED');
    assert.deepEqual(summary.budget, { seconds: 0, intended: 1, ran: 0, deferredCount: 1, deferred: ['codeQuality'] });
  });

  test('some modules ran, none blocked, the rest never started → PARTIAL (red on old code: PASSED)', async () => {
    // The first module is dispatched at t≈0, well inside 500ms; it sleeps
    // past the budget, so the second is checked at t≥600ms and deferred.
    const runner = makeRunner({ parallel: false, budgetMs: 500 });
    runner.register('first', okModule(600));
    runner.register('second', okModule());
    const summary = await runner.run(['first', 'second']);
    assert.equal(summary.gateStatus, 'PARTIAL');
    assert.equal(summary.budget.ran, 1);
    assert.deepEqual(summary.budget.deferred, ['second']);
  });

  test('a blocking finding in a module that DID run still BLOCKS a partial run', async () => {
    const runner = makeRunner({ parallel: false, budgetMs: 500 });
    runner.register('first', blockingModule(600));
    runner.register('second', okModule());
    const summary = await runner.run(['first', 'second']);
    assert.equal(summary.gateStatus, 'BLOCKED');
    assert.equal(summary.budgetLimited, true);
  });
});

describe('every surface — no pass wording on a budget cut', () => {
  const notChecked = {
    gateStatus: 'NOT_CHECKED', budgetLimited: true, budgetDeferredCount: 42,
    budget: { seconds: 0, intended: 42, ran: 0, deferredCount: 42, deferred: ['memory'] },
    modules: { total: 0, passed: 0, failed: 0, skipped: 0 },
    checks: { total: 0, passed: 0, failed: 0, errors: 0, blockingErrors: 0, softErrors: 0, warnings: 0 },
    fixes: { total: 0 }, failedModules: [], deferred: [], duration: 3, timestamp: new Date().toISOString(),
  };
  const passed = { ...notChecked, gateStatus: 'PASSED', budgetLimited: false, budgetDeferredCount: 0, budget: null };

  test('the sentence names the cut; other verdicts get none', () => {
    assert.match(budgetVerdictSentence(notChecked), /^◌ Not checked: the 0s budget ran out before any of 42 modules started — nothing was inspected, this is not a pass\.$/);
    assert.equal(budgetVerdictSentence(passed), null);
  });

  test('plain recap: NOT_CHECKED never says "You\'re good"; a real PASSED still does (control)', () => {
    const cut = plainSummaryLines(notChecked, {}, { color: false }).join('\n');
    assert.doesNotMatch(cut, FAKE_PASS_RE);
    assert.match(cut, /Not checked/);
    const ok = plainSummaryLines(passed, {}, { color: false }).join('\n');
    assert.match(ok, /You're good\. Nothing is blocking/);
  });

  test('console banner: NOT_CHECKED is not "GATE: PASSED"; a real PASSED is (control)', () => {
    const capture = (summary) => {
      const runner = new EventEmitter();
      runner.options = {};
      new ConsoleReporter(runner);
      const lines = [];
      const orig = console.log;
      console.log = (...a) => lines.push(a.join(' '));
      try { runner.emit('suite:end', summary); } finally { console.log = orig; }
      return lines.join('\n').replace(ANSI_RE, '');
    };
    const cut = capture(notChecked);
    assert.doesNotMatch(cut, FAKE_PASS_RE);
    assert.match(cut, /GATE: ◌ NOT CHECKED/);
    assert.match(cut, /Modules:\s+0\/0 passed — 42 of 42 never started \(budget 0s\)/);
    assert.match(capture(passed), /GATE: PASSED/);
  });

  test('PR summary comment: a budget cut headlines Partial / Not checked, never Passed; a real pass still does (control)', () => {
    const grade = { grade: 'A', score: 100, errors: 0, warnings: 0, total: 0, passed: 0, findings: [] };
    const render = (summary) => {
      const report = { gatetest: { gateStatus: summary.gateStatus }, summary: { ...summary, enforcing: true } };
      return renderBody({
        grade, runUrl: 'x', overrides: [], deferred: [],
        gate: gateOutcome(report),
        budgetSentence: budgetVerdictSentence(summary),
      });
    };
    // Grade A over a run that inspected nothing: the headline must not borrow the grade's pass.
    const cut = render(notChecked);
    assert.match(cut, /^.*## ◌ GateTest — Not checked/m);
    assert.match(cut, /Not checked: the 0s budget ran out/);
    assert.doesNotMatch(cut, /GateTest — Passed/);
    const partial = render({
      ...notChecked, gateStatus: 'PARTIAL',
      budget: { seconds: 5, intended: 42, ran: 10, deferredCount: 32, deferred: ['memory'] },
      modules: { total: 10, passed: 10, failed: 0, skipped: 0 },
    });
    assert.match(partial, /## ◐ GateTest — Partial/);
    assert.match(partial, /Partial: 10 of 42 modules ran and none blocked/);
    assert.doesNotMatch(partial, /GateTest — Passed/);
    // Control: a real PASSED keeps its pass headline and carries no budget sentence.
    const ok = render(passed);
    assert.match(ok, /## ● GateTest — Passed/);
    assert.doesNotMatch(ok, /never started|Not checked/);
  });
});

describe('CLI end to end — the audited command on the audited repo', () => {
  const dir = evalFixture();

  let controlDoc = null;

  test('control: without --budget the eval() blocks (exit 1) — the fixture is really blocking (green on old code too)', () => { // gluecron:allow-static-scan — test name string
    const res = runCli(['--project', dir, '--module', 'codeQuality', '--format', 'json']);
    controlDoc = JSON.parse(res.stdout);
    assert.equal(res.status, 1, res.stderr);
    assert.equal(controlDoc.gateStatus, 'BLOCKED');
    assert.ok(controlDoc.issues.some((i) => i.blocking && /eval/.test(i.message)), 'the eval() is the blocking finding'); // gluecron:allow-static-scan — assert message string
  });

  test('no budget set → `budget` is present with seconds null and nothing deferred (a complete run says so)', () => {
    assert.ok(controlDoc, 'the control run produced a document');
    assert.equal(controlDoc.budget.seconds, null);
    assert.equal(controlDoc.budget.deferredCount, 0);
    assert.equal(controlDoc.budget.ran, controlDoc.budget.intended);
  });

  test('--budget 0, human output: no pass wording anywhere, exit 3 (red on old code: exit 0 + "GATE: PASSED")', () => {
    const res = runCli(['--project', dir, '--suite', 'quick', '--budget', '0']);
    assert.equal(res.status, NOT_CHECKED_EXIT_CODE, res.all);
    assert.doesNotMatch(res.all, FAKE_PASS_RE);
    assert.match(res.all, /GATE: ◌ NOT CHECKED/);
    assert.match(res.all, /nothing was inspected, this is not a pass/);
  });

  test('--budget 0, JSON: NOT_CHECKED, passed false, exit 3, and the deferred list as data (red on old code)', () => {
    const res = runCli(['--project', dir, '--suite', 'quick', '--budget', '0', '--format', 'json']);
    const doc = JSON.parse(res.stdout);
    assert.equal(res.status, NOT_CHECKED_EXIT_CODE);
    assert.equal(doc.exitCode, NOT_CHECKED_EXIT_CODE);
    assert.equal(doc.gateStatus, 'NOT_CHECKED');
    assert.equal(doc.passed, false);
    assert.equal(doc.budget.ran, 0);
    assert.equal(doc.budget.seconds, 0);
    assert.ok(doc.budget.intended > 0);
    assert.equal(doc.budget.deferred.length, doc.budget.intended, 'every module the run meant to start is named');
    assert.equal(doc.budget.deferredCount, doc.budget.intended);
    assert.ok(doc.budget.deferred.includes('codeQuality'), 'the module that would have blocked is named');
    assert.match(doc.summary, /NOT_CHECKED .* never started \(budget 0s\)$/);
  });
});

// Review finding on PR #6491 (head 386c90ea): an empty tree under --budget 0
// WITHOUT --strict printed "The gate is BLOCKED because --strict was set"
// beside a NOT CHECKED banner and exit 3. Both empty-scan branches read
// "not PASSED" as "BLOCKED under --strict"; before move 4 the only other
// verdict there was a strict BLOCKED, so the old text was true. Control pair:
// the same empty tree and budget, with and without --strict.
describe('empty tree + --budget 0 — the empty-scan line names the real verdict', () => {
  const { GateTestConfig } = require('../src/core/config');
  const STRICT_CLAIM_RE = /because --strict was set|Blocked under --strict/;

  function emptyTree() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-budget-empty-'));
    fixtures.push(dir);
    fs.writeFileSync(path.join(dir, 'README.md'), '# only docs here\n');
    return dir;
  }
  async function emptySummary(options) {
    const runner = new GateTestRunner(new GateTestConfig(emptyTree()), { parallel: false, budgetMs: 0, ...options });
    runner.register('codeQuality', okModule());
    return runner.run(['codeQuality']);
  }
  function consoleText(summary) {
    const runner = new EventEmitter();
    runner.options = {};
    new ConsoleReporter(runner);
    const lines = [];
    const orig = console.log;
    console.log = (...a) => lines.push(a.join(' '));
    try { runner.emit('suite:end', summary); } finally { console.log = orig; }
    return lines.join('\n').replace(ANSI_RE, '');
  }
  const plainText = (summary) => plainSummaryLines(summary, {}, { color: false }).join('\n');

  test('without --strict: NOT_CHECKED, and no surface claims --strict blocked it (red on 386c90ea)', async () => {
    const s = await emptySummary({});
    assert.equal(s.gateStatus, 'NOT_CHECKED');
    assert.equal(s.nothingChecked, true);
    for (const text of [consoleText(s), plainText(s)]) {
      assert.doesNotMatch(text, STRICT_CLAIM_RE);
      assert.doesNotMatch(text, FAKE_PASS_RE);
      assert.match(text, /No source files found under/);
      assert.match(text, /Not checked: the 0s budget ran out/);
    }
  });

  test('with --strict (control): BLOCKED, and both surfaces still say --strict is why', async () => {
    const s = await emptySummary({ strict: true });
    assert.equal(s.gateStatus, 'BLOCKED');
    assert.equal(s.nothingChecked, true);
    assert.match(consoleText(s), /The gate is BLOCKED because --strict was set/);
    assert.match(plainText(s), /because --strict was set/);
  });

  test('PARTIAL on an empty tree gets the budget line too, never the --strict one', () => {
    const s = {
      gateStatus: 'PARTIAL', nothingChecked: true, projectRoot: '/repo', budgetLimited: true, budgetDeferredCount: 1,
      budget: { seconds: 1, intended: 2, ran: 1, deferredCount: 1, deferred: ['b'] },
      modules: { total: 1, passed: 1, failed: 0, skipped: 0 },
      checks: { total: 1, passed: 1, failed: 0, errors: 0, blockingErrors: 0, softErrors: 0, warnings: 0 },
      fixes: { total: 0 }, failedModules: [], deferred: [], duration: 1, timestamp: new Date().toISOString(),
    };
    for (const text of [consoleText(s), plainText(s)]) {
      assert.doesNotMatch(text, STRICT_CLAIM_RE);
      assert.match(text, /Partial: 1 of 2 modules ran/);
    }
  });

  test('BLOCKED on an empty tree for another reason (a module result) never blames --strict', () => {
    const s = {
      gateStatus: 'BLOCKED', nothingChecked: true, emptyScanStrict: false, projectRoot: '/repo',
      modules: { total: 1, passed: 0, failed: 1, skipped: 0 },
      checks: { total: 1, passed: 0, failed: 1, errors: 1, blockingErrors: 1, softErrors: 0, warnings: 0 },
      fixes: { total: 0 }, failedModules: [], deferred: [], duration: 1, timestamp: new Date().toISOString(),
    };
    for (const text of [consoleText(s), plainText(s)]) assert.doesNotMatch(text, STRICT_CLAIM_RE);
  });

  test('CLI control pair on the audited shape: exit 3 without --strict (no --strict claim), exit 1 with it (red on 386c90ea)', () => {
    const dir = emptyTree();
    const loose = runCli(['--project', dir, '--suite', 'quick', '--budget', '0']);
    assert.equal(loose.status, NOT_CHECKED_EXIT_CODE, loose.all);
    assert.match(loose.all, /GATE: ◌ NOT CHECKED/);
    assert.doesNotMatch(loose.all, STRICT_CLAIM_RE);
    const strict = runCli(['--project', dir, '--suite', 'quick', '--budget', '0', '--strict']);
    assert.equal(strict.status, 1, strict.all);
    assert.match(strict.all, /because --strict was set/);
  });
});

// Review finding on PR #6491 (head 37be6efe): with GATETEST_ADMIN=1 the
// runner softened ANY BLOCKED straight to PASSED, budget cut or not.
// `GATETEST_ADMIN=1 gatetest --suite quick --budget 0 --strict` over a
// README-only tree printed "GATE: PASSED (budget-limited: 42 modules
// deferred)" and exited 0 — the defect this PR removes, back by another
// door. Softening opens the gate; it never un-cuts a budget. Control pair:
// the same override with no budget still softens to PASSED.
describe('GATETEST_ADMIN=1 + --budget — softening never un-cuts a budget', () => {
  const { GateTestConfig } = require('../src/core/config');
  const STRICT_HINT_RE = /pass --strict to make an empty scan fail/;

  async function withAdmin(fn) {
    const prev = process.env.GATETEST_ADMIN;
    process.env.GATETEST_ADMIN = '1';
    const origErr = console.error;
    console.error = () => {}; // the softening notice — asserted by tests/admin-override.test.js
    try { return await fn(); } finally {
      console.error = origErr;
      if (prev === undefined) delete process.env.GATETEST_ADMIN; else process.env.GATETEST_ADMIN = prev;
    }
  }
  function readmeOnlyTree() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-budget-admin-'));
    fixtures.push(dir);
    fs.writeFileSync(path.join(dir, 'README.md'), '# only docs here\n');
    return dir;
  }
  function consoleText(summary) {
    const runner = new EventEmitter();
    runner.options = {};
    new ConsoleReporter(runner);
    const lines = [];
    const orig = console.log;
    console.log = (...a) => lines.push(a.join(' '));
    try { runner.emit('suite:end', summary); } finally { console.log = orig; }
    return lines.join('\n').replace(ANSI_RE, '');
  }

  test('control: no budget, a blocking module → softened to PASSED (the override still works)', async () => {
    const s = await withAdmin(async () => {
      const runner = makeRunner({ parallel: false });
      runner.register('codeQuality', blockingModule());
      return runner.run(['codeQuality']);
    });
    assert.equal(s.rawGateStatus, 'BLOCKED');
    assert.equal(s.adminOverride, true);
    assert.equal(s.gateStatus, 'PASSED');
  });

  test('--budget 0 --strict on an empty tree → NOT_CHECKED, not PASSED (red on 37be6efe)', async () => {
    const s = await withAdmin(async () => {
      const runner = new GateTestRunner(new GateTestConfig(readmeOnlyTree()), { parallel: false, budgetMs: 0, strict: true });
      runner.register('codeQuality', okModule());
      return runner.run(['codeQuality']);
    });
    assert.equal(s.rawGateStatus, 'BLOCKED', 'the raw verdict is the --strict empty-scan block');
    assert.equal(s.adminOverride, true);
    assert.equal(s.gateStatus, 'NOT_CHECKED');
    assert.equal(scanExitCode(s, { strict: true }), USAGE_EXIT_CODE);
    const text = consoleText(s);
    assert.doesNotMatch(text, FAKE_PASS_RE);
    assert.doesNotMatch(text, STRICT_HINT_RE);
    assert.match(text, /GATE: ◌ NOT CHECKED/);
  });

  test('a blocking module ran, the rest were cut → PARTIAL, not PASSED (red on 37be6efe)', async () => {
    const s = await withAdmin(async () => {
      const runner = makeRunner({ parallel: false, budgetMs: 500 });
      runner.register('first', blockingModule(600));
      runner.register('second', okModule());
      return runner.run(['first', 'second']);
    });
    assert.equal(s.rawGateStatus, 'BLOCKED');
    assert.equal(s.adminOverride, true);
    assert.equal(s.gateStatus, 'PARTIAL');
    assert.doesNotMatch(consoleText(s), FAKE_PASS_RE);
  });

  test('a softened PASSED on an empty --strict tree never tells you to pass --strict (red on 37be6efe)', async () => {
    const s = await withAdmin(async () => {
      const runner = new GateTestRunner(new GateTestConfig(readmeOnlyTree()), { parallel: false, strict: true });
      runner.register('codeQuality', okModule());
      return runner.run(['codeQuality']);
    });
    assert.equal(s.gateStatus, 'PASSED');
    assert.equal(s.adminOverride, true);
    for (const text of [consoleText(s), plainSummaryLines(s, {}, { color: false }).join('\n')]) {
      assert.doesNotMatch(text, STRICT_HINT_RE);
      assert.match(text, /GATETEST_ADMIN=1 softened a BLOCKED verdict to PASSED/);
    }
  });

  test('CLI, the reviewer\'s exact command: exit 2 and NOT_CHECKED with the override, exit 1 without (control; red on 37be6efe: exit 0, "GATE: PASSED")', () => {
    const dir = readmeOnlyTree();
    const args = ['--project', dir, '--suite', 'quick', '--budget', '0', '--strict'];
    const admin = runCli(args, { GATETEST_ADMIN: '1' });
    assert.equal(admin.status, USAGE_EXIT_CODE, admin.all);
    assert.doesNotMatch(admin.all, FAKE_PASS_RE);
    assert.doesNotMatch(admin.all, STRICT_HINT_RE);
    assert.match(admin.all, /GATE: ◌ NOT CHECKED/);
    const json = runCli([...args, '--format', 'json'], { GATETEST_ADMIN: '1' });
    const doc = JSON.parse(json.stdout);
    assert.equal(doc.gateStatus, 'NOT_CHECKED');
    assert.equal(doc.adminOverride, true);
    assert.equal(doc.passed, false);
    const enforced = runCli(args);
    assert.equal(enforced.status, 1, enforced.all);
  });
});

// ---------------------------------------------------------------------------
// The hosted App (src/app-server.js) posts a GitHub commit status per scan.
// PARTIAL exits 0 by contract (the modules that ran were clean), so `state`
// is `success` — but the description must say what did not run, never
// "All clear" (merge-commit review of this PR, 2026-10-24). Source-level pins:
// the description comes from gate-status.js's one sentence, the log line
// prints the gate label, and the console fallback treats NOT CHECKED as not
// a pass.
// ---------------------------------------------------------------------------
describe('app-server: a budget-cut verdict never posts "All clear"', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'app-server.js'), 'utf8');

  test('both status POSTs take state and description from core/commit-status.js', () => {
    assert.match(src, /require\('\.\/core\/commit-status'\)/, 'imports the one mapping (which reads gate-status.js)');
    const posts = src.match(/result\.commit\.state, result\.commit\.description/g) || [];
    assert.equal(posts.length, 2, 'push and pull_request final status both go through the mapping');
    assert.doesNotMatch(src, /result\.passed|gateExitCode/, 'never the exit code, which is 0 for PARTIAL');
    assert.match(src, /gateStatus: report\.gatetest\.gateStatus,/, 'cloneAndScan carries the gate verdict');
    assert.match(fs.readFileSync(path.join(__dirname, '..', 'src', 'core', 'commit-status.js'), 'utf8'), /require\('\.\/gate-status'\)/);
  });

  test('statusDescription renders the PARTIAL sentence and null for a full verdict', () => {
    const partial = budgetVerdictSentence({ gateStatus: 'PARTIAL', budget: { seconds: 5, intended: 42, ran: 10, deferredCount: 32 } });
    assert.match(partial, /Partial: 10 of 42 modules ran/);
    assert.match(partial, /this is not a pass/);
    assert.doesNotMatch(partial, /All clear/);
    assert.equal(budgetVerdictSentence({ gateStatus: 'PASSED', budget: null }), null);
  });

  test('the log line prints the gate label; a report-less console is never a pass (tests/app-server-commit-status.test.js runs it)', () => {
    assert.match(src, /\$\{gateLabel\(result\)\}/, 'never `passed ? PASSED : BLOCKED` for a PARTIAL run');
    assert.doesNotMatch(src, /passed: !\/BLOCKED\|NOT CHECKED\/\.test\(output\)/, 'the old console-fallback pass is gone');
    assert.doesNotMatch(src, /passed: !output\.includes\('BLOCKED'\)/);
  });
});
