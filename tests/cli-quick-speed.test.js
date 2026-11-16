'use strict';

/**
 * Onboarding PR 11, cli-quick-speed (docs/onboarding-audit/05-synthesis.md
 * §7). Measured on 2026-10-08 (01-measure.md §1.6): `--suite quick` on a
 * 3-file, one-commit repository took 16.6 s of engine time, 15.2 s of it in
 * fakeFixDetector, prSize and prQuality spawning git for a parent commit
 * that does not exist — and each then PASSED. The pre-scan line said
 * "~0.5-1.6 s". The run's "8 fixable issues" counted every warning.
 *
 * Three contracts, each with its control:
 *   1. History checks with no history are not run and are reported as not
 *      checked (src/core/git-history.js); with history they run.
 *   2. "Fixable" is a finding whose own module attached a fixer
 *      (src/core/fixable.js); a model closure on every finding is not one.
 *   3. The ETA is the median of this repository's measured runs, or "not
 *      measured" (src/core/scan-eta.js); never a typed table.
 */

const { describe, it } = require('node:test');
const { makeTempDir } = require('./helpers/tmp-dir');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const { GateTestRunner } = require('../src/core/runner');
const { GateTestConfig } = require('../src/core/config');
const { buildJsonOutput } = require('../src/core/json-output');
const { historyDepth, historyGate } = require('../src/core/git-history');
const { HISTORY_CHECKS, HISTORY_MODULES, NEEDS_HISTORY, historyCheckList } = require('../src/core/history-checks');
const { countFixable, hasFixer, MODEL_FIXER } = require('../src/core/fixable');
const { injectAutoFixes } = require('../src/core/ai-fix-engine');
const scanEta = require('../src/core/scan-eta');
const scanHistory = require('../src/core/scan-history');
const { ModuleRegistry } = require('../src/core/registry');

// A live-key shape built at runtime so no secret-shaped literal sits in this file.
const FIXTURE_KEY = ['sk', 'live', 'x'.repeat(24)].join('_');

function git(dir, ...args) {
  return execFileSync('git', ['-c', 'user.email=fx@example.test', '-c', 'user.name=fx', '-c', 'commit.gpgsign=false', ...args], {
    cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
  });
}

/**
 * The fixture from 01-measure.md §1.6: a live-key string, a lone console.log
 * (its module attaches a fixer), a multi-line console.log( (no fixer: a
 * deleted first line would leave its arguments behind), no .gitignore (its
 * module attaches a fixer), no lockfile and no ESLint config (no fixer).
 */
function makeRepo(commits) {
  const dir = makeTempDir('gt-quick-speed-');
  fs.mkdirSync(path.join(dir, 'src'));
  fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"fx","version":"1.0.0","main":"src/index.js"}\n');
  fs.writeFileSync(path.join(dir, 'src', 'index.js'), `const key = "${FIXTURE_KEY}";\nfunction run() { return 1; }\nconsole.log(run());\nmodule.exports = { key };\n`);
  fs.writeFileSync(path.join(dir, 'src', 'multi.js'), 'function run() { return 1; }\nconsole.log(\n  run()\n);\nmodule.exports = { run };\n');
  if (commits === 0) return dir;
  git(dir, 'init', '-q', '.');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'feat: first commit of the fixture');
  for (let i = 2; i <= commits; i++) {
    fs.writeFileSync(path.join(dir, 'README.md'), `# fx ${i}\n`);
    git(dir, 'add', '-A');
    git(dir, 'commit', '-qm', `docs: readme revision ${i}`);
  }
  return dir;
}

/** A runner over the real registered modules, with the history modules' run() counted. */
function runnerFor(dir, names, options = {}) {
  const config = new GateTestConfig(dir);
  const runner = new GateTestRunner(config, { projectRoot: dir, ...options });
  const registry = new ModuleRegistry();
  registry.loadBuiltIn();
  const calls = [];
  for (const name of names) {
    const mod = registry.get(name);
    if (HISTORY_MODULES.includes(name)) {
      const real = mod.run.bind(mod);
      mod.run = (...a) => { calls.push(name); return real(...a); };
    }
    runner.register(name, mod);
  }
  return { runner, calls };
}

const FAST = ['codeQuality', 'secrets'];

