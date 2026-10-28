'use strict';

/**
 * CLI engine runner for the serverless website.
 *
 * Bridges the gap between the website (which has files in memory) and the
 * full CLI engine in `src/index.js` (which expects a real filesystem with
 * a git repo). Closes the "102 vs 22 modules" honesty gap — the website now
 * runs the SAME engine the CLI runs.
 *
 * Flow:
 *   1. mkdtemp() a workspace under /tmp
 *   2. Write every fileContents[i] entry to disk under that workspace
 *   3. `git init` + a single seed commit so modules that need git history
 *      (prSize, prQuality, secretRotation, importCycle) have HEAD~1 to diff
 *   4. require('../../../src/index.js') and run the suite
 *   5. Translate the CLI summary into the website's ModuleResultEnvelope shape
 *   6. rm -rf the workspace
 *
 * Time budget: caller passes `deadlineMs`. We pass it through to the runner
 * which checks it between modules. If hit, partial results are returned.
 *
 * Path safety: only writes paths that, after path.resolve(), stay under the
 * workspace root. Anything that tries to escape (`../../etc/passwd`) is
 * dropped silently with a console.warn.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execSync } = require('child_process');
// One definition of the env a hosted git child gets (no GIT_* from the box): src/core/hosted-mode.js.
const { hostedGitEnv } = require('../../../src/core/hosted-mode.js');
const { bandCountsOfResult } = require('./severity-map');
const { scopedTrust, carriesSuppressed, carryAsFindings } = require('../../../src/core/trust-context.js');

/**
 * @typedef {{ path: string; content: string }} RepoFile
 * @typedef {{ name: string; status: string; checks: number; issues: number; duration: number; details?: string[]; skipped?: string; crashed?: string }} ModuleResultEnvelope
 */

const DEFAULT_SUITE = 'full';

/**
 * Modules the HOSTED engine must never run, whatever the suite says.
 *
 * The workspace is a customer's repository materialised on OUR production
 * box. Any module that executes something the customer controls is remote
 * code execution by design — the exact shape of the 2025 CodeRabbit breach
 * (a PR-supplied tool config executed with the platform's credentials):
 *   - mutation / chaos          — run the customer's test suite / a browser
 *   - unitTests / integrationTests / e2e — `npm test`, `npm run <script>`,
 *                                  `pytest`, `go test`, cypress…
 *   - lint                      — ESLint LOADS `eslint.config.js`, which is
 *                                  arbitrary JavaScript (stylelint likewise)
 * These modules are first-class in the CLI and the GitHub Action, where the
 * customer's own runner executes the customer's own code. Here they are
 * reported as skipped. (2026-08-18 hardening; see docs/ARCHITECTURE.md.)
 */
const HOSTED_UNSAFE_MODULES = ['mutation', 'chaos', 'unitTests', 'integrationTests', 'e2e', 'lint'];
const DEFAULT_TIME_BUDGET_MS = 240_000;
const DETAIL_CAP_PER_MODULE = 200;

// Per-scan workspace size cap. Most repos fit comfortably; massive monorepos
// fall back to the in-memory subset runner.
const MAX_WORKSPACE_BYTES = 80 * 1024 * 1024; // 80 MB

function isPathSafe(workspaceRoot, candidatePath) {
  const resolved = path.resolve(workspaceRoot, candidatePath);
  const root = path.resolve(workspaceRoot);
  return resolved === root || resolved.startsWith(root + path.sep);
}

/**
 * Does this repo-relative path have a `.git` SEGMENT? A customer-supplied
 * `.git/config` survives `git init` (it re-initialises, keeping the config) and
 * `core.fsmonitor` / `core.hooksPath` / `core.sshCommand` in it run commands the
 * moment seedGitRepo's `git add` or any module's `git` call touches the index —
 * verified 2026-10-26 (GT-3.7). The workspace's `.git` is the one WE create.
 * Segment match, not substring: `.github` and `.gitignore` are ordinary files.
 * Case-folded: a case-insensitive filesystem would treat `.GIT` as `.git`.
 */
