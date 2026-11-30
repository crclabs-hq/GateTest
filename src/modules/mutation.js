/**
 * Mutation Testing Module - Verifies tests actually catch bugs.
 *
 * Applies real code mutations (operator swaps, boundary changes, return value flips)
 * and verifies that at least one test fails for each mutation. If all tests still pass
 * after a mutation, the test suite has a gap.
 *
 * This is the most aggressive testing technique available — it tests the tests themselves.
 */

const BaseModule = require('./base-module');
const { splitLines, joinLines } = require('../core/text-lines');
const { JS_SOURCE_EXTS_NO_JSX } = require('../core/source-extensions');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { repoRelative } = require('../core/repo-path');
const { writableReportDir } = require('../core/report-paths');
// Mutation operators extracted to a testable engine module so they can
// be unit-tested independently of the test-runner orchestration.
const { MUTATIONS, shouldSkipLine, classifyScore, applyMutation } = require('../core/mutation-engine');

// ─────────────────────────────────────────────────────────────────────────────
// Never write to the user's tree (the Fifty, move 20).
//
// This module used to write each mutant into the user's REAL source file,
// run their tests, and restore the original — with signal handlers to
// replay the restore on SIGINT/SIGTERM. Observed three times in one session
// before those handlers existed: `a - b` left as `a + b`, a `+` flipped
// inside a string literal, a mutant left in a config file. Handlers cannot
// cover SIGKILL or a power cut, and a scanner that can leave your working
// tree corrupt under any circumstance is worse than one that misses a bug.
//
// So mutants are now written into a SANDBOX COPY of the tree
// (src/core/tree-copy.js: every file except the walk-excluded dirs) and the
// suite runs there, contained (src/core/suite-sandbox.js). The user's files are
// never opened for writing. What survives a kill is a temp directory,
// removed on every exit path Node can observe and harmless if not.
// ─────────────────────────────────────────────────────────────────────────────
const { copyTreeForSandbox, initSandboxIndex, removeTree } = require('../core/tree-copy');
const { assertHostedExec } = require('../core/hosted-mode');
const { copyDependencies, createSuiteRuntime, containedSuiteEnv, runContained, killContained } = require('../core/suite-sandbox');

// The whole suite is the baseline: this repo's takes ~2 minutes, so the old
// 120s ceiling (and a 90s mutant cap) could never pass or finish a mutant.
const BASELINE_TIMEOUT_MS = 600000;
const MUTANT_TIMEOUT_CAP_MS = 600000;

/** The first failing-test lines of a run, so a skipped baseline names the file. */
function failedLines(run) {
  const out = `${run.stdout || ''}\n${run.stderr || ''}`;
  const hits = splitLines(out).filter((l) => /^(✗|not ok|FAIL)/.test(l.trim())).slice(0, 5);
  return hits.length ? hits.map((l) => l.trim().slice(0, 120)).join(' | ') : 'no failing test line was captured';
}
const SANDBOXES = new Set();
let cleanupInstalled = false;
let interrupted = false;
function removeAllSandboxes() {
  killContained(); // first: a suite must not outlive the tree it runs in
  for (const d of SANDBOXES) removeTree(d);
  SANDBOXES.clear();
}
function installSandboxCleanup() {
  if (cleanupInstalled) return;
  cleanupInstalled = true;
  process.on('exit', removeAllSandboxes);
  // A signal does not emit 'exit' unless something handles it: without
  // these, a SIGTERMed scan (a CI step past its limit, a Ctrl-C) leaves the
  // copy behind. The suite in flight is killed here; the copy goes on 'exit',
  // after the CLI's own handler (src/core/interrupt-supervisor.js) has
  // written its partial report. With no other handler the exit is ours.
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK']) {
    try {
      process.on(sig, () => {
        interrupted = true;
        killContained();
        if (process.listenerCount(sig) === 1) process.exit(128 + (os.constants.signals[sig] || 15));
      });
    } catch { /* error-ok: platform does not have this signal */ }
  }
}

/** One JSON line per event, written BEFORE each mutant runs: a mutant that destroys the checkout is still named outside it. */
function journal(event) {
  const file = process.env.GATETEST_MUTATION_JOURNAL;
  if (!file) return;
  try {
    fs.appendFileSync(file, `${JSON.stringify({ at: new Date().toISOString(), ...event })}\n`);
  } catch (err) {
    process.stderr.write(`[GateTest] mutation journal not written (${err.code || err.message}): ${JSON.stringify(event)}\n`);
  }
}

