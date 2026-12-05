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
const { Worker } = require('worker_threads');
const { spawn } = require('child_process');
const { AsyncResource } = require('async_hooks');
// One definition of the env a hosted git child gets (no GIT_* from the box): src/core/hosted-mode.js.
const { hostedGitEnv } = require('../../../src/core/hosted-mode.js');
const { toPosix } = require('../../../src/core/repo-path.js');
const { normaliseCoverage } = require('../../../src/core/tree-coverage.js');
const { orderForHosted } = require('../../../src/core/hosted-priority.js');
const { OVERSIZE_READ_MAX_FILE_BYTES } = require('./oversize-read.js');
const { expandOneHop, repoWideModules, diffScopeSentence, diffScopeLimit } = require('../../../src/core/diff-scope.js');
const { bandCountsOfResult } = require('./severity-map');
const { scopedTrust, carriesSuppressed, carryAsFindings } = require('../../../src/core/trust-context.js');
const { loggedFailure } = require('./api-error');
const { partialEntries } = require('../../../src/core/not-checked.js');
const { stripWorkRoot } = require('./not-checked-copy'); const { skipFieldsOf } = require('./skip-reason');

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
const MESSAGE_CAP = 300;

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

function writeFilesToWorkspace(workspaceRoot, fileContents, maxBytes = MAX_WORKSPACE_BYTES) {
  let bytesWritten = 0;
  let filesWritten = 0;
  let filesSkipped = 0;
  let workspaceTruncated = false;
  let droppedByCap = 0;
  const droppedPaths = [];
  for (let idx = 0; idx < fileContents.length; idx += 1) {
    const { path: relPath, content } = fileContents[idx];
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
    if (bytesWritten + bytes > maxBytes) {
      if (!workspaceTruncated) {
        console.warn(`[cli-engine-runner] hit workspace size cap at ${filesWritten} files / ${bytesWritten} bytes`);
      }
      workspaceTruncated = true;
      for (let j = idx; j < fileContents.length; j += 1) {
        const dropped = fileContents[j];
        filesSkipped += 1;
        droppedByCap += 1;
        if (dropped && typeof dropped.path === 'string' && droppedPaths.length < 50) {
          droppedPaths.push(dropped.path);
        }
      }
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
  return { filesWritten, filesSkipped, bytesWritten, workspaceTruncated, droppedByCap, droppedPaths };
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
/**
 * Take the scan workspace root (`<tmpdir>/gatetest-scan-XXXXXX/`) off every string in the engine's result: an absolute
 * path under it is the customer's own repo-relative path with our prefix on. The REAL root is passed here (the one
 * mkdtemp returned), so exactly that prefix goes and nothing past it.
 * @param {unknown} value
 * @param {string} workspaceRoot
 */
/** The workspace root and its realpath twin (a macOS tmpdir is /var/... but resolves under /private). */
function rootsOf(workspaceRoot) {
  let real = workspaceRoot;
  try { real = fs.realpathSync(workspaceRoot); } catch { /* error-ok — the workspace may already be gone; the plain root still applies */ }
  return [workspaceRoot, real];
}

function relativiseResult(value, rootOrRoots, depth = 0) {
  const workspaceRoot = rootOrRoots;
  if (typeof value === 'string') return stripWorkRoot(value, workspaceRoot);
  if (depth > 6 || !value || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((v) => relativiseResult(v, workspaceRoot, depth + 1));
  const out = {};
  for (const [k, v] of Object.entries(value)) out[k] = relativiseResult(v, workspaceRoot, depth + 1);
  return out;
}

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
 * Engine text made safe to store in a jsonb row: a lone surrogate (a half of an emoji, from a cut or from the
 * source) is replaced with U+FFFD, because Postgres jsonb rejects the escape and one finding's text would fail
 * the whole result row. Well-formed text is returned unchanged.
 */
function wellFormed(text) {
  const s = String(text);
  return s.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '\uFFFD');
}

/**
 * Cut engine text to at most `max` UTF-16 units without splitting a surrogate pair (the one definition for every
 * stored cut in translateResult). Text within the cap is returned as it is (after wellFormed); a cut one ends
 * in `…` inside the cap when `mark` is true.
 */
function capText(text, max, mark = false) {
  const s = wellFormed(text);
  if (s.length <= max) return s;
  let end = mark ? max - 1 : max;
  const c = s.charCodeAt(end - 1);
  if (c >= 0xD800 && c <= 0xDBFF) end -= 1; // the cut would leave a high half alone
  return s.slice(0, end) + (mark ? '\u2026' : '');
}

/**
 * One failed engine check as `{ rule, severity, message, file, line }`. `file`/`line` are what the module
 * attached to the check (`c.file`, or `c.details.file` for the older nested shape); null when it attached
 * none (never guessed from the check name). The path is `/`-joined (repo-path.js, the one definition).
 */
function structuredFindingOf(c) {
  const nested = c.details && typeof c.details === 'object' && !Array.isArray(c.details) ? c.details : {};
  const rawFile = c.file || c.filePath || nested.file;
  const rawLine = Number(c.line || nested.line);
  const message = String(c.message || nested.message || c.name || '(no message)');
  return {
    rule: capText(c.name || '', 200, true),
    severity: ['error', 'warning', 'info'].includes(String(c.severity).toLowerCase()) ? String(c.severity).toLowerCase() : 'info',
    // 300 characters: a sentence for the fixer and the page (real messages measured: p90 148, max 223 of 63).
    // A stored row holds up to DETAIL_CAP_PER_MODULE findings per module, so an unbounded message would be unbounded row size.
    message: capText(message, MESSAGE_CAP, true),
    file: typeof rawFile === 'string' && rawFile ? wellFormed(toPosix(rawFile)) : null,
    line: Number.isInteger(rawLine) && rawLine > 0 ? rawLine : null,
  };
}

/**
 * One engine module result (`TestResult.toJSON()`) → one website envelope.
 *
 * The engine names its clean and info counts `passedChecks` and `infoFindings` (src/core/runner.js `toJSON`); the
 * names read until 2026-10-15 (`passed`, `info`) are a fallback for callers that hand-build the shape.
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

  // A module that THREW or timed out (runner.js `result.fail(err)`: status 'failed' plus `error`) and recorded no error
  // check did not complete: `crashed` says so (status is not reshaped), and `skipped` says it in words for the readers
  // that print a skip reason. Unstamped it would read as a module with nothing to check (Doctrine #1). One that throws
  // AFTER recording error checks is not stamped: the engine gate is BLOCKED on its findings.
  const crashed = r.status === 'failed' && errors === 0
    ? capText(r.error || 'module did not complete', 200)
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
      return wellFormed(`[${sev}] ${msg}${where}`);
    });
    if (failedChecks.length > DETAIL_CAP_PER_MODULE) {
      lines.push(
        `info: ${failedChecks.length - DETAIL_CAP_PER_MODULE} more finding(s) not shown — re-scan with the CLI for the full list (gatetest --module ${r.module} --reporter json)`
      );
    }
    details = lines;
  }

  // The same failed checks as structured records, beside `details` (which stays as it was: stored rows and
  // other readers depend on it). `details` flattens a finding to `[sev] <check name>` and drops the engine's
  // message and its file/line, so a reader that must know WHERE a finding is (the paid fix run) cannot get it
  // from there; it reads this instead. Same cap as `details`; a finding the engine gave no file for carries null.
  const findings = failedChecks.slice(0, DETAIL_CAP_PER_MODULE).map(structuredFindingOf);

  return {
    name: r.module || r.name || 'unknown',
    status,
    checks: totalChecksForModule,
    issues,
    duration: r.duration || 0,
    details,
    ...(findings.length > 0 ? { findings } : {}),
    bands: bandCountsOfResult(r),
    ...skipFieldsOf(r, totalChecksForModule === 0 && !crashed, status, capText),
    // A module that could not look here, or at part of its job (every partial marker, whatever it found beside it): the
    // reasons ride the envelope so the hosted verdict names them (gate-verdict.js notCheckedModulesOf).
    ...(crashed ? {} : notCheckedOf(r)),
    ...(crashed ? { crashed, ...(r.skipped || status !== 'skipped' ? {} : { skipped: `did not complete: ${crashed}` }) } : {}),
  };
}

const NOT_CHECKED_PARTS_MAX = 50;
const NOT_CHECKED_PART_CAP = 600; // long enough that the words naming the cause survive a long path

function notCheckedOf(r) {
  const entries = partialEntries(r.checks);
  if (entries.length === 0) return r.skipKind === 'not_checked' ? { notChecked: capText(r.skipped || r.error || 'not checked', 300) } : {};
  const reasons = entries.slice(0, NOT_CHECKED_PARTS_MAX).map((e) => capText(e.text, NOT_CHECKED_PART_CAP)); const kinds = entries.slice(0, NOT_CHECKED_PARTS_MAX).map((e) => e.kind);
  if (entries.length > NOT_CHECKED_PARTS_MAX) { reasons.push(`${entries.length - NOT_CHECKED_PARTS_MAX} more parts not checked`); kinds.push(null); }
  return { notChecked: reasons[0], notCheckedReasons: reasons, ...(kinds.some(Boolean) ? { notCheckedKinds: kinds } : {}) };
}

/** Registry names of every module the engine ships (src/core/registry.js, the one list). */
function engineModuleNames() {
  const { resolveEngineEntry } = require('./engine-entry-resolver.js');
  const registryPath = path.join(path.dirname(resolveEngineEntry()), 'core', 'registry.js');
  // eslint-disable-next-line global-require
  const { BUILT_IN_MODULES } = require(/* turbopackIgnore: true */ registryPath);
  return Object.keys(BUILT_IN_MODULES).filter((k) => typeof BUILT_IN_MODULES[k] === 'string');
}

/**
 * Validate a requested module list against the engine registry. An unknown
 * name, or one the hosted engine refuses to run (HOSTED_UNSAFE_MODULES), is an
 * error naming it: never dropped. `known` is injectable for tests only.
 *
 * @param {unknown} modules
 * @param {string[]} [known]
 * @returns {{ok: true, modules: string[]} | {ok: false, error: string}}
 */
function validateModuleList(modules, known) {
  if (!Array.isArray(modules) || modules.length === 0 || modules.some((m) => typeof m !== 'string' || !m)) {
    return { ok: false, error: 'modules must be a non-empty array of module names' };
  }
  let names;
  try { names = known || engineModuleNames(); } catch (err) { // error-ok — surfaced to the caller as a refusal, never a pass
    return { ok: false, error: `cannot validate modules: ${loggedFailure('cli-engine-runner', err, 'the engine registry could not be read')}` };
  }
  const unknown = modules.filter((m) => !names.includes(m));
  if (unknown.length > 0) return { ok: false, error: `unknown module(s): ${unknown.join(', ')}` };
  const unsafe = modules.filter((m) => HOSTED_UNSAFE_MODULES.includes(m));
  if (unsafe.length > 0) return { ok: false, error: `module(s) not runnable on the hosted engine: ${unsafe.join(', ')}` };
  return { ok: true, modules: [...new Set(modules)] };
}

/** What a module-scoped run was asked for, what ran, and what did not. */
function scopedModulesMeta(requested, rawResults, deferred) {
  // A name the registry lists but whose file is not installed comes back from
  // the runner as a FAILED `module:not-registered` check: it did not run.
  const ranNames = new Set(
    (Array.isArray(rawResults) ? rawResults : [])
      .filter((r) => r && !r.skipped && !(r.checks || []).some((c) => c && c.name === 'module:not-registered'))
      .map((r) => r.module)
  );
  const deferredNames = new Set((Array.isArray(deferred) ? deferred : []).map((d) => (d && d.module) || d));
  const modulesRan = requested.filter((m) => ranNames.has(m) && !deferredNames.has(m));
  return {
    modulesRequested: requested,
    modulesRan,
    modulesNotChecked: requested.filter((m) => !modulesRan.includes(m)),
  };
}

/**
 * What a diff-scoped run checked and did not (ADR-020). `repoWideChecks.ranWholeTree` are the
 * modules that cannot be narrowed by file: they read the whole tree and were held to the change
 * afterwards. `notRun` are modules the engine deferred (budget) that are repo-wide.
 */
function diffScopeMetaOf({ scope, base, summary, engine, filesInRepo, treeCapped = false, filesInTree = null, oversized = false, limit = null, deletedNotLookedFor = [] }) {
  const results = Array.isArray(summary.results) ? summary.results : [];
  const ran = results.filter((r) => !r.skipped).map((r) => r.module || r.name).filter(Boolean);
  const deferred = (Array.isArray(summary.deferred) ? summary.deferred : []).map((d) => (d && d.module) || d);
  const cfg = engine && engine.config && engine.config.config;
  const skipList = (cfg && cfg.incremental && cfg.incremental.skipList) || [];
  const instanceOf = (name) => (engine && engine.registry ? engine.registry.get(name) : null);
  const meta = {
    scope: 'diff',
    base,
    filesChecked: scope.scanSet.length,
    changedFiles: scope.changed.length,
    neighbourFiles: scope.neighbours.length,
    // A change over the diff-scope limit stays diff-scoped: every changed file was scanned and the
    // neighbours fill only what fits. Said plainly, never a silent narrowing (ADR-020 section 4).
    ...(oversized ? { oversized: true, limit } : {}),
    ...(Array.isArray(scope.deletedImporters) && scope.deletedImporters.length > 0 ? { deletedImporters: [...scope.deletedImporters] } : {}),
    ...(deletedNotLookedFor.length > 0 ? { deletedNotLookedFor: [...deletedNotLookedFor] } : {}),
    ...(scope.bounded ? { kind: 'bounded-neighbours', bounded: true, neighboursChecked: scope.neighbours.length, neighboursTotal: scope.neighboursTotal } : {}),
    // A capped tree (planDiffScope `treeCapped`): the files never read are not in `filesInRepo` here, so they
    // are named on their own, and neighbours were looked for only among the files read.
    ...(treeCapped && Number.isFinite(filesInTree) ? { treeCapped: true, filesRead: filesInRepo, filesInTree } : {}),
    filesNotChecked: Math.max(0, (treeCapped && Number.isFinite(filesInTree) ? filesInTree : filesInRepo) - scope.scanSet.length),
    repoWideChecks: {
      ranWholeTree: repoWideModules(ran, instanceOf, skipList),
      notRun: repoWideModules(deferred, instanceOf, skipList),
    },
  };
  return { ...meta, sentence: diffScopeSentence(meta) };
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
 * @param {string[]} [opts.modules]               run ONLY these registry names (validated by
 *   `validateModuleList`); absent = the suite, unchanged. `engineMeta` then carries
 *   `modulesRequested` / `modulesRan` / `modulesNotChecked`.
 * @param {string[]} [opts.licensedModules]        licensed module ids this run is entitled to
 *   (ADR-011, one option name end to end). Absent = the engine decides (not entitled);
 *   a licensed module not listed reports NOT CHECKED, never a pass.
 * @param {{ truncated?: boolean, filesAnalysed?: number, filesInRepo?: number, treePaths?: string[] }} [opts.coverage]
 *   the loader's coverage fact (`loadRepoFiles` `truncated`, `fileContents.length`, `paths.length`).
 *   When `truncated: true` the engine is told the tree is partial (src/core/tree-coverage.js): a
 *   check that would conclude something is ABSENT ("not in .env.example", "no route handler",
 *   "no .gitignore") reports NOT CHECKED with "N of M files read" instead of an error. Absent
 *   or not truncated = a complete tree, findings unchanged. `treePaths` (the loader's `paths`, the
 *   whole tree) lets a rule tell "absent" from "in the repository, not handed over" (the loader drops
 *   lockfiles, bundles and source maps even on a complete read; `presentButUnread`).
 * @param {{ base: string, changed: string[], treeCapped?: boolean, filesInTree?: number, oversized?: boolean, deleted?: string[], deletedNotLookedFor?: string[] }} [opts.diffScope]  run the engine's own diff mode (ADR-020):
 *   the changed files plus their direct importers and importees (diff-scope.js `expandOneHop`) are the
 *   scan set; repo-wide modules still run on the whole tree and are held to it. Absent = a full scan.
 *   The result's `engineMeta.diffScope` says what was and was not checked.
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
/**
 * Hosted parallel module execution is OFF by default. Measured 2026-11-20
 * (quick suite, this repo, one worker thread): serial 64.5 s, concurrency 2
 * 72.2 s, concurrency 4 70.0 s, finding set identical. Modules are CPU-bound
 * synchronous work, so in-thread concurrency has nothing to overlap.
 * `GATETEST_HOSTED_PARALLEL=<n>` (positive integer, max 32) opts in with that
 * concurrency; unset, empty, `0`, `off` or anything unparseable stays serial.
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {{ parallel: true, concurrency: number } | { parallel: false }}
 */
function hostedParallelOptions(env = process.env) {
  const raw = String((env && env.GATETEST_HOSTED_PARALLEL) || '').trim();
  const n = /^\d+$/.test(raw) ? parseInt(raw, 10) : 0;
  return n > 0 ? { parallel: true, concurrency: Math.min(32, n) } : { parallel: false };
}

async function runFullEngine({ fileContents, suite = DEFAULT_SUITE, deadlineMs, workspaceParent, skipModules = [], onModuleEnd, onModuleStart, trust, modules, licensedModules, coverage, diffScope, preparedWorkspace }) {
  // `preparedWorkspace` { root, writeStats }: the files are already on disk (the parent wrote them, so the child
  // process never holds a second serialized copy). The engine then owns `root` and removes it when it ends.
  const prepared = preparedWorkspace && typeof preparedWorkspace.root === 'string' && preparedWorkspace.writeStats ? preparedWorkspace : null;
  if (!prepared && !Array.isArray(fileContents)) {
    throw new TypeError('fileContents must be an array of { path, content }');
  }
  // `modules` absent: the suite runs exactly as before. Present: ONLY those
  // modules run, validated here too (the worker checks first; this is the
  // door nothing walks around).
  let requested = null;
  if (modules !== undefined && modules !== null) {
    const checked = validateModuleList(modules);
    if (!checked.ok) throw new TypeError(checked.error);
    requested = checked.modules;
  }
  const started = Date.now();
  let treeCoverage = normaliseCoverage(coverage);
  const parent = workspaceParent || os.tmpdir();
  const workspaceRoot = prepared ? prepared.root : fs.mkdtempSync(path.join(parent, 'gatetest-scan-'));

  try {
    // Materialise files.
    const writeStats = prepared ? prepared.writeStats : writeFilesToWorkspace(workspaceRoot, fileContents);
    if (writeStats && writeStats.workspaceTruncated) {
      treeCoverage = { ...(treeCoverage || {}), truncated: true, read: writeStats.filesWritten, total: fileContents.length };
    }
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
      // The reader never loads a file over its 1 MiB cap, except the changed text files the executor
      // fetched one by one (oversize-read.js); the engine's own 1 MiB ceiling would refuse exactly those.
      maxFileSizeOverride: OVERSIZE_READ_MAX_FILE_BYTES,
      // Opt-in bounded parallel modules (GATETEST_HOSTED_PARALLEL=<n>); off by default.
      ...hostedParallelOptions(),
      // GT-F.93: explicit option, else the worker's scope; undefined = trusted.
      ...(trust || scopedTrust() ? { trust: trust || scopedTrust() } : {}),
      // ADR-011: the hosted entitlement, from the scan's tier (no network call).
      ...(Array.isArray(licensedModules) ? { licensedModules: [...licensedModules] } : {}),
      // Tree coverage: a capped file read is declared to the engine so absence findings are not made
      // on files that were never fetched (src/core/tree-coverage.js, the one definition).
      ...(treeCoverage ? { coverage: treeCoverage } : {}),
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
      ...(typeof onModuleEnd === 'function' || typeof onModuleStart === 'function' ? { onProgress: progressHook(onModuleEnd, onModuleStart) } : {}),
    };

    // Save process.exitCode around the run — the CLI engine sets exitCode=1
    // when the gate is BLOCKED (designed for terminal usage). On serverless
    // and inside Node's test runner that leaks into the process and fails
    // the parent. We don't care about exitCode here; the summary already
    // carries gateStatus.
    const previousExitCode = process.exitCode;
    // ADR-020: the engine's diff mode over the changed files and their one-hop neighbours.
    let scope = null;
    if (diffScope && Array.isArray(diffScope.changed) && diffScope.changed.length > 0) {
      // A one-hop set over the limit is BOUNDED (every changed file plus the nearest neighbours, up to
      // the limit), not abandoned for a whole-repository run that nothing could attribute. A bounded
      // scope is DECLARED (diffScopeMetaOf: `kind: 'bounded-neighbours'`, "M of N one-hop neighbours
      // checked") and is a defined scan scope like the one-hop set itself, not a partial scan: modules
      // all ran over a stated file set, so it posts the normal status. The partial-never-success rule
      // (#9773) stays for scans where modules did not complete.
      scope = expandOneHop(workspaceRoot, diffScope.changed, { limit: diffScopeLimit(writeStats.filesWritten), deleted: Array.isArray(diffScope.deleted) ? diffScope.deleted : [] });
      opts.diffOnly = true;
      opts.changedFiles = scope.scanSet;
    }

    let summary;
    let summaryEngine = null;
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
      const engine = new GateTest(workspaceRoot, opts).init();
      summaryEngine = engine;
      summary = requested
        ? await engine.runModules(requested, { suite: null })
        : await engine.runSuite(suite, {
          skipModules: [...new Set([...HOSTED_UNSAFE_MODULES, ...(Array.isArray(skipModules) ? skipModules : [])])],
          orderModules: orderForHosted,
        });
    } catch (err) {
      process.exitCode = previousExitCode;
      return {
        modules: [],
        totalIssues: 0,
        duration: Date.now() - started,
        engine: 'cli',
        engineMeta: { error: loggedFailure('cli-engine-runner', err, 'the scan engine did not complete'), filesWritten: writeStats.filesWritten, ...(requested ? { modulesRequested: requested, modulesRan: [], modulesNotChecked: requested } : {}) },
      };
    } finally {
      process.exitCode = previousExitCode;
    }

    const translated = translateSummary(summary);
    const diffScopeMeta = scope ? diffScopeMetaOf({ scope, base: diffScope.base, summary, engine: summaryEngine, filesInRepo: writeStats.filesWritten, treeCapped: diffScope.treeCapped === true, filesInTree: diffScope.filesInTree, oversized: diffScope.oversized === true, deletedNotLookedFor: Array.isArray(diffScope.deletedNotLookedFor) ? diffScope.deletedNotLookedFor : [], limit: diffScopeLimit(writeStats.filesWritten) }) : null;
    return {
      modules: relativiseResult(translated.modules, rootsOf(workspaceRoot)),
      totalIssues: translated.totalIssues,
      // Ranked, cross-module-deduped findings from src/core/finding-registry
      // (severity/confidence/file/line intact — the flat `details` strings
      // above lose all of that). Consumers render THIS when present.
      // Inside a public repository's worker job the records committed softening
      // hid ride along, flagged, so the executor attributes them to the change
      // (`inDiff`); the worker splits them back out (trust-context splitCarried).
      findings: [
        ...(Array.isArray(summary.findings) ? relativiseResult(summary.findings.slice(0, 500), rootsOf(workspaceRoot)) : []),
        ...(carriesSuppressed() ? carryAsFindings(summary.trust) : []),
      ],
      findingSummary: summary.findingSummary || null,
      // Root cause of a BLOCKED run (move 12), so the hosted PR comment can
      // say why — until 2026-10-15 it was dropped here and only the Action
      // comment ever carried one. Null on a passed run.
      rootCause: hostedRootCause(summary.rootCause, workspaceRoot),
      // ADR-021 Stage 1: what rule standing did (grace, warned, not checked), for the PR comment.
      standing: summary.standing || null,
      duration: Date.now() - started,
      engine: 'cli',
      engineMeta: {
        filesWritten: writeStats.filesWritten,
        filesSkipped: writeStats.filesSkipped,
        workspaceBytes: writeStats.bytesWritten,
        ...(writeStats.workspaceTruncated ? { workspaceTruncated: true, droppedByCap: writeStats.droppedByCap, droppedPaths: writeStats.droppedPaths } : {}),
        gateStatus: summary.gateStatus,
        // ADR-020: non-null only for a diff-scoped run; every surface prints its sentence.
        ...(diffScopeMeta ? { diffScope: diffScopeMeta } : {}),
        // Non-null only for a run over a tree declared partial: absence checks were reported
        // as not checked, with the count (src/core/tree-coverage.js).
        coverage: summary.coverage || null,
        // Modules the suite held back (mutation on `full`, etc.). Carried
        // so the PR comment can say what was NOT checked (move 17) instead
        // of letting "86 modules" read as "the whole engine ran".
        deferred: Array.isArray(summary.deferred) ? summary.deferred : [],
        // The budget cut as data (runner.js summary.budget: seconds, intended,
        // ran, deferredCount) — what gate-verdict.js builds the "partial, not
        // a pass" sentence from. Always present on a real engine run: with no
        // time budget `seconds` is null and deferredCount 0 (a complete run
        // says so). A cut is `deferredCount > 0`, never mere presence.
        budget: summary.budget || null,
        // GT-F.93: whether the scan believed the repository's committed
        // softening and how much it applied or ignored, so the public comment
        // can show the exact count.
        trust: summary.trust || null,
        // Ignore lines that did nothing (parse failure, unknown module, matched
        // no finding): the PR comment says so instead of leaving a dead line looking live.
        ignoreWarnings: Array.isArray(summary.ignoreWarnings) ? summary.ignoreWarnings : [],
        ignoreNotJudged: Array.isArray(summary.ignoreNotJudged) ? summary.ignoreNotJudged : [],
        // A module-scoped run records what it was asked for and what ran, so a
        // named module that did not run reads "not checked", never a pass.
        ...(requested ? scopedModulesMeta(requested, summary.results, summary.deferred) : {}),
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
function moduleNameOf(payload) {
  const n = payload && (payload.module || payload.name);
  return typeof n === 'string' && n ? n : 'unknown';
}

function progressHook(onModuleEnd, onModuleStart) {
  return (event, payload) => {
    if (!payload) return;
    if (event === 'module:start' && typeof onModuleStart === 'function') {
      // The runner emits the live TestResult, whose module name is `.module` (it has no `.name`).
      onModuleStart(moduleNameOf(payload));
      return;
    }
    if (event !== 'module:end' || typeof onModuleEnd !== 'function') return;
    const json = typeof payload.toJSON === 'function' ? payload.toJSON() : payload;
    onModuleEnd(translateResult(json));
  };
}

const SLOWEST_SHOWN = 3;

/**
 * Per-call record of which module is running and how long each finished one took, so a worker that
 * is killed or dies can say WHICH module held it (Doctrine 1/6). Names and times only: never
 * findings, file contents or paths. Local to one runFullEngineOffThread call; nothing is shared
 * between scans.
 */
function makeProgressTracker(now = Date.now) {
  let inFlight = null;
  const finished = [];
  return {
    start(name) { inFlight = { name: String(name || '') || 'unknown', at: now() }; },
    /** `durationMs` is the engine's own measured duration (the envelope's); the clock is the fallback. */
    end(name, durationMs) {
      const at = inFlight && inFlight.name === name ? inFlight.at : now();
      const ms = typeof durationMs === 'number' && durationMs > 0 ? durationMs : now() - at;
      finished.push({ name: String(name || '') || 'unknown', ms });
      if (inFlight && inFlight.name === name) inFlight = null;
    },
    /** @returns {{inFlightModule: {name: string, seconds: number}|null, completedModules: number, slowestModules: {name: string, ms: number}[]}} */
    snapshot() {
      return {
        inFlightModule: inFlight ? { name: inFlight.name, seconds: Math.round((now() - inFlight.at) / 1000) } : null,
        completedModules: finished.length,
        slowestModules: [...finished].sort((a, b) => b.ms - a.ms).slice(0, SLOWEST_SHOWN),
      };
    },
  };
}

/** The short form folded into `err.threadKilled` and logged; '' when no module ever started. */
function progressSummary(snap) {
  if (!snap.inFlightModule && snap.completedModules === 0) return '';
  const parts = [];
  if (snap.inFlightModule) parts.push(`in flight: ${snap.inFlightModule.name} for ${snap.inFlightModule.seconds} s`);
  parts.push(`${snap.completedModules} modules finished`);
  if (snap.slowestModules.length) {
    parts.push(`slowest: ${snap.slowestModules.map((m) => `${m.name} ${m.ms < 1000 ? `${m.ms} ms` : `${Math.round(m.ms / 1000)} s`}`).join(', ')}`);
  }
  return parts.join('; ');
}

/**
 * Where the worker-thread entry (engine-thread.js) is on disk. Same problem
 * and same answer as engine-entry-resolver.js: the bundler moves this file, so
 * `__dirname` is right only for a direct require (the test suite), and the
 * Next server finds the source tree by its working directory (`next start`:
 * website/; the standalone output: .next/standalone/website, where
 * next.config.ts outputFileTracingIncludes puts the file).
 */
function engineThreadCandidates() {
  return [
    path.join(__dirname, 'engine-thread.js'),
    path.join(process.cwd(), 'app', 'lib', 'engine-thread.js'),
    path.join(process.cwd(), 'website', 'app', 'lib', 'engine-thread.js'),
  ];
}

/** @returns {string} absolute path of engine-thread.js; throws, naming every place tried */
function resolveEngineThreadScript() {
  const candidates = engineThreadCandidates();
  for (const candidate of candidates) {
    if (fs.existsSync(/* turbopackIgnore: true */ candidate)) return candidate;
  }
  throw new Error(`engine worker script not found. Tried:\n${candidates.map((c) => `  - ${c}`).join('\n')}`);
}

/** A finished run's result, as the worker returns it, with what only the parent's async scope knows. */
function adoptThreadResult(result, carry) {
  if (carry && result && Array.isArray(result.findings)) {
    const trust = result.engineMeta ? result.engineMeta.trust : null;
    result.findings = [...result.findings, ...carryAsFindings(trust)];
  }
  result.engineMeta = { ...(result.engineMeta || {}), thread: 'worker' };
  return result;
}

// How long past the scan's deadline a worker may still be running before it is killed. The
// engine stops STARTING modules at the deadline but never interrupts one in flight (the runner's
// per-module timeout is 120 s, src/core/runner.js DEFAULT_MODULE_TIMEOUT_MS), so a healthy scan can
// legitimately finish up to ~120 s late; 150 s adds the result hand-over. deadline + 150 s is also
// inside the queue's stuck threshold (scan-queue-store.js STUCK_RUNNING_MINUTES = budget + 6 min), so
// a wedged worker is ended and answered before its row is handed to a second worker.
const ENGINE_WORKER_KILL_GRACE_MS = 150_000;

// Old-generation heap limit for the worker. The web unit (infra/systemd/gatetest-web.service) has
// MemoryHigh=1536M (throttled past it) and MemoryMax=2G (the kernel kills the WHOLE web unit past
// it), and the queue drain runs two lanes. A 4,000-file scan measured 428 MB peak RSS for the whole
// process (2026-11-15), so a legitimate scan needs well under half of this limit. At 768 MB two
// runaway workers plus the web process (~300 MB) stay near 1.8 GB, under MemoryMax: V8 ends the
// worker with ERR_WORKER_OUT_OF_MEMORY instead of the cgroup killing the site.
const { ENGINE_WORKER_HEAP_MB_DEFAULT, maxWorkerHeapMb } = require('./scan-memory-budget.js');

/**
 * A heap limit in MB: a positive integer (a number or its decimal string), else the default.
 * @param {unknown} value
 * @returns {number}
 */
function engineWorkerHeapMb(value) {
  const text = typeof value === 'number' ? String(value) : typeof value === 'string' ? value.trim() : '';
  return /^[1-9][0-9]*$/.test(text) ? Number(text) : ENGINE_WORKER_HEAP_MB_DEFAULT;
}

/**
 * The limit a worker or child actually starts with. `explicit` (tests) is used as given. Otherwise
 * GATETEST_ENGINE_WORKER_HEAP_MB (positive integer, default 704), never above what the unit can hold at the
 * configured number of scan slots (scan-memory-budget.js maxWorkerHeapMb), nor above the live budget of THIS
 * box (scan-memory-live.js; 0 = the box cannot give a child the minimum). An override cannot put the sum of
 * limits past MemoryMax, and a unit file that was never installed keeps its old limits honestly.
 * @param {unknown} explicit
 * @param {Record<string, string|undefined>} [env]
 * @param {{childHeapMb: number}|null} [live]
 * @returns {number}
 */
function resolveWorkerHeapMb(explicit, env = process.env, live = null) {
  if (explicit !== undefined && explicit !== null) return engineWorkerHeapMb(explicit);
  // eslint-disable-next-line global-require
  const { scanConcurrency } = require('./scan-queue-store.js');
  // eslint-disable-next-line global-require
  const box = live || require('./scan-memory-live.js').liveMemoryBudget({ env });
  // The unit's own numbers first, then what THIS box really has (a unit file that was never installed keeps the old limits).
  return Math.min(engineWorkerHeapMb(env.GATETEST_ENGINE_WORKER_HEAP_MB), maxWorkerHeapMb(scanConcurrency(env)), box.childHeapMb);
}

/**
 * Milliseconds from now until a worker is killed: the scan's own deadline plus the grace, or, with
 * no deadline, the hosted scan budget (the one definition, scan-queue-store.js) plus the grace.
 */
function engineWorkerKillAfterMs(deadlineMs, graceMs) {
  // eslint-disable-next-line global-require
  const { HOSTED_SCAN_BUDGET_MS } = require('./scan-queue-store.js');
  const untilDeadline = Number.isFinite(deadlineMs) && deadlineMs > 0 ? deadlineMs - Date.now() : HOSTED_SCAN_BUDGET_MS;
  return Math.max(0, untilDeadline) + graceMs;
}

// Where engine runs went in THIS process since it started (per process, not shared across the
// box's processes; it resets on restart). For an operator surface such as /api/platform-status.
const threadCounts = { worker: 0, fallbackInline: 0, killedDeadline: 0, killedOutOfMemory: 0, workerCrashed: 0 };

/** @returns {{worker: number, fallbackInline: number, killedDeadline: number, killedOutOfMemory: number, workerCrashed: number}} per-process counters */
function engineThreadCountsPerProcess() {
  return { ...threadCounts };
}

/**
 * runFullEngine on a worker thread. Same options, same return, same rejections:
 * the engine's synchronous work (38 s for 4,000 files) no longer holds the web
 * process's event loop (ADR-010 interim; same process, same uid, same memory).
 * `result.engineMeta.thread` says where it ran: 'worker', or 'fallback-inline'
 * (with `threadFallbackReason`) when the worker could not START.
 *
 * Failure, never a silent pass:
 *   - the worker could not start (script missing from the bundle, spawn error,
 *     options not cloneable; nothing has run): the engine runs in-process, as
 *     before this change, with a console.error naming the reason and the flag
 *     above. Rejecting here would turn a bundling defect into a degraded
 *     runTier scan for every paying customer (the 2026-07-01 shape).
 *   - the worker died after it started (crash, heap limit, process.exit) or
 *     outlived its deadline plus ENGINE_WORKER_KILL_GRACE_MS (it is terminated):
 *     reject, with `err.threadKilled` naming the reason. Running the same input
 *     again on the web process's own thread could kill the web server;
 *     scan-engine-dispatch handles a rejection exactly like a runFullEngine
 *     throw (named in the log, runTier fallback, `engineUsed` says so, and it
 *     stores `engineMeta.threadKilled`), and module callbacks have already fired.
 *
 * `onModuleEnd` stays in this thread, called once per finished module in the
 * caller's async scope. Trust and the carry-suppressed scope are read HERE
 * (AsyncLocalStorage does not cross threads) and handed over explicitly.
 * `threadKillGraceMs` and `threadHeapMb` (internal, tests) replace ENGINE_WORKER_KILL_GRACE_MS and the heap limit.
 *
 * @param {Parameters<typeof runFullEngine>[0] & { threadKillGraceMs?: number, threadHeapMb?: number }} opts
 * @returns {ReturnType<typeof runFullEngine>}
 */
function runFullEngineOffThread(opts) {
  const { onModuleEnd, trust, threadKillGraceMs, threadHeapMb, ...rest } = opts || {};
  if (!Array.isArray(rest.fileContents)) {
    return Promise.reject(new TypeError('fileContents must be an array of { path, content }'));
  }
  const carry = carriesSuppressed();
  const effectiveTrust = trust || scopedTrust();
  const data = { ...rest, ...(effectiveTrust ? { trust: effectiveTrust } : {}) };
  const notify = typeof onModuleEnd === 'function' ? AsyncResource.bind(onModuleEnd) : null;
  // Runs in the caller's async scope (bound now), so the in-process engine sees the same trust and carry scope.
  const inline = AsyncResource.bind((reason) => {
    threadCounts.fallbackInline += 1;
    // eslint-disable-next-line no-console
    console.error(`[engine-thread] cannot run the engine on a worker thread (${reason}); running it in-process`);
    return runFullEngine({ ...rest, onModuleEnd, trust }).then((result) => {
      result.engineMeta = { ...(result.engineMeta || {}), thread: 'fallback-inline', threadFallbackReason: reason };
      return result;
    });
  });
  const killAfterMs = engineWorkerKillAfterMs(
    rest.deadlineMs,
    Number.isFinite(threadKillGraceMs) && threadKillGraceMs >= 0 ? threadKillGraceMs : ENGINE_WORKER_KILL_GRACE_MS,
  );

  return new Promise((resolve, reject) => {
    let worker;
    let ready = false;
    let settled = false;
    let killTimer = null;
    const progress = makeProgressTracker();
    // Adds the progress record to a kill/crash error and logs it once, so the journal names the slow module.
    const annotate = (err) => {
      const snap = progress.snapshot();
      Object.assign(err, snap);
      const text = progressSummary(snap);
      if (text) {
        err.threadKilled = `${err.threadKilled}; ${text}`;
        console.warn(`[engine-thread] ${err.threadKilled}`);
      }
      return err;
    };
    const settle = (fn) => {
      if (settled) return;
      settled = true;
      if (killTimer) clearTimeout(killTimer);
      // Always end the thread (an engine that left a timer open must not keep it alive), then answer.
      Promise.resolve(worker && worker.terminate())
        .catch((err) => { console.warn(`[engine-thread] terminate failed: ${err && err.message ? err.message : err}`); })
        .then(fn);
    };
    const killed = (counter, why) => {
      threadCounts[counter] += 1;
      const err = new Error(`engine worker thread ended before finishing: ${why}`);
      err.threadKilled = why;
      if (counter === 'killedOutOfMemory') err.threadOutOfMemory = true;
      return annotate(err);
    };
    const lost = (why, oom) => settle(() => {
      if (!ready) { inline(why).then(resolve, reject); return; }
      reject(killed(oom ? 'killedOutOfMemory' : 'workerCrashed', why));
    });

    try {
      // turbopackIgnore: the bundler would treat this as a bundled worker entry and fail on every
      // module the guessed path could be; the file is loaded by Node at runtime, from disk.
      worker = new Worker(/* turbopackIgnore: true */ resolveEngineThreadScript(), {
        workerData: data,
        resourceLimits: { maxOldGenerationSizeMb: Math.max(64, resolveWorkerHeapMb(threadHeapMb)) },
      });
    } catch (err) {
      settled = true;
      worker = undefined;
      inline(err && err.message ? err.message : String(err)).then(resolve, reject);
      return;
    }
    killTimer = setTimeout(() => {
      settle(() => {
        threadCounts.killedDeadline += 1;
        const err = new Error('engine worker exceeded its deadline: not checked');
        err.threadKilled = `no result ${Math.round(killAfterMs / 1000)} s after the scan started (deadline plus grace)`;
        reject(annotate(err));
      });
    }, killAfterMs);
    killTimer.unref();
    worker.on('message', (msg) => {
      if (!msg || settled) return;
      if (msg.type === 'ready') { ready = true; return; }
      if (msg.type === 'progress') { progress.start(msg.name); return; }
      if (msg.type === 'module') {
        if (msg.envelope && typeof msg.envelope.name === 'string') progress.end(msg.envelope.name, msg.envelope.duration);
        if (notify) {
          try { notify(msg.envelope); } catch { /* error-ok: a failing progress hook never stops the scan (as in-process) */ }
        }
        return;
      }
      if (msg.type === 'done') { settle(() => { threadCounts.worker += 1; resolve(adoptThreadResult(msg.result, carry)); }); return; }
      if (msg.type === 'error') {
        const Ctor = msg.name === 'TypeError' ? TypeError : Error;
        settle(() => reject(new Ctor(msg.message)));
      }
    });
    worker.on('error', (err) => lost(err && err.message ? err.message : String(err), Boolean(err) && err.code === 'ERR_WORKER_OUT_OF_MEMORY'));
    worker.on('messageerror', (err) => lost(`unreadable message: ${err && err.message ? err.message : err}`));
    worker.on('exit', (code) => lost(`exited with code ${code}`));
  });
}

// ---- The hosted engine as a child PROCESS (invariant: a scan-side failure never takes down, or runs inside, the web process) ----

/** What a child may see of the box's environment, by name. Everything else is dropped (no database URL, vault key,
 *  payment, git-host or admin credential). The AI key is added only for a tier whose suite calls a model
 *  (`allowAiKey`); `tests/scan-oom-isolation.test.js` checks the result against the reserved list. */
const ENGINE_CHILD_ENV_NAMES = Object.freeze([
  'PATH', 'LANG', 'LC_ALL', 'TZ', 'TMPDIR', 'NODE_ENV', 'NEXT_PUBLIC_BASE_URL', 'GATETEST_PUBLIC_BASE_URL',
  'GATETEST_HOSTED_PARALLEL', 'GATETEST_FIX_MODEL', 'GATETEST_CHEAP_MODEL', 'GATETEST_FALLBACK_MODEL',
  'GATETEST_INPUT_USD_PER_MTOK', 'GATETEST_OUTPUT_USD_PER_MTOK', 'GATETEST_FABLE_INPUT_USD_PER_MTOK', 'GATETEST_FABLE_OUTPUT_USD_PER_MTOK',
]);
const ENGINE_CHILD_AI_ENV_NAMES = Object.freeze(['ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_VERSION']);
const CHILD_STDERR_CAP_BYTES = 64 * 1024;
// Every line a child writes is bounded (engine-child.js MAX_LINE_BYTES); one longer than this is a hostile or broken child.
const CHILD_MAX_LINE_BYTES = 1024 * 1024;
const OOM_BANNER_RE = /heap out of memory|Reached heap limit|Allocation failed|Ineffective mark-compacts/;
// A kill or abort without the banner counts as memory when the child's last reported heap or RSS was this close to its limit.
const NEAR_LIMIT_RATIO = 0.6;
// After the child's exit, how long the pipe may still deliver its last lines before the exit is judged.
const EXIT_GRACE_MS = 250;
// Result trimming (child side), in this order: details per module, then findings, then engineMeta extras.
const RESULT_DETAILS_KEEP = 50;
const RESULT_FINDINGS_KEEP = 200;
const RESULT_LIMITS = Object.freeze({ modules: 2000, findings: 5000, details: 100000 });

/** @returns {Record<string,string>} the explicit environment of one engine child */
function engineChildEnv(env = process.env, allowAiKey = false) {
  const out = { GATETEST_NO_TELEMETRY: '1', GATETEST_NO_ARTIFACTS: '1' };
  for (const name of [...ENGINE_CHILD_ENV_NAMES, ...(allowAiKey ? ENGINE_CHILD_AI_ENV_NAMES : [])]) {
    if (typeof env[name] === 'string') out[name] = env[name];
  }
  if (!out.PATH) out.PATH = '/usr/bin:/bin';
  return out;
}

/**
 * Why a child's end was not a result, from how it ended. `ours`: this process killed it (deadline or settle).
 * `mem`: the last {heapUsed, rss} it reported. `heapMb`: its heap limit. `oomKillsRose`: the kernel's own oom_kill
 * counter for the cgroup rose between the child's start and end (scan-memory-live.js readOomKills).
 * Out of memory only on evidence: the V8 banner with an abort, or a SIGKILL / abort that came with the kernel's
 * counter rising or the last reported heap or RSS at or above NEAR_LIMIT_RATIO of the limit. An operator's
 * `kill -9`, a SIGSEGV, an exit code: crashed (retried).
 * @returns {'engine:out-of-memory'|'engine:crashed'}
 */
function classifyChildEnd({ code, signal, stderrTail, ours = false, mem = null, heapMb = 0, oomKillsRose = false }) {
  const abort = code === 134 || signal === 'SIGABRT';
  if (abort && OOM_BANNER_RE.test(stderrTail || '')) return 'engine:out-of-memory';
  if (ours) return 'engine:crashed';
  if (signal !== 'SIGKILL' && !abort) return 'engine:crashed';
  if (oomKillsRose) return 'engine:out-of-memory';
  const limit = heapMb * 1024 * 1024;
  if (mem && limit > 0 && (mem.heapUsed >= NEAR_LIMIT_RATIO * limit || mem.rss >= NEAR_LIMIT_RATIO * limit)) return 'engine:out-of-memory';
  return 'engine:crashed';
}

/**
 * The shape a result must have before the parent touches it. Plain object, bounded arrays, the keys the
 * dispatcher reads with the types it reads them as. Anything else is not a result.
 * @returns {{ok: true} | {ok: false, problem: string}}
 */
function validateEngineResult(r) {
  const bad = (problem) => ({ ok: false, problem });
  if (!r || typeof r !== 'object' || Array.isArray(r)) return bad('result is not an object');
  if (!Array.isArray(r.modules) || r.modules.length > RESULT_LIMITS.modules) return bad('modules is not a bounded array');
  for (const m of r.modules) {
    if (!m || typeof m !== 'object' || typeof m.name !== 'string') return bad('a module entry has no name');
    if (m.details !== undefined && (!Array.isArray(m.details) || m.details.length > RESULT_LIMITS.details)) return bad('module details are not a bounded array');
  }
  if (typeof r.totalIssues !== 'number' || !Number.isFinite(r.totalIssues)) return bad('totalIssues is not a number');
  if (r.findings !== undefined && (!Array.isArray(r.findings) || r.findings.length > RESULT_LIMITS.findings)) return bad('findings is not a bounded array');
  if (r.engineMeta !== undefined && (!r.engineMeta || typeof r.engineMeta !== 'object' || Array.isArray(r.engineMeta))) return bad('engineMeta is not an object');
  return { ok: true };
}

/** Structural tokens ( [ { , ) in a buffer, one pass, no allocation: the bound on what a parse can expand into. */
function countStructuralTokens(buf) {
  let n = 0;
  for (let i = 0; i < buf.length; i += 1) {
    const c = buf[i];
    if (c === 0x5b || c === 0x7b || c === 0x2c) n += 1;
  }
  return n;
}

/**
 * Read the child's result file the way a hostile child would be read: open with O_NOFOLLOW | O_NONBLOCK (a link is
 * refused, a FIFO cannot hang the parent), fstat the DESCRIPTOR (a regular file within the cap), read AT MOST cap + 1 bytes,
 * count structural tokens before parsing (a result is far sparser than `[{},{},...]` or a run of `[`), then parse.
 * @returns {{ok: true, value: object} | {ok: false, reason: 'engine:crashed'|'engine:result-too-large', why: string}}
 */
function readBoundedResult(resultPath, cap) {
  const fail = (reason, why) => ({ ok: false, reason, why });
  let fd;
  try {
    fd = fs.openSync(resultPath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  } catch (err) {
    // O_NOFOLLOW makes a link ELOOP; a missing file is ENOENT. No separate check before the open: the descriptor is what is judged.
    return fail('engine:crashed', err.code === 'ELOOP' ? 'the result is not a regular file (a link)' : `the result file cannot be opened: ${err.code || err.message}`);
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return fail('engine:crashed', 'the result is not a regular file');
    if (st.size > cap) return fail('engine:result-too-large', `the result file is ${st.size} bytes, over the ${cap} byte cap`);
    const buf = Buffer.allocUnsafe(Math.min(st.size, cap) + 1);
    let off = 0;
    while (off < buf.length) {
      const got = fs.readSync(fd, buf, off, buf.length - off, null);
      if (got === 0) break;
      off += got;
    }
    if (off > cap) return fail('engine:result-too-large', `the result file grew past the ${cap} byte cap while it was read`);
    const bytes = buf.subarray(0, off);
    const { RESULT_MAX_TOKENS, RESULT_MAX_TOKENS_PER_BYTE } = require('./scan-memory-budget.js'); // eslint-disable-line global-require
    const tokens = countStructuralTokens(bytes);
    if (tokens > Math.max(1000, Math.min(RESULT_MAX_TOKENS, RESULT_MAX_TOKENS_PER_BYTE * off))) {
      return fail('engine:crashed', `the result has ${tokens} structural tokens in ${off} bytes: not a plausible scan result`);
    }
    let value;
    try { value = JSON.parse(bytes.toString('utf8')); } catch (err) { return fail('engine:crashed', `the result file is not JSON: ${err.message}`); }
    const v = validateEngineResult(value);
    if (!v.ok) return fail('engine:crashed', `the result is malformed: ${v.problem}`);
    return { ok: true, value };
  } catch (err) {
    return fail('engine:crashed', `the result file could not be read: ${err.message}`);
  } finally {
    try { fs.closeSync(fd); } catch { /* error-ok: the descriptor is closed with the process otherwise */ }
  }
}

/**
 * The result as JSON text within `maxBytes`, trimmed in a stated order, or `{ tooLarge: true }`. Mutates `result`.
 * Order: (1) module details beyond RESULT_DETAILS_KEEP, (2) findings beyond RESULT_FINDINGS_KEEP,
 * (3) engineMeta extras (ignore lists, deferred beyond 50, coverage tree paths). What was cut is recorded in
 * `engineMeta.resultTruncated`, with a sentence the executor shows as the coverage note: never silent.
 * @returns {{text: string, bytes: number, truncated: object|null} | {tooLarge: true, bytes: number}}
 */
function boundEngineResult(result, maxBytes) {
  let text = JSON.stringify(result);
  let bytes = Buffer.byteLength(text);
  if (bytes <= maxBytes) return { text, bytes, truncated: null };
  const cut = { detailsCut: 0, findingsCut: 0, metaDropped: [] };
  const note = () => {
    result.engineMeta = { ...(result.engineMeta || {}) };
    result.engineMeta.resultTruncated = {
      ...cut,
      reason: 'The scan result was larger than the server accepts, so details beyond the first ' + RESULT_DETAILS_KEEP + ' per module, findings beyond ' + RESULT_FINDINGS_KEEP + ' and some run notes were cut. What the modules found is counted in full; the cut parts are not shown.',
    };
  };
  const measure = () => { note(); text = JSON.stringify(result); bytes = Buffer.byteLength(text); return bytes <= maxBytes; };
  for (const m of result.modules || []) {
    if (Array.isArray(m.details) && m.details.length > RESULT_DETAILS_KEEP) { cut.detailsCut += m.details.length - RESULT_DETAILS_KEEP; m.details = m.details.slice(0, RESULT_DETAILS_KEEP); }
  }
  if (measure()) return { text, bytes, truncated: cut };
  if (Array.isArray(result.findings) && result.findings.length > RESULT_FINDINGS_KEEP) { cut.findingsCut = result.findings.length - RESULT_FINDINGS_KEEP; result.findings = result.findings.slice(0, RESULT_FINDINGS_KEEP); }
  if (measure()) return { text, bytes, truncated: cut };
  const meta = result.engineMeta || {};
  for (const key of ['ignoreWarnings', 'ignoreNotJudged', 'coverage', 'standing']) {
    if (meta[key] !== undefined) { delete meta[key]; cut.metaDropped.push(key); }
  }
  if (Array.isArray(meta.deferred) && meta.deferred.length > 50) { cut.metaDropped.push('deferred'); meta.deferred = meta.deferred.slice(0, 50); }
  if (measure()) return { text, bytes, truncated: cut };
  return { tooLarge: true, bytes };
}

function engineChildCandidates() {
  return [
    path.join(__dirname, 'engine-child.js'),
    path.join(process.cwd(), 'app', 'lib', 'engine-child.js'),
    path.join(process.cwd(), 'website', 'app', 'lib', 'engine-child.js'),
  ];
}

/** @returns {string} absolute path of engine-child.js; throws, naming every place tried */
function resolveEngineChildScript() {
  const candidates = engineChildCandidates();
  for (const candidate of candidates) {
    if (fs.existsSync(/* turbopackIgnore: true */ candidate)) return candidate;
  }
  throw new Error(`engine child script not found. Tried:\n${candidates.map((c) => `  - ${c}`).join('\n')}`);
}

// Live children of THIS process, on globalThis (Next bundles one copy of a module per route; scan-shutdown.js,
// 2026-11-19). A web exit kills every child's process group; a child also exits when its stdin closes.
const CHILDREN_KEY = Symbol.for('gatetest.engine-children');
const WAITERS_KEY = Symbol.for('gatetest.engine-child-waiters');
function killGroup(child) {
  try { process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch { /* error-ok: already gone */ } }
}
function liveChildren() {
  if (!globalThis[CHILDREN_KEY]) {
    globalThis[CHILDREN_KEY] = new Set();
    process.on('exit', () => { for (const c of globalThis[CHILDREN_KEY]) killGroup(c); });
  }
  return globalThis[CHILDREN_KEY];
}

/** @returns {number} engine children alive in this process (an operator and test surface) */
function engineChildCount() { return liveChildren().size; }

/** Resolves when a child ends, so a scan held back by the concurrency plan can plan again. */
function waitForChildSlot(untilMs) {
  const slot = new Promise((resolve) => { (globalThis[WAITERS_KEY] = globalThis[WAITERS_KEY] || []).push(resolve); });
  if (!Number.isFinite(untilMs)) return slot;
  // Bounded by the caller's deadline: 'busy' when it passes first, so a scan is never held past its own time budget.
  let timer;
  const expiry = new Promise((resolve) => { timer = setTimeout(() => resolve('busy'), Math.max(0, untilMs - Date.now())); });
  return Promise.race([slot, expiry]).finally(() => clearTimeout(timer));
}
/** Children of one lane alive in this process ('interactive' = a visitor's free scan; anything else = queue/paid). */
function laneChildCount(interactive) {
  let n = 0;
  for (const c of liveChildren()) if ((c.gtInteractive === true) === interactive) n += 1;
  return n;
}
function releaseWaiters() {
  const w = globalThis[WAITERS_KEY] || [];
  globalThis[WAITERS_KEY] = [];
  for (const resolve of w) resolve();
}

/** True while this process is shutting down (scan-shutdown.js: the deploy restart's SIGTERM). */
function processIsStopping() {
  try { return require('./scan-shutdown.js').isStopping(); } catch { return false; } // eslint-disable-line global-require
}

/** An Error carrying the hosted-engine reason (scan-memory-budget.js ENGINE_REASONS) and why, for the dispatcher. */
function engineError(reason, why) {
  const err = new Error(`engine child process did not finish: ${why}`);
  err.engineReason = reason;
  err.threadKilled = why;
  if (reason === 'engine:out-of-memory') err.threadOutOfMemory = true;
  return err;
}

/** A line reader with a hard bound on a line: bytes without a newline past `maxLine` call onOverflow once. */
function makeLineReader(maxLine, onLine, onOverflow) {
  let pending = '';
  let dead = false;
  return (chunk) => {
    if (dead) return;
    pending += chunk;
    let nl = pending.indexOf('\n');
    while (nl !== -1) {
      const line = pending.slice(0, nl);
      pending = pending.slice(nl + 1);
      if (line.length > maxLine) { dead = true; onOverflow(); return; }
      if (line) onLine(line);
      nl = pending.indexOf('\n');
    }
    if (pending.length > maxLine) { dead = true; pending = ''; onOverflow(); }
  };
}

/**
 * runFullEngine in a child process with its own heap limit. Same options and return as runFullEngineOffThread;
 * `result.engineMeta.thread` reads 'process'. The files are written to the job's own directory by THIS process
 * and the child is sent only a path; the child writes its result to a file in that directory (capped, trimmed in
 * a stated order) and says so on a bounded line protocol (engine-child.js): no file text and no result ever
 * travels a message channel, and no message is parsed before its length is bounded.
 *
 * It NEVER runs the engine in this process. Every way a child can fail to answer rejects with `err.engineReason`:
 *   engine:out-of-memory   V8 banner with an abort, or a SIGKILL / abort with the kernel's oom_kill counter up or the
 *                          child's last heap or RSS near its limit (an operator's kill -9 is `crashed`)
 *   engine:timeout         the deadline plus grace passed (this process killed the child)
 *   engine:could-not-start spawn failed, the script is missing, the child died or errored before it was ready
 *   engine:result-too-large the child's result would not fit its cap even trimmed, or the file broke the cap
 *   engine:memory-budget   the live plan (scan-memory-live.js) cannot give a child the minimum heap right now
 *   engine:crashed         any other signal, exit code, over-long line, malformed message or unreadable result
 * While this process is shutting down an abnormal end does not settle at all: the shutdown hands the row back
 * with its attempt (scan-shutdown.js releaseForShutdown), exactly as an in-process scan was abandoned.
 * A message handler that throws is a crashed child, once. Options for tests: `threadHeapMb`, `threadKillGraceMs`,
 * `resultMaxBytes`, `threadExecPath`, `threadPlan` (a function returning a plan), `oomKillReader`.
 * @param {Parameters<typeof runFullEngine>[0] & { threadKillGraceMs?: number, threadHeapMb?: number, allowAiKey?: boolean, resultMaxBytes?: number, threadExecPath?: string, threadPlan?: Function, oomKillReader?: Function }} opts
 * @returns {ReturnType<typeof runFullEngine>}
 */
async function runFullEngineInChildOnce(opts) {
  const { onModuleEnd, trust, interactive: interactiveLane, threadKillGraceMs, threadHeapMb, allowAiKey, resultMaxBytes, threadExecPath, threadPlan, oomKillReader, fileContents, ...rest } = opts || {};
  if (!Array.isArray(fileContents)) throw new TypeError('fileContents must be an array of { path, content }');
  const live = require('./scan-memory-live.js'); // eslint-disable-line global-require
  // Plan now, at this scan's start: the web process's RSS and the cgroup's limits as they are, how many children may
  // run at once, and how large this one's heap may be. A scan the plan cannot place waits for a child to end (it does
  // not use an attempt); a plan with no room at all defers the scan (engine:memory-budget, retried by the queue).
  // A spent budget never starts a child: the engine would defer every module and answer "0 modules" (doctrine 1).
  const spent = () => Number.isFinite(rest.deadlineMs) && rest.deadlineMs - Date.now() <= 0;
  if (spent()) throw engineError('engine:busy', 'no time left to start a scan: the deadline passed before an engine slot was free');
  let heapMb;
  if (threadHeapMb !== undefined && threadHeapMb !== null) {
    heapMb = engineWorkerHeapMb(threadHeapMb);
  } else {
    const { laneChildLimit } = require('./scan-memory-budget.js'); // eslint-disable-line global-require
    const interactive = interactiveLane === true;
    for (;;) {
      if (spent()) throw engineError('engine:busy', 'no time left to start a scan: the deadline passed before an engine slot was free');
      const plan = typeof threadPlan === 'function' ? threadPlan() : live.liveMemoryBudget();
      if (plan.childHeapMb < 1) { threadCounts.workerCrashed += 1; throw engineError('engine:memory-budget', `no engine child can be given the minimum heap (web RSS ${plan.webRssMb} MB, cgroup high ${plan.cgroupHighMb} MB, max ${plan.cgroupMaxMb} MB)`); }
      // Interactive: any free slot. Queue: its own lane stops one short, so a visitor always has a slot.
      const fits = interactive
        ? engineChildCount() < plan.concurrent
        : engineChildCount() < plan.concurrent && laneChildCount(false) < laneChildLimit(plan.concurrent, false);
      if (fits) { heapMb = plan.childHeapMb; break; }
      if (await waitForChildSlot(rest.deadlineMs) === 'busy') throw engineError('engine:busy', 'every engine slot was held until the scan deadline');
    }
  }
  const carry = carriesSuppressed();
  const effectiveTrust = trust || scopedTrust();
  const notify = typeof onModuleEnd === 'function' ? AsyncResource.bind(onModuleEnd) : null;
  const { RESULT_MAX_BYTES } = require('./scan-memory-budget.js'); // eslint-disable-line global-require
  const cap = Number.isInteger(resultMaxBytes) && resultMaxBytes > 0 ? resultMaxBytes : RESULT_MAX_BYTES;
  const killAfterMs = engineWorkerKillAfterMs(rest.deadlineMs, Number.isFinite(threadKillGraceMs) && threadKillGraceMs >= 0 ? threadKillGraceMs : ENGINE_WORKER_KILL_GRACE_MS);
  const readKills = typeof oomKillReader === 'function' ? oomKillReader : () => live.readOomKills();
  // Job directories a dead web process left behind (PrivateTmp also clears them when the unit stops): once per process.
  if (!globalThis[Symbol.for('gatetest.engine-job-sweep')]) { globalThis[Symbol.for('gatetest.engine-job-sweep')] = true; live.sweepOrphanJobDirs(); }

  return new Promise((resolve, reject) => {
    let child;
    let job;
    let jobDir = null;
    let ready = false;
    let settled = false;
    let ours = false;
    let killTimer = null;
    let exitTimer = null;
    let stderrTail = '';
    let lastMem = null;
    let exitInfo = null;
    const killsBefore = readKills();
    const progress = makeProgressTracker();
    const annotate = (err) => {
      const snap = progress.snapshot();
      Object.assign(err, snap, { childHeapMb: heapMb });
      const mem = lastMem ? `; last child memory ${Math.round(lastMem.heapUsed / 1048576)} MB heap, ${Math.round(lastMem.rss / 1048576)} MB rss of a ${heapMb} MB limit` : '';
      const text = progressSummary(snap);
      err.threadKilled = `${err.threadKilled}${text ? `; ${text}` : ''}${mem}`;
      console.warn(`[engine-child] ${err.engineReason}: ${err.threadKilled}`);
      return err;
    };
    const cleanup = () => {
      if (killTimer) clearTimeout(killTimer);
      if (exitTimer) clearTimeout(exitTimer);
      if (child) {
        ours = true;
        killGroup(child); // the child and anything it spawned (a grandchild holding a pipe cannot outlive the scan)
        try { child.stdin.destroy(); } catch { /* error-ok: already closed */ }
        liveChildren().delete(child);
        releaseWaiters();
      }
      if (jobDir) { try { fs.rmSync(jobDir, { recursive: true, force: true }); } catch { /* error-ok: the job directory is under the temp dir; the OS clears it */ } }
    };
    const settle = (fn) => {
      if (settled) return;
      settled = true;
      let outcome;
      try { outcome = fn(); } catch (err) { outcome = () => reject(engineError('engine:crashed', `settling failed: ${err && err.message ? err.message : err}`)); }
      cleanup();
      if (typeof outcome === 'function') outcome();
    };
    const fail = (reason, why) => {
      if (settled) return;
      if (processIsStopping()) {
        // The deploy's SIGTERM reaches the whole control group. The shutdown (scan-shutdown.js) hands this scan's row back
        // with its attempt; settling here would race it into a consumed attempt. Clean up and say nothing more.
        settled = true;
        cleanup();
        console.warn(`[engine-child] ${reason}: ${why}; the process is shutting down, the queue row is released with its attempt`);
        return;
      }
      settle(() => {
        if (reason === 'engine:out-of-memory') threadCounts.killedOutOfMemory += 1;
        else if (reason === 'engine:timeout') threadCounts.killedDeadline += 1;
        else threadCounts.workerCrashed += 1;
        const err = annotate(engineError(reason, why));
        return () => reject(err);
      });
    };
    // Every handler goes through here: nothing a child sends or does may escape as an exception.
    const guard = (fn) => (...args) => {
      try { fn(...args); } catch (err) { fail('engine:crashed', `a handler threw: ${err && err.message ? err.message : err}`); }
    };

    const finish = (msg) => {
      const resultPath = path.join(jobDir, 'result.json');
      if (!msg || msg.path !== resultPath || !Number.isInteger(msg.bytes) || msg.bytes < 0) return fail('engine:crashed', 'the child announced a result it did not describe');
      if (msg.bytes > cap) return fail('engine:result-too-large', `the child announced ${msg.bytes} bytes over the ${cap} byte cap`);
      const read = readBoundedResult(resultPath, cap);
      if (!read.ok) return fail(read.reason, read.why);
      return settle(() => {
        threadCounts.worker += 1;
        const r = adoptThreadResult(read.value, carry);
        r.engineMeta.thread = 'process';
        return () => resolve(r);
      });
    };

    const onLine = (line) => {
      if (settled) return;
      let msg;
      try { msg = JSON.parse(line); } catch { fail('engine:crashed', 'the child wrote a line that is not JSON'); return; }
      if (!msg || typeof msg !== 'object' || typeof msg.type !== 'string') { fail('engine:crashed', 'the child sent a message with no type'); return; }
      if (msg.mem && typeof msg.mem.heapUsed === 'number' && typeof msg.mem.rss === 'number') lastMem = { heapUsed: msg.mem.heapUsed, rss: msg.mem.rss };
      if (msg.type === 'ready') { ready = true; return; }
      if (msg.type === 'mem') return;
      if (msg.type === 'progress') { progress.start(msg.name); return; }
      if (msg.type === 'module') {
        if (msg.envelope && typeof msg.envelope.name === 'string') progress.end(msg.envelope.name, msg.envelope.duration);
        if (notify) {
          try { notify(msg.envelope); } catch { /* error-ok: a failing progress hook never stops the scan (as in-process) */ }
        }
        return;
      }
      if (msg.type === 'done') { finish(msg); return; }
      if (msg.type === 'result-too-large') { fail('engine:result-too-large', `the child's result was ${Number(msg.bytes) || 0} bytes, over the ${cap} byte cap even trimmed`); return; }
      if (msg.type === 'error') { fail('engine:crashed', `the engine threw: ${String(msg.message).slice(0, 300)}`); return; }
      fail('engine:crashed', `the child sent an unknown message type "${String(msg.type).slice(0, 40)}"`);
    };

    const judgeExit = () => {
      if (settled || !exitInfo) return;
      const { code, signal } = exitInfo;
      const how = signal ? `killed by ${signal}` : `exited with code ${code}`;
      if (!ready) { fail('engine:could-not-start', `the child ${how} before it was ready${stderrTail ? ` (${stderrTail.trim().split('\n').pop().slice(0, 200)})` : ''}`); return; }
      const killsAfter = readKills();
      const oomKillsRose = typeof killsBefore === 'number' && typeof killsAfter === 'number' && killsAfter > killsBefore;
      fail(classifyChildEnd({ code, signal, stderrTail, ours, mem: lastMem, heapMb, oomKillsRose }), `${how}${OOM_BANNER_RE.test(stderrTail) ? ' (V8 out-of-memory banner)' : ''}${oomKillsRose ? ' (the cgroup oom_kill counter rose)' : ''}`);
    };

    try {
      jobDir = fs.mkdtempSync(path.join(os.tmpdir(), `gatetest-job-${Date.now()}-`)); // the time is in the name: sweepOrphanJobDirs reads the age from it
      const root = path.join(jobDir, 'ws');
      fs.mkdirSync(root);
      const writeStats = writeFilesToWorkspace(root, fileContents);
      // Own process group (detached) so a kill reaches the child's own children; stdio: stdin carries the job line and
      // then stays open as the liveness channel, fd 3 is the child's bounded line protocol, stderr is capped here.
      child = spawn(threadExecPath || process.execPath, [`--max-old-space-size=${heapMb}`, resolveEngineChildScript(), '--engine-child'], {
        env: engineChildEnv(process.env, allowAiKey === true),
        stdio: ['pipe', 'ignore', 'pipe', 'pipe'],
        detached: true,
      });
      job = { ...rest, ...(effectiveTrust ? { trust: effectiveTrust } : {}), preparedWorkspace: { root, writeStats }, resultPath: path.join(jobDir, 'result.json'), resultMaxBytes: cap, heapMb };
    } catch (err) {
      settled = true;
      cleanup();
      threadCounts.workerCrashed += 1;
      reject(annotate(engineError('engine:could-not-start', err && err.message ? err.message : String(err))));
      return;
    }
    child.gtInteractive = interactiveLane === true;
    liveChildren().add(child);
    child.stderr.on('data', guard((d) => { stderrTail = (stderrTail + d.toString('utf8')).slice(-CHILD_STDERR_CAP_BYTES); }));
    child.stderr.on('error', guard(() => {}));
    child.stdin.on('error', guard(() => {})); // a child that is already gone: the exit event judges it
    const reader = makeLineReader(CHILD_MAX_LINE_BYTES, guard(onLine), guard(() => fail('engine:crashed', `the child wrote a line over ${CHILD_MAX_LINE_BYTES} bytes`)));
    child.stdio[3].setEncoding('utf8');
    child.stdio[3].on('data', guard(reader));
    child.stdio[3].on('error', guard(() => {}));
    killTimer = setTimeout(guard(() => fail('engine:timeout', `no result ${Math.round(killAfterMs / 1000)} s after the scan started (deadline plus grace)`)), killAfterMs);
    killTimer.unref();
    child.stdin.write(`${JSON.stringify(job)}\n`);
    child.on('error', guard((err) => fail(ready ? 'engine:crashed' : 'engine:could-not-start', err && err.message ? err.message : String(err))));
    // 'exit' judges the child even when a grandchild holds a pipe open (then 'close' never comes); the short grace lets
    // the child's last lines on fd 3 arrive first, and 'close' (all pipes ended) judges at once.
    child.on('exit', guard((code, signal) => { exitInfo = { code, signal }; exitTimer = setTimeout(guard(judgeExit), EXIT_GRACE_MS); }));
    child.on('close', guard((code, signal) => { exitInfo = exitInfo || { code, signal }; judgeExit(); }));
  });
}

/** The reason a module the engine child died in is reported as not checked. */
const OOM_NOT_CHECKED_REASON = 'out of memory';

/** The module list for the retry without `name`: `skipModules` for a suite run, the filtered list for a module-scoped run. */
function retryOptionsWithout(opts, name) {
  if (Array.isArray(opts.modules)) {
    const left = opts.modules.filter((m) => m !== name);
    return left.length > 0 ? { ...opts, modules: left } : null;
  }
  return { ...opts, skipModules: [...new Set([...(Array.isArray(opts.skipModules) ? opts.skipModules : []), name])] };
}

/**
 * The envelope a skipped-for-memory module wears: skipped, NOT CHECKED with its reason. `crashed` is what makes the verdict
 * read the run as partial (gate-verdict.js crashedModulesOf: never a green tick, never a failed scan); `notChecked` is the
 * same reason for readers of the not-checked list.
 */
function oomNotCheckedEnvelope(name) {
  return { name, status: 'skipped', checks: 0, issues: 0, duration: 0, details: [], bands: bandCountsOfResult({}), skipped: `not checked: ${OOM_NOT_CHECKED_REASON}`, notChecked: OOM_NOT_CHECKED_REASON, crashed: OOM_NOT_CHECKED_REASON };
}

/**
 * runFullEngineInChild with one honest retry. A child that dies of memory while a module is in flight loses the whole
 * scan, though that module is the one at fault. When the child's own progress events name it, run once more WITHOUT it
 * and report it as NOT CHECKED ("out of memory"): never a pass, and the other modules' results stand. The retry is
 * once: a second out-of-memory (or any other failure) rejects with its own `engineReason`, exactly as before (the
 * executor turns it into a not-checked or retried result). No module in flight (the child died before the first
 * module started) is not retried: nothing to skip.
 * @type {typeof runFullEngineInChildOnce}
 */
async function runFullEngineInChild(opts) {
  const seen = new Set();
  const first = { ...opts, ...(typeof (opts && opts.onModuleEnd) === 'function' ? { onModuleEnd: (e) => { if (e && e.name) seen.add(e.name); return opts.onModuleEnd(e); } } : {}) };
  try {
    return await runFullEngineInChildOnce(first);
  } catch (err) {
    const name = err && err.engineReason === 'engine:out-of-memory' && err.inFlightModule ? String(err.inFlightModule.name || '') : '';
    const retry = name && name !== 'unknown' ? retryOptionsWithout(opts, name) : null;
    if (!retry) throw err;
    console.warn(`[engine-child] out of memory in ${name}; retrying once without it (it will be reported as not checked)`);
    // A streaming caller already saw the modules the first attempt finished: not told twice.
    if (typeof retry.onModuleEnd === 'function') retry.onModuleEnd = (e) => { if (!(e && seen.has(e.name))) opts.onModuleEnd(e); };
    let result;
    try {
      result = await runFullEngineInChildOnce(retry);
    } catch (second) {
      if (second && typeof second === 'object') second.firstAttemptOutOfMemoryIn = name;
      throw second;
    }
    const envelope = oomNotCheckedEnvelope(name);
    if (typeof opts.onModuleEnd === 'function') { try { opts.onModuleEnd(envelope); } catch { /* error-ok: a failing progress hook never stops the scan */ } }
    result.modules = [...(Array.isArray(result.modules) ? result.modules : []), envelope];
    result.engineMeta = { ...(result.engineMeta || {}), outOfMemory: { modules: [name], reason: OOM_NOT_CHECKED_REASON, retried: true } };
    return result;
  }
}

module.exports = {
  runFullEngine,
  hostedParallelOptions,
  runFullEngineOffThread,
  runFullEngineInChild,
  runFullEngineInChildOnce,
  oomNotCheckedEnvelope,
  OOM_NOT_CHECKED_REASON,
  resolveEngineChildScript,
  engineChildEnv,
  readBoundedResult,
  countStructuralTokens,
  makeLineReader,
  classifyChildEnd,
  validateEngineResult,
  boundEngineResult,
  writeFilesToWorkspace,
  engineChildCount,
  laneChildCount,
  ENGINE_CHILD_ENV_NAMES,
  ENGINE_CHILD_AI_ENV_NAMES,
  resolveEngineThreadScript,
  engineThreadCountsPerProcess,
  engineWorkerHeapMb,
  resolveWorkerHeapMb,
  engineWorkerKillAfterMs,
  ENGINE_WORKER_KILL_GRACE_MS,
  ENGINE_WORKER_HEAP_MB_DEFAULT,
  validateModuleList,
  scopedModulesMeta,
  translateResult,
  capText,
  // Exposed for tests
  progressHook,
  makeProgressTracker,
  progressSummary,
  translateSummary,
  writeFilesToWorkspace,
  hasGitSegment,
  isPathSafe,
  hostedRootCause,
  DEFAULT_SUITE,
  MAX_WORKSPACE_BYTES,
  DETAIL_CAP_PER_MODULE, HOSTED_UNSAFE_MODULES };