function hasGitSegment(relPath) {
  return String(relPath).split(/[\\/]+/).some((segment) => segment.toLowerCase() === '.git');
}

function writeFilesToWorkspace(workspaceRoot, fileContents) {
  let bytesWritten = 0;
  let filesWritten = 0;
  let filesSkipped = 0;
  for (const { path: relPath, content } of fileContents) {
    if (typeof relPath !== 'string' || typeof content !== 'string') {
      filesSkipped += 1;
      continue;
    }
    if (!isPathSafe(workspaceRoot, relPath)) {
      console.warn(`[cli-engine-runner] dropped unsafe path: ${relPath}`);
      filesSkipped += 1;
      continue;
    }
    if (hasGitSegment(relPath)) {
      console.warn(`[cli-engine-runner] dropped .git path: ${relPath}`);
      filesSkipped += 1;
      continue;
    }
    const fullPath = path.resolve(workspaceRoot, relPath);
    const bytes = Buffer.byteLength(content);
    if (bytesWritten + bytes > MAX_WORKSPACE_BYTES) {
      console.warn(`[cli-engine-runner] hit workspace size cap at ${filesWritten} files / ${bytesWritten} bytes`);
      break;
    }
    try {
      fs.mkdirSync(path.dirname(fullPath), { recursive: true });
      fs.writeFileSync(fullPath, content);
      bytesWritten += bytes;
      filesWritten += 1;
    } catch (err) {
      console.warn(`[cli-engine-runner] write failed for ${relPath}: ${err.message || err}`);
      filesSkipped += 1;
    }
  }
  return { filesWritten, filesSkipped, bytesWritten };
}

/**
 * The engine's root cause (src/core/root-cause.js), made true for a hosted
 * scan. Two of its three fields describe the scanner's temp workspace, not
 * the customer's repository: `since` blames into the one synthetic
 * "scan seed" commit below (it would name that commit as the culprit), and
 * the local replay command carries the temp path. `since` becomes an honest
 * "not checked"; the replay runs from the customer's checkout root.
 * `why` is the engine's own classification and passes through unchanged.
 *
 * @param {object|null|undefined} rootCause
 * @param {string} workspaceRoot
 * @returns {{why: string, since: object, sinceText: string, replay: string}|null}
 */
function hostedRootCause(rootCause, workspaceRoot) {
  if (!rootCause || typeof rootCause !== 'object' || !rootCause.why) return null;
  const notChecked = 'not checked — a hosted scan reads a snapshot of the files, not the repository history';
  const replay = typeof rootCause.replay === 'string'
    ? rootCause.replay.split(workspaceRoot).join('.')
    : null;
  return {
    why: String(rootCause.why),
    since: { sha: null, subject: notChecked, author: null, date: null },
    sinceText: notChecked,
    replay: replay || 'gatetest --suite full --project .',
  };
}

function seedGitRepo(workspaceRoot) {
  // Lightweight git seed so modules that need `HEAD~1` or `origin/main` have
  // something to diff against. Failure is non-fatal — git-dependent modules
  // will just return their "no git" info-level fallback.
  // Hosted path: the seed's git children get the scrubbed env too (GT-3.11).
  const opts = { cwd: workspaceRoot, stdio: 'pipe', env: hostedGitEnv(process.env) };
  try {
    execSync('git init -q -b main', opts);
    execSync('git config user.email "scan@gatetest.io"', opts);
    execSync('git config user.name "GateTest Scanner"', opts);
    execSync('git config commit.gpgsign false', opts);
    // Initial seed commit so HEAD~1 exists. Empty allowed.
    execSync('git add -A', opts);
    execSync('git commit -q --allow-empty -m "scan seed"', opts);
    return true;
  } catch (err) {
    console.warn(`[cli-engine-runner] git seed failed (non-fatal): ${err.message || err}`);
    return false;
  }
}