describe('history checks: one probe decides, not checked is printed', () => {
  it('a one-commit repository: the three are not run and are reported as not checked', async () => {
    const dir = makeRepo(1);
    assert.equal(historyDepth(dir), 1);
    const { runner, calls } = runnerFor(dir, [...FAST, ...HISTORY_MODULES]);
    const summary = await runner.run([...FAST, ...HISTORY_MODULES]);

    assert.deepEqual(calls, [], 'no history module may run without history');
    assert.deepEqual(summary.results.map((r) => r.module).sort(), [...FAST].sort());
    const notChecked = summary.deferred.filter((d) => d.kind === NEEDS_HISTORY);
    assert.deepEqual(notChecked.map((d) => d.module).sort(), [...HISTORY_MODULES].sort());
    for (const d of notChecked) {
      assert.match(d.reason, /^needs git history( or an uncommitted change)?: HEAD has no parent commit/);
      assert.match(d.runsIn, /at least two commits/);
    }
  });

  it('control: with two commits all three run and nothing is deferred for history', async () => {
    const dir = makeRepo(2);
    assert.equal(historyDepth(dir), 2);
    const { runner, calls } = runnerFor(dir, [...FAST, ...HISTORY_MODULES]);
    const summary = await runner.run([...FAST, ...HISTORY_MODULES]);
    assert.deepEqual([...calls].sort(), [...HISTORY_MODULES].sort());
    assert.equal(summary.deferred.filter((d) => d.kind === NEEDS_HISTORY).length, 0);
  });

  it('no repository or no commit: depth 0, worded as such', async () => {
    const dir = makeRepo(0);
    assert.equal(historyDepth(dir), 0);
    const gate = historyGate({ moduleNames: HISTORY_MODULES, projectRoot: dir });
    assert.deepEqual(gate.run, []);
    assert.match(gate.notChecked[0].reason, /no commit is reachable/);
  });

  it('the probe runs once per run, and never when no history check is in it', () => {
    let probes = 0;
    const probe = () => { probes += 1; return 1; };
    historyGate({ moduleNames: ['lint', 'secrets'], projectRoot: '.', probe });
    assert.equal(probes, 0);
    historyGate({ moduleNames: ['lint', ...HISTORY_MODULES], projectRoot: '.', probe });
    assert.equal(probes, 1);
  });

  it('an injected diff needs no history (prSize, fakeFixDetector); commit subjects still do (prQuality)', () => {
    const gate = historyGate({
      moduleNames: HISTORY_MODULES,
      projectRoot: '.',
      runnerOptions: { diff: 'diff --git a/x b/x\n' },
      probe: () => 1,
    });
    assert.deepEqual([...gate.run].sort(), ['fakeFixDetector', 'prSize']);
    assert.deepEqual(gate.notChecked.map((d) => d.module), ['prQuality']);
  });

  it('every history check is a registered module, and the website sentence names each', () => {
    const registry = new ModuleRegistry();
    registry.loadBuiltIn();
    for (const m of HISTORY_MODULES) assert.ok(registry.get(m), `${m} is not a registered module`);
    assert.equal(historyCheckList(), 'fake-fix detection, PR size and PR quality');
    assert.equal(historyCheckList((c) => c.readsUncommitted), 'fake-fix detection and PR size');
    assert.equal(historyCheckList((c) => !c.readsUncommitted), 'PR quality');
  });
});

/**
 * Review of PR #6493 (2026-10-16). fakeFixDetector and prSize read the
 * staged diff, then the working-tree diff, before any history
 * (fake-fix-detector.js `_getDiff`, pr-size.js fallbackCommands); neither
 * needs a parent commit for those. The first gate skipped them on every
 * one-commit repository, so a staged `try {...} catch {}` that gcom/main
 * blocked passed. prQuality reads commit subjects only and still needs
 * history.
 */
const UNCOMMITTED_READERS = HISTORY_CHECKS.filter((c) => c.readsUncommitted).map((c) => c.module);
const COMMIT_ONLY = HISTORY_CHECKS.filter((c) => !c.readsUncommitted).map((c) => c.module);

/** A one-commit repository, then (optionally) a staged edit that swallows the error. */
function makeFakeFixRepo({ stage }) {
  const dir = makeTempDir('gt-quick-fakefix-');
  fs.mkdirSync(path.join(dir, 'src'));
  fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"fx","version":"1.0.0","main":"src/index.js"}\n');
  fs.writeFileSync(path.join(dir, 'src', 'index.js'), 'function run(input) {\n  return JSON.parse(input);\n}\nmodule.exports = { run };\n');
  git(dir, 'init', '-q', '.');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'feat: parse the input');
  if (stage) {
    fs.writeFileSync(path.join(dir, 'src', 'index.js'), 'function run(input) {\n  try {\n    return JSON.parse(input);\n  } catch {}\n}\nmodule.exports = { run };\n');
    git(dir, 'add', '-A');
  }
  return dir;
}