class MutationModule extends BaseModule {
  constructor() {
    super('mutation', 'Mutation Testing — Tests the Tests');
    // Opt out of incremental: mutation testing needs to mutate source
    // and re-run the FULL test suite per mutation. Restricting to the
    // changed file's source mutations is fine, but most projects need
    // the full corpus to get a meaningful score, and CI already runs
    // mutation nightly (not on every PR) so the speedup isn't needed.
    this._respectsIncremental = false;
  }

  async run(result, config) {
    const projectRoot = config.projectRoot;
    const mutationConfig = config.getModuleConfig ? config.getModuleConfig('mutation') : {};
    const threshold = (mutationConfig && mutationConfig.threshold) || 80;
    const maxMutants = (mutationConfig && mutationConfig.maxMutants) || 50;

    // Detect test command
    const testCmd = this._detectTestCommand(projectRoot);
    if (!testCmd) {
      this._notChecked(result, 'No test framework detected — mutation testing was not run');
      return;
    }

    // Find source files (non-test files)
    const sourceFiles = this._findSourceFiles(projectRoot);
    if (sourceFiles.length === 0) {
      this._notChecked(result, 'No source files found for mutation testing — nothing was mutated');
      return;
    }

    // Mutation testing needs an INSTALLED, GREEN suite to be meaningful. A
    // repo whose deps are not installed here (fresh clone, no node_modules)
    // cannot be mutated — that is our environment, not the customer's
    // defect. Reported as an info skip; unitTests owns "your tests fail".
    // (2026-08-18 audit: this was a blocking error on express, NodeGoat and
    // this repo, and on a Python repo it mutated docs JS with `node --test`.)
    const pkgPath = path.join(projectRoot, 'package.json');
    if (fs.existsSync(pkgPath) && !fs.existsSync(path.join(projectRoot, 'node_modules'))) {
      this._notChecked(result, 'Skipped — dependencies are not installed, so the suite cannot run as a mutation baseline. Run "npm ci" before scanning, or run mutation testing in CI');
      return;
    }
    if (!fs.existsSync(pkgPath)) {
      this._notChecked(result, 'Skipped — mutation testing supports Node.js projects (package.json) only');
      return;
    }

    // Verify tests pass before mutating.
    //
    // The baseline is also the MEASUREMENT that makes the rest of this module
    // honest. A mutant run used to get a hardcoded 30s; on any project whose
    // suite takes longer than that, every mutant timed out, every timeout was
    // read as a non-zero exit, and a non-zero exit was counted as "killed" —
    // so the module reported a perfect score without a single test ever
    // having finished. Measured on a fixture whose suite takes 35s:
    // "Mutation score: 100% (3/3 killed, 0 survived)", all three from
    // timeouts. That is the most dangerous number this engine can print: a
    // team reads it as "our tests are bulletproof".
    // The sandbox: mutants and every test run live in a copy; the user's
    // tree is never opened for writing. A copy that cannot be made is
    // reported as NOT RUN — never a silent fall back to mutating in place.
    const sandbox = copyTreeForSandbox(projectRoot, { prefix: 'gt-mutate-' });
    if (sandbox.error) {
      this._notChecked(result, `Not run — could not copy the tree into a sandbox (${sandbox.error}). Your working tree was not touched. Exclude build output from the tree, or run mutation testing in CI where the checkout is smaller`);
      return;
    }
    installSandboxCleanup();
    SANDBOXES.add(sandbox.dir);
    const runtime = createSuiteRuntime();
    SANDBOXES.add(runtime.dir);
    // The runner abandons a module past its limit without stopping it: stop here too.
    const run = { expired: false };
    const limit = setTimeout(() => { run.expired = true; killContained(); }, config._moduleTimeoutMs || 2 ** 31 - 1);
    limit.unref();
    const stopped = () => interrupted || run.expired;
    try {
      const deps = await copyDependencies(projectRoot, sandbox.dir, sandbox.dependencies, { stopped });
      if (deps.error) {
        this._notChecked(result, `Not run — could not copy the installed dependencies into the sandbox (${deps.error}). Your working tree was not touched`);
        return;
      }
      await this._runInSandbox(result, { projectRoot, sandbox, deps, runtime, testCmd, sourceFiles, mutationConfig, threshold, maxMutants, stopped });
    } finally {
      clearTimeout(limit);
      killContained();
      // Interrupted: the exit handler removes them, after the partial report.
      if (!interrupted) {
        for (const d of [sandbox.dir, runtime.dir]) {
          removeTree(d);
          SANDBOXES.delete(d);
        }
      }
    }
  }