/**
 * Translate the CLI engine's summary into the website's ModuleResultEnvelope
 * shape so `scan/run/route.ts` consumers don't need to know which runner
 * produced the data.
 *
 * CLI summary shape (from GateTestRunner):
 *   {
 *     gateStatus: 'PASSED' | 'BLOCKED',
 *     results: [{
 *       module: 'modName',
 *       checks: [{ name, severity, passed, details: { message, file, line }}],
 *       errors: N, warnings: N, info: N, passed: N,
 *       duration: ms,
 *       skipped?: string,
 *     }],
 *     totalErrors, totalWarnings, totalChecks, duration
 *   }
 */
function translateSummary(summary) {
  const modules = [];
  let totalIssues = 0;
  for (const r of summary.results || []) {
    const mod = translateResult(r);
    totalIssues += mod.issues;
    modules.push(mod);
  }
  return { modules, totalIssues };
}

/** A non-negative integer count, or 0. */
function count(v) {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.round(v) : 0;
}

/**
 * One engine module result (`TestResult.toJSON()`) → one website envelope.
 *
 * The engine names its clean and info counts `passedChecks` and
 * `infoFindings` (src/core/runner.js `toJSON`). Until 2026-10-15 this read
 * `r.passed` and `r.info`, which the engine never sets, so every module that
 * ran and found nothing had 0 checks and was reported `skipped`: a clean
 * `syntax` run read as "not run" on every hosted result (measured on a
 * five-file fixture: syntax `skipped`, 0 checks). The old names are still
 * read as a fallback for callers that hand-build the shape.
 *
 * `bands` is the severity map's count of this module's findings
 * (src/core/severity-map.js), so a module card can say "1 blocking" or
 * "3 warnings" from the same answer the finding list uses.
 */
function translateResult(r) {
  const errors = count(r.errors);
  const warnings = count(r.warnings);
  const info = count(r.infoFindings !== undefined ? r.infoFindings : r.info);
  const passedChecks = count(r.passedChecks !== undefined ? r.passedChecks : r.passed);
  const totalChecksForModule = errors + warnings + info + passedChecks;
  const issues = errors + warnings;

  // A module that THREW or timed out (runner.js `result.fail(err)`: status
  // 'failed' plus `error`) and recorded no error check is not a pass and not a
  // by-design skip: it did not complete. Without this stamp it arrives here as
  // `{status:'skipped', checks:0}`, indistinguishable from a module with
  // nothing to check, and every surface reads it as clean (Doctrine #1).
  // `status` is deliberately not reshaped; `crashed` carries the fact, and
  // `skipped` (when the engine gave no reason) carries it in words for the
  // readers that already print a skip reason.
  // Accepted residual: a module that throws AFTER recording error checks is not
  // stamped: its findings are in the result and the engine gate is BLOCKED on
  // them, so it already reads as failed.
  const crashed = r.status === 'failed' && errors === 0
    ? String(r.error || 'module did not complete').slice(0, 200)
    : null;

  let status;
  if (r.skipped) status = 'skipped';
  else if (errors > 0) status = 'failed';
  else if (totalChecksForModule === 0) status = 'skipped';
  else status = 'passed'; // warnings don't block

  // Convert failed checks → human-readable details for the website UI
  const failedChecks = Array.isArray(r.checks)
    ? r.checks.filter((c) => c && c.passed === false)
    : [];
  let details;
  if (failedChecks.length > 0) {
    const lines = failedChecks.slice(0, DETAIL_CAP_PER_MODULE).map((c) => {
      const sev = (c.severity || 'info').toLowerCase();
      const where = c.details && c.details.file
        ? ` (${c.details.file}${c.details.line ? `:${c.details.line}` : ''})`
        : '';
      const msg = (c.details && c.details.message) || c.name || '(no message)';
      return `[${sev}] ${msg}${where}`;
    });
    if (failedChecks.length > DETAIL_CAP_PER_MODULE) {
      lines.push(
        `info: ${failedChecks.length - DETAIL_CAP_PER_MODULE} more finding(s) not shown — re-scan with the CLI for the full list (gatetest --module ${r.module} --reporter json)`
      );
    }
    details = lines;
  }

  return {
    name: r.module || r.name || 'unknown',
    status,
    checks: totalChecksForModule,
    issues,
    duration: r.duration || 0,
    details,
    bands: bandCountsOfResult(r),
    ...(r.skipped ? { skipped: r.skipped } : {}),
    ...(crashed ? { crashed, ...(r.skipped || status !== 'skipped' ? {} : { skipped: `did not complete: ${crashed}` }) } : {}),
  };
}