describe('history checks that read uncommitted changes run on them without history', () => {
  it('the readers are fakeFixDetector and prSize; prQuality reads commit subjects only', () => {
    assert.deepEqual([...UNCOMMITTED_READERS].sort(), ['fakeFixDetector', 'prSize']);
    assert.deepEqual(COMMIT_ONLY, ['prQuality']);
  });

  it('a one-commit repository with a staged empty catch: fakeFixDetector runs and blocks it', async () => {
    const dir = makeFakeFixRepo({ stage: true });
    assert.equal(historyDepth(dir), 1);
    const { runner, calls } = runnerFor(dir, ['fakeFixDetector']);
    const summary = await runner.run(['fakeFixDetector']);
    assert.deepEqual(calls, ['fakeFixDetector'], 'a staged change is a change to judge');
    const failed = summary.results.flatMap((r) => r.checks).filter((c) => !c.passed).map((c) => c.name);
    assert.ok(failed.some((n) => n.startsWith('fake-fix:pattern:empty-catch:src/index.js')), `got ${JSON.stringify(failed)}`);
    assert.equal(summary.gateStatus, 'BLOCKED');
    assert.equal(summary.deferred.filter((d) => d.kind === NEEDS_HISTORY).length, 0);
  });

  it('the same repository: prSize runs on the staged change, prQuality is not checked with its own reason', async () => {
    const dir = makeFakeFixRepo({ stage: true });
    const { runner, calls } = runnerFor(dir, HISTORY_MODULES);
    const summary = await runner.run(HISTORY_MODULES);
    assert.deepEqual([...calls].sort(), [...UNCOMMITTED_READERS].sort());
    const notChecked = summary.deferred.filter((d) => d.kind === NEEDS_HISTORY);
    assert.deepEqual(notChecked.map((d) => d.module), COMMIT_ONLY);
    assert.match(notChecked[0].reason, /reads commit subjects/);
  });

  it('control: the same repository with nothing staged or changed: all three are not checked, and the reason says so', () => {
    const dir = makeFakeFixRepo({ stage: false });
    const gate = historyGate({ moduleNames: HISTORY_MODULES, projectRoot: dir });
    assert.deepEqual(gate.run, []);
    const byModule = Object.fromEntries(gate.notChecked.map((d) => [d.module, d]));
    for (const m of ['fakeFixDetector', 'prSize']) {
      assert.match(byModule[m].reason, /nothing is staged or changed/);
      assert.match(byModule[m].runsIn, /a staged or unstaged change/);
    }
    assert.doesNotMatch(byModule.prQuality.reason, /staged/);
  });

  it('the change probe runs only when a reader is gated and history is short', () => {
    let changeProbes = 0;
    const changeProbe = () => { changeProbes += 1; return false; };
    historyGate({ moduleNames: HISTORY_MODULES, projectRoot: '.', probe: () => 2, changeProbe });
    assert.equal(changeProbes, 0, 'enough history: no second probe');
    historyGate({ moduleNames: ['prQuality'], projectRoot: '.', probe: () => 1, changeProbe });
    assert.equal(changeProbes, 0, 'only a commit-only check gated: no second probe');
    const gate = historyGate({ moduleNames: HISTORY_MODULES, projectRoot: '.', probe: () => 1, changeProbe: () => true });
    assert.deepEqual([...gate.run].sort(), ['fakeFixDetector', 'prSize']);
  });
});