  /** The suite, contained; a hosted scan never gets here (assertHostedExec throws). */
  _execSuite(command, options) {
    if (this.hosted === true) assertHostedExec(command);
    return runContained(command, options);
  }

  async _runInSandbox(result, { projectRoot, sandbox, deps, runtime, testCmd, sourceFiles, mutationConfig, threshold, maxMutants, stopped }) {
    const cwd = sandbox.dir;
    const env = containedSuiteEnv({ root: projectRoot, dir: cwd, runtime });
    const realTreeLost = () => !fs.existsSync(path.join(projectRoot, 'package.json'));
    result.addCheck('mutation:sandbox', true, {
      severity: 'info',
      message: `Mutants are applied to a sandbox copy (${sandbox.files} files; ${deps.files} dependency files copied), never to your working tree`,
    });

    // The suite sees a version-control index in the copy only when the real
    // tree has one, so a repo without history is not given a fake one.
    if (fs.existsSync(path.join(projectRoot, '.git'))) {
      const idx = initSandboxIndex(cwd);
      if (!idx.ok) {
        result.addCheck('mutation:sandbox-index', true, {
          severity: 'info',
          message: `Not checked — the sandbox copy has no git index (${idx.reason}), so tests that ask git about the tree may fail the baseline`,
        });
      }
    }

    const baselineStart = Date.now();
    const baselineTimeoutMs = (mutationConfig && mutationConfig.baselineTimeoutMs) || BASELINE_TIMEOUT_MS;
    journal({ event: 'baseline-start', cwd });
    const baseline = await this._execSuite(testCmd, { cwd, timeout: baselineTimeoutMs, env });
    const baselineMs = Date.now() - baselineStart;
    journal({ event: realTreeLost() ? 'checkout-lost' : 'baseline-end', mutant: 'baseline', exitCode: baseline.exitCode, ms: baselineMs });
    if (realTreeLost()) return this._notChecked(result, 'Stopped — the real checkout disappeared while the unmutated baseline was running, so no score is reported');
    if (stopped()) return this._notChecked(result, 'Interrupted during the baseline run — nothing was mutated');
    if (baseline.exitCode !== 0) {
      const why = baseline.timedOut
        ? `the suite did not finish within ${Math.round(baselineTimeoutMs / 1000)}s (raise modules.mutation.baselineTimeoutMs)`
        : `the suite exited ${baseline.exitCode}; ${failedLines(baseline)}`;
      this._notChecked(result, `Skipped — the suite does not pass in the sandbox copy, so mutants cannot be measured (${why}). The suite ran there with a HOME and temp directory of its own: one that reads files from the real HOME fails in the copy although it passes in the checkout. Fix failing tests first, then re-run mutation testing`);
      return;
    }

    result.addCheck('mutation:baseline', true, {
      message: `Baseline tests pass. Generating mutants from ${sourceFiles.length} source files...`,
      severity: 'info',
    });

    // A mutant gets twice what the clean suite needed, floored at the old 30s
    // and capped so one pathological run cannot eat the budget. The cap is
    // configurable for the same reason the baseline limit is: a suite slower
    // than the cap makes every mutant time out, so nothing is measured.
    const mutantCapMs = (mutationConfig && mutationConfig.mutantTimeoutCapMs) || MUTANT_TIMEOUT_CAP_MS;
    const mutantTimeout = Math.min(Math.max(baselineMs * 2, 30000), mutantCapMs);

    // Wall-clock budget for the whole module. maxMutants alone bounds the
    // COUNT, not the TIME: 50 mutants against a 30s suite is 25 minutes, and
    // a full self-scan of this repo hit `timeout 1200` (exit 124) still
    // inside this module, against the 60s bar in CLAUDE.md section 9.
    // Sampling fewer mutants and saying so beats a scan that never returns.
    const timeBudgetMs = (mutationConfig && mutationConfig.timeBudgetMs) || 120000;
    const deadline = Date.now() + timeBudgetMs;

    // Generate and test mutants
    let killed = 0;
    let survived = 0;
    let inconclusive = 0;
    let budgetExhausted = false;
    let totalMutants = 0;
    const survivors = [];

    for (const file of sourceFiles) {
      if (totalMutants >= maxMutants || budgetExhausted) break;
      if (Date.now() > deadline) { budgetExhausted = true; break; }

      const relPath = repoRelative(projectRoot, file);
      const original = fs.readFileSync(file, 'utf-8');
      const lines = splitLines(original);

      for (const mutation of MUTATIONS) {
        if (totalMutants >= maxMutants || budgetExhausted) break;

        // Find lines where this mutation can apply
        for (let i = 0; i < lines.length; i++) {
          if (totalMutants >= maxMutants || budgetExhausted) break;

          const line = lines[i];
          // Skip comments, imports, requires — delegated to mutation-engine
          // helper so the rule lives in one place (tested in isolation).
          if (shouldSkipLine(line)) continue;

          // The engine's applyMutation is the one definition of where an
          // operator may fire: it honours the string/comment mask and each
          // mutation's `skipIf` (a generic's closing `>` is not a comparison).
          const mutatedLine = applyMutation(line, mutation);
          if (mutatedLine == null || mutatedLine === line) continue;

          const mutated = [...lines];
          mutated[i] = mutatedLine;
          const mutatedSource = joinLines(mutated, original);

          totalMutants++;

          // Write mutant, run tests, restore original
          // The bound has to sit where the cost is. Every other check above
          // is a convenience; this is the one that stops a single file from
          // running a full set of mutants past the deadline.
          if (Date.now() > deadline) { budgetExhausted = true; break; }

          const target = path.join(cwd, relPath);
          const mutantId = `${relPath}:${i + 1}:${mutation.name}`;
          journal({ event: 'mutant-start', n: totalMutants, mutant: mutantId });
          try {
            fs.writeFileSync(target, mutatedSource);
            const testResult = await this._execSuite(testCmd, { cwd, timeout: mutantTimeout, env });
            const lost = realTreeLost();
            journal({ event: lost ? 'checkout-lost' : 'mutant-end', n: totalMutants, mutant: mutantId, exitCode: testResult.exitCode, timedOut: testResult.timedOut });
            if (lost) return this._notChecked(result, `Stopped — the real checkout disappeared while mutant ${mutantId} was running, so no score is reported`);
            if (!fs.existsSync(path.dirname(target))) return this._notChecked(result, `Stopped — mutant ${mutantId} made the suite delete its own sandbox copy, so the mutants after it could not run and no score is reported. Your working tree was not touched`);
            if (stopped()) return this._notChecked(result, `Interrupted while mutant ${mutantId} was running — no score is reported`);

            if (testResult.timedOut) {
              // We learned nothing. The suite did not finish, so it neither
              // caught the mutant nor missed it. Counting this as a kill is
              // how a 100% score gets manufactured out of slow tests.
              inconclusive++;
            } else if (testResult.exitCode !== 0) {
              killed++;
            } else {
              survived++;
              survivors.push({
                file: relPath,
                line: i + 1,
                mutation: mutation.name,
                description: mutation.desc,
                original: line.trim(),
                mutated: mutatedLine.trim(),
              });
            }
          } finally {
            // Put the sandbox copy back so the next mutant starts clean.
            if (fs.existsSync(path.dirname(target))) fs.writeFileSync(target, original);
          }

          // Only test first match per mutation per file to keep runtime reasonable
          break;
        }
      }
    }

    if (totalMutants === 0) {
      this._notChecked(result, 'No applicable mutations found in source files — nothing was mutated');
      return;
    }

    // Score over mutants we actually learned something from. An inconclusive
    // mutant is excluded from both halves of the fraction rather than
    // silently improving it.
    const conclusive = killed + survived;

    if (conclusive === 0) {
      this._notChecked(result,
        `Mutation score: not measured — all ${totalMutants} mutant run(s) exceeded ` +
        `${Math.round(mutantTimeout / 1000)}s and were inconclusive. The suite takes ` +
        `~${Math.round(baselineMs / 1000)}s clean; raise modules.mutation.timeBudgetMs ` +
        'or speed the suite up.');
      return;
    }

    const score = Math.round((killed / conclusive) * 100);
    const caveats = [];
    if (inconclusive > 0) caveats.push(`${inconclusive} inconclusive (timed out, not counted)`);
    if (budgetExhausted) caveats.push(`stopped at the ${Math.round(timeBudgetMs / 1000)}s budget`);
    const caveat = caveats.length ? ` — ${caveats.join('; ')}` : '';

    // A truncated run is a SAMPLE, not a measurement. On this repo the budget
    // stops it after 4 mutants, and failing a build on "0% of 4" is the kind
    // of unreliable verdict that teaches people to ignore the gate — the
    // number is real but it cannot carry a build decision. Blocking is
    // reserved for a run that finished; a truncated one reports the same
    // number as a warning, says it is a sample, and says why it stopped.
    const truncated = budgetExhausted || totalMutants >= maxMutants;
    const klass = classifyScore({ score, threshold, truncated });
    const failing = klass !== 'pass';
    const blocks = klass === 'fail';

    result.addCheck('mutation:score', !failing || truncated, {
      message:
        `Mutation score: ${score}% (${killed}/${conclusive} killed, ${survived} survived)` +
        `${caveat}${truncated ? ' — SAMPLE, not a full measurement' : ''}`,
      expected: `>= ${threshold}%`,
      actual: `${score}%`,
      severity: !failing ? 'info' : (blocks ? 'error' : 'warning'),
      suggestion: failing
        ? (truncated
          ? 'Add tests for the survivors below. This sample did not cover the whole repo — ' +
            'raise modules.mutation.timeBudgetMs / maxMutants for a verdict that can block.'
          : 'Add tests that detect the surviving mutations listed below')
        : undefined,
    });

    // Report survivors as individual warnings
    for (const s of survivors.slice(0, 20)) {
      result.addCheck(`mutation:survivor:${s.file}:${s.line}:${s.mutation}`, false, {
        file: s.file,
        line: s.line,
        severity: 'warning',
        message: `${s.description} at line ${s.line} — tests did not catch this`,
        suggestion: `Add a test that would fail when "${s.original}" becomes "${s.mutated}"`,
      });
    }

    if (survivors.length > 20) {
      result.addCheck('mutation:survivors-truncated', true, {
        severity: 'info',
        message: `${survivors.length - 20} more surviving mutants not shown. Run with --verbose for full list.`,
      });
    }

    // Write mutation report
    this._writeReport(projectRoot, { score, killed, survived, totalMutants, threshold, survivors });
  }