/**
 * Run the full CLI engine against an in-memory file map. Returns the
 * website-shaped result envelope.
 *
 * @param {Object} opts
 * @param {RepoFile[]} opts.fileContents
 * @param {string} [opts.suite='full']             quick | full | nuclear etc.
 * @param {number} [opts.deadlineMs]               wall-clock deadline (Date.now()-relative)
 * @param {string} [opts.workspaceParent]          override for /tmp (tests)
 * @param {'trusted'|'untrusted'} [opts.trust]     whether the scan believes the repository's own
 *   committed softening (GT-F.93, src/core/trust-context.js). Absent: the enclosing
 *   `runWithTrust` scope, else trusted. Untrusted runs are for surfaces with no
 *   owner's gate (a public grade or page); the public PR comment is built from a
 *   trusted run's `engineMeta.trust.suppressed` instead.
 * @param {string[]} [opts.skipModules]            extra registry names to skip (e.g. the
 *   Anthropic-calling modules for a "deterministic" run) — merged with the
 *   always-skipped mutation/chaos pair, never replacing it
 *   With a `deadlineMs`, the engine STOPS starting modules once it passes
 *   (engine `budgetMs`); skipped modules come back in `engineMeta.deferred` and
 *   the verdict is PARTIAL / NOT_CHECKED. Always on (GT-3.12): every caller
 *   renders that state, so no hosted scan outlives its budget un-time-boxed.
 * @param {(module: ModuleResultEnvelope) => void} [opts.onModuleEnd]  called as each
 *   module finishes, with the same envelope the result will carry — for a
 *   streaming caller (the /playground SSE route). A throwing callback never
 *   stops the scan (the engine's onProgress hook swallows it).
 * @returns {Promise<{ modules: ModuleResultEnvelope[], totalIssues: number, duration: number, engine: 'cli' }>}
 */