describe('a run whose every module was a history check that could not run is nothing checked', () => {
  it('one commit, clean tree, history checks only: nothingChecked with the reason, never "You\'re good"', async () => {
    const dir = makeFakeFixRepo({ stage: false });
    const { runner } = runnerFor(dir, ['fakeFixDetector']);
    const summary = await runner.run(['fakeFixDetector']);
    assert.equal(summary.results.length, 0);
    assert.equal(summary.nothingChecked, true);
    assert.match(summary.nothingCheckedWhy, /no module ran/);
    const doc = buildJsonOutput(summary, { projectRoot: dir, suite: null, files: null, exitCode: 0, reportPath: null });
    assert.equal(doc.nothingChecked, true);
    assert.match(doc.summary, /no module ran/);
    const { plainSummaryLines } = require('../src/core/plain-summary');
    const text = plainSummaryLines({ ...summary, gateStatus: 'PASSED' }, {}, { color: false }).join('\n');
    assert.doesNotMatch(text, /You're good/);
    assert.match(text, /no module ran/);
    assert.doesNotMatch(text, /No source files/);
  });

  it('the same run under --strict is BLOCKED', async () => {
    const dir = makeFakeFixRepo({ stage: false });
    const { runner } = runnerFor(dir, ['fakeFixDetector'], { strict: true });
    const summary = await runner.run(['fakeFixDetector']);
    assert.equal(summary.gateStatus, 'BLOCKED');
  });

  it('control: one module that did run keeps nothingChecked false', async () => {
    const dir = makeFakeFixRepo({ stage: false });
    // `syntax` records checks on any repo. This control used `codeQuality`, which records NO check on a
    // clean tree: the old expectation counted that as "ran" (AUDIT-1 B: a module with no checks is skipped).
    const { runner } = runnerFor(dir, ['fakeFixDetector', 'syntax']);
    const summary = await runner.run(['fakeFixDetector', 'syntax']);
    assert.equal(summary.nothingChecked, false);
    assert.equal(summary.nothingCheckedWhy, null);
  });
});

describe('fixable: findings with a fixer of their own module, never every warning', () => {
  // On this fixture: 2 errors with a fixer-less live key and a fixer-less
  // multi-line console.log, 1 error with a fixer (the lone console.log), and
  // 1 warning with a fixer (no .gitignore). Fixer-backed: exactly 2.
  const FIXER_BACKED = ['quality:console.log/debug/info found:src/index.js:3', 'secrets:gitignore-exists'];

  it('the summary and the JSON count equal the fixture\'s fixer-backed findings', async () => {
    const dir = makeRepo(1);
    const { runner } = runnerFor(dir, FAST);
    const summary = await runner.run(FAST);
    const open = summary.results.flatMap((r) => r.checks).filter((c) => !c.passed && !c.suppressed);
    assert.ok(open.length > FIXER_BACKED.length, `the fixture must also carry findings with no fixer (got ${open.length})`);
    assert.deepEqual(open.filter(hasFixer).map((c) => c.name).sort(), [...FIXER_BACKED].sort());
    assert.equal(summary.checks.fixable, FIXER_BACKED.length);

    const doc = buildJsonOutput(summary, { projectRoot: dir, suite: 'quick', files: null, exitCode: 1, reportPath: null });
    assert.equal(doc.counts.fixable, FIXER_BACKED.length);
    assert.equal(doc.issues.filter((i) => i.fixable).length, FIXER_BACKED.length);
  });

  it('control: a model closure on every finding with a file does not make it fixable', async () => {
    const dir = makeRepo(1);
    const { runner } = runnerFor(dir, FAST);
    const summary = await runner.run(FAST);
    const saved = process.env.ANTHROPIC_API_KEY;
    process.env.ANTHROPIC_API_KEY = 'test-key-never-sent'; // injectAutoFixes only builds closures; nothing calls them here
    try {
      injectAutoFixes(summary.results, dir);
    } finally {
      if (saved === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = saved;
    }
    const injected = summary.results.flatMap((r) => r.checks).filter((c) => c.autoFixSource === MODEL_FIXER);
    assert.ok(injected.length > 0, 'the control needs at least one model closure to be meaningful');
    assert.equal(countFixable(summary.results), FIXER_BACKED.length);
  });
});

describe('ETA: the median of measured runs, or not measured', () => {
  it('no measured run of this suite: no number is printed', () => {
    const dir = makeTempDir('gt-eta-');
    const eta = scanEta.measuredEta(scanHistory.loadHistory(dir), { suite: 'quick', parallel: true });
    assert.equal(eta, null);
    assert.equal(scanEta.formatEta(eta), 'no estimate: not measured on this repository yet');
    assert.doesNotMatch(scanEta.formatEta(eta), /\d/);
  });

  it('recorded runs: the median of this suite and mode only', () => {
    const dir = makeTempDir('gt-eta-');
    for (const ms of [3000, 17000, 4000]) scanHistory.recordRun(dir, { suite: 'quick', parallel: true, durationMs: ms });
    scanHistory.recordRun(dir, { suite: 'quick', parallel: false, durationMs: 90000 });
    scanHistory.recordRun(dir, { suite: 'standard', parallel: true, durationMs: 60000 });
    const eta = scanEta.measuredEta(scanHistory.loadHistory(dir), { suite: 'quick', parallel: true });
    assert.deepEqual(eta, { p50Ms: 4000, samples: 3 });
    assert.equal(scanEta.formatEta(eta), 'estimated ~4.0 s (median of 3 runs here)');
  });

  it('keeps only the most recent runs per suite', () => {
    const dir = makeTempDir('gt-eta-');
    for (let i = 0; i < scanHistory.MAX_RUNS_PER_KEY + 5; i++) scanHistory.recordRun(dir, { suite: 'quick', parallel: true, durationMs: i });
    const runs = scanHistory.loadHistory(dir).runs[scanHistory.runKey('quick', true)];
    assert.equal(runs.length, scanHistory.MAX_RUNS_PER_KEY);
    assert.equal(runs[0], 5);
  });

  it('a history file in the old per-module shape reads as not measured, never as a guess', () => {
    const dir = makeTempDir('gt-eta-');
    fs.mkdirSync(path.dirname(scanHistory.historyPath(dir)), { recursive: true });
    fs.writeFileSync(scanHistory.historyPath(dir), JSON.stringify({ totalRuns: 4, modules: { lint: { count: 4, totalMs: 400, totalFiles: 40 } } }));
    assert.equal(scanEta.measuredEta(scanHistory.loadHistory(dir), { suite: 'quick', parallel: true }), null);
  });
});