  _detectTestCommand(projectRoot) {
    const pkgPath = path.join(projectRoot, 'package.json');
    if (fs.existsSync(pkgPath)) {
      try {
        const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf-8'));
        if (pkg.scripts?.test && !pkg.scripts.test.includes('no test specified')) {
          return 'npm test 2>&1';
        }
      } catch { /* error-ok: unreadable or malformed package.json — fall through to the next detection strategy; the syntax module reports the file itself */ }
    }

    const testDirs = ['tests', 'test', '__tests__'];
    for (const dir of testDirs) {
      if (fs.existsSync(path.join(projectRoot, dir))) {
        return 'node --test 2>&1';
      }
    }

    return null;
  }

  _findSourceFiles(projectRoot) {
    // _collectFiles already skips every walk-exclude (src/core/walk-excludes.js);
    // only the module's own extras are named here.
    const sourceFiles = this._collectFiles(projectRoot, JS_SOURCE_EXTS_NO_JSX, [
      'website', 'test', 'tests', '__tests__', 'spec',
    ]);

    // Exclude test files and config files
    return sourceFiles.filter(f => {
      const base = path.basename(f);
      return !base.includes('.test.') && !base.includes('.spec.') &&
             !base.includes('.config.') && base !== 'jest.config.js' &&
             !base.startsWith('.');
    });
  }

  _writeReport(projectRoot, data) {
    // Move 17: the one report-location definition — honours --report-dir
    // and writes nothing under --no-artifacts (the score is already on the
    // result's checks; this file is the long-form copy).
    const reportDir = writableReportDir(projectRoot);
    if (!reportDir) return;

    const report = {
      type: 'mutation-testing',
      timestamp: new Date().toISOString(),
      score: data.score,
      threshold: data.threshold,
      mutants: {
        total: data.totalMutants,
        killed: data.killed,
        survived: data.survived,
      },
      survivors: data.survivors,
    };

    fs.writeFileSync(
      path.join(reportDir, 'mutation-report.json'),
      JSON.stringify(report, null, 2)
    );
  }
}

module.exports = MutationModule;