async function runFullEngine({ fileContents, suite = DEFAULT_SUITE, deadlineMs, workspaceParent, skipModules = [], onModuleEnd, trust }) {
  if (!Array.isArray(fileContents)) {
    throw new TypeError('fileContents must be an array of { path, content }');
  }
  const started = Date.now();
  const parent = workspaceParent || os.tmpdir();
  const workspaceRoot = fs.mkdtempSync(path.join(parent, 'gatetest-scan-'));

  try {
    // Materialise files.
    const writeStats = writeFilesToWorkspace(workspaceRoot, fileContents);
    if (writeStats.filesWritten === 0) {
      return {
        modules: [],
        totalIssues: 0,
        duration: Date.now() - started,
        engine: 'cli',
        engineMeta: {
          ...writeStats,
          workspaceRoot: '(empty)',
          error: 'no writable files in fileContents',
        },
      };
    }

    seedGitRepo(workspaceRoot);

    // Require the CLI engine. Pure CJS.
    //
    // turbopackIgnore: the CLI engine eventually loads src/core/registry.js
    // which does dynamic require()s of every module file. Turbopack tries
    // to enumerate all possible targets at build time and crashes. The
    // comment tells Turbopack to skip tracing through this boundary;
    // Node-at-runtime resolves normally.
    //
    // Resolved via engine-entry-resolver.js, NOT a hardcoded relative path —
    // a relative require resolves against the BUNDLED chunk's location, not
    // this source file's, so a fixed '../../../src/index.js' 404s under
    // Next.js (confirmed live 2026-07-01: this exact require threw in
    // production, silently degrading every Full/Scan+Fix/Forensic paid scan
    // to the lighter runTier fallback instead of the full 90+-module CLI
    // engine customers paid for) while ALSO being the only path that works
    // when this file is required directly (e.g. this file's own test
    // suite) — no single anchor is correct in both contexts, hence the
    // multi-candidate resolver. outputFileTracingIncludes in
    // next.config.ts makes src/** actually present in the deployed Next.js
    // bundle (turbopackIgnore hides this require from the automatic tracer).
    // eslint-disable-next-line global-require
    const { resolveEngineEntry } = require('./engine-entry-resolver.js');
    const engineEntry = resolveEngineEntry();
    // eslint-disable-next-line global-require
    const { GateTest } = require(/* turbopackIgnore: true */ engineEntry);

    const opts = {
      silent: true,
      // GT-3.7: the one switch that makes the engine refuse to execute
      // anything from this workspace (src/core/hosted-mode.js). Set here and
      // nowhere else, so CLI users are unaffected.
      hosted: true,
      // GT-F.93: explicit option, else the worker's scope; undefined = trusted.
      ...(trust || scopedTrust() ? { trust: trust || scopedTrust() } : {}),
      // Pass-through hooks for budgets when the runner supports them.
      // `budgetMs` is the ONE option the runner reads (src/core/runner.js
      // `options.budgetMs` → _budgetExhausted): modules not yet started when
      // it runs out are reported in `summary.deferred` (not checked), never
      // as passed. `deadlineMs` / `timeBudgetMs` are not read by the runner;
      // until 2026-10-27 they were all this passed, so the hosted scan budget
      // (HOSTED_SCAN_BUDGET_MS) bounded nothing.
      ...(deadlineMs ? { deadlineMs, timeBudgetMs: Math.max(0, deadlineMs - Date.now()) } : {}),
      // `budgetMs` makes the engine STOP starting modules once the deadline
      // passes, reporting them as not checked. Always passed when there is a
      // deadline (GT-3.1, GT-3.12): every caller of this runner renders
      // `engineMeta.gateStatus` / `deferred` / `budget` as partial or not
      // checked, never as a pass (the worker's two jobs, /api/scan/run,
      // /api/scan/preview, the playground, POST /api/v1/scan and the paid
      // checkout job), so an api-host scan cannot outlive the queue's stuck
      // threshold un-time-boxed. It was an opt-in flag until every caller
      // rendered the cut; a new caller must render it too.
      ...(deadlineMs ? { budgetMs: Math.max(0, deadlineMs - Date.now()) } : {}),
      ...(typeof onModuleEnd === 'function' ? { onProgress: progressHook(onModuleEnd) } : {}),
    };

    // Save process.exitCode around the run — the CLI engine sets exitCode=1
    // when the gate is BLOCKED (designed for terminal usage). On serverless
    // and inside Node's test runner that leaks into the process and fails
    // the parent. We don't care about exitCode here; the summary already
    // carries gateStatus.
    const previousExitCode = process.exitCode;

    let summary;
    try {
      // mutation/chaos never run on the website-only scan flow (Bible
      // commitment — GitHub Action only, since neither module has a real
      // test runner / headless-browser environment to work with inside
      // this /tmp workspace: node_modules is never installed here, so
      // mutation.js's baseline `npm test` run fails before it can do
      // anything useful). suites.full/suites.nuclear (src/core/config.js)
      // still list them for the CI Action path — skipModules is the same
      // mechanism CI's own gatetest-full job already uses (--skip-module
      // mutation) to keep the main gate fast; reused here to keep the
      // website's paid scans honest about what actually ran.
      summary = await new GateTest(workspaceRoot, opts).init().runSuite(suite, {
        skipModules: [...new Set([...HOSTED_UNSAFE_MODULES, ...(Array.isArray(skipModules) ? skipModules : [])])],
      });
    } catch (err) {
      process.exitCode = previousExitCode;
      return {
        modules: [],
        totalIssues: 0,
        duration: Date.now() - started,
        engine: 'cli',
        engineMeta: { error: err.message || String(err), filesWritten: writeStats.filesWritten },
      };
    } finally {
      process.exitCode = previousExitCode;
    }

    const translated = translateSummary(summary);
    return {
      modules: translated.modules,
      totalIssues: translated.totalIssues,
      // Ranked, cross-module-deduped findings from src/core/finding-registry
      // (severity/confidence/file/line intact — the flat `details` strings
      // above lose all of that). Consumers render THIS when present.
      // Inside a public repository's worker job the records committed softening
      // hid ride along, flagged, so the executor attributes them to the change
      // (`inDiff`); the worker splits them back out (trust-context splitCarried).
      findings: [
        ...(Array.isArray(summary.findings) ? summary.findings.slice(0, 500) : []),
        ...(carriesSuppressed() ? carryAsFindings(summary.trust) : []),
      ],
      findingSummary: summary.findingSummary || null,
      // Root cause of a BLOCKED run (move 12), so the hosted PR comment can
      // say why — until 2026-10-15 it was dropped here and only the Action
      // comment ever carried one. Null on a passed run.
      rootCause: hostedRootCause(summary.rootCause, workspaceRoot),
      duration: Date.now() - started,
      engine: 'cli',
      engineMeta: {
        filesWritten: writeStats.filesWritten,
        filesSkipped: writeStats.filesSkipped,
        workspaceBytes: writeStats.bytesWritten,
        gateStatus: summary.gateStatus,
        // Modules the suite held back (mutation on `full`, etc.). Carried
        // so the PR comment can say what was NOT checked (move 17) instead
        // of letting "86 modules" read as "the whole engine ran".
        deferred: Array.isArray(summary.deferred) ? summary.deferred : [],
        // The budget cut as data (runner.js summary.budget: seconds, intended,
        // ran, deferredCount) — what gate-verdict.js builds the "partial, not
        // a pass" sentence from. Null when no budget was set.
        budget: summary.budget || null,
        // GT-F.93: whether the scan believed the repository's committed
        // softening and how much it applied or ignored, so the public comment
        // can show the exact count.
        trust: summary.trust || null,
      },
    };
  } finally {
    // Best-effort cleanup. Vercel /tmp is per-invocation anyway so this is
    // belt-and-braces — leftover files don't survive the function instance.
    try { fs.rmSync(workspaceRoot, { recursive: true, force: true }); }
    catch (err) { // error-ok — Vercel /tmp is per-invocation; leftover files don't survive instance teardown
      console.warn(`[cli-engine-runner] cleanup failed: ${err.message || err}`);
    }
  }
}

/**
 * The engine's `onProgress(event, payload)` → `onModuleEnd(envelope)`.
 * `module:end` carries the live TestResult; its toJSON() is the same shape
 * `summary.results` holds, so the streamed envelope and the final one match.
 */
function progressHook(onModuleEnd) {
  return (event, payload) => {
    if (event !== 'module:end' || !payload) return;
    const json = typeof payload.toJSON === 'function' ? payload.toJSON() : payload;
    onModuleEnd(translateResult(json));
  };
}

module.exports = {
  runFullEngine,
  translateResult,
  // Exposed for tests
  translateSummary,
  writeFilesToWorkspace,
  hasGitSegment,
  isPathSafe,
  hostedRootCause,
  DEFAULT_SUITE,
  MAX_WORKSPACE_BYTES,
  DETAIL_CAP_PER_MODULE, HOSTED_UNSAFE_MODULES };
