'use strict';
/**
 * Repo-wide baseline — "only fail on NEW issues" (Known Issue #66).
 *
 * The classic SAST adoption killer: a team turns the scanner on against a
 * mature repo and eats years of backlog on day one. Diff-scoped scans
 * (--diff/--pr) cover changed files, but nothing let a team run the FULL
 * suite repo-wide and still only block on regressions.
 *
 * `gatetest --baseline` snapshots every current unsuppressed finding into a
 * committable file (.gatetest/baseline.json). Subsequent runs mark any
 * finding whose fingerprint is in the snapshot as suppressed
 * (suppressReason: 'baseline') — same pathway as .gatetestignore, so
 * baselined findings are excluded from the gate decision and every count,
 * but stay visible and auditable. Fixing a baselined finding is free;
 * REINTRODUCING one after it disappears re-blocks only when the baseline
 * is refreshed (documented behaviour — refresh on green).
 *
 * Fingerprints are deliberately human-readable plaintext (module::check::file
 * with volatile line/column segments stripped) — the file is meant to be
 * committed and reviewed in a PR, and "what exactly did we grandfather?"
 * should be answerable by reading it.
 */

const fs = require('fs');
const path = require('path');
const { repoRelative, toPosix } = require('./repo-path');
const { resolveCommittedRoot } = require('./report-paths');
const { ruleIdentity } = require('./rule-identity');

const BASELINE_FILENAME = 'baseline.json';
const BASELINE_VERSION = 2;

/**
 * The baseline is a COMMITTED input, so it is read from and written to
 * `<project>/.gatetest/baseline.json` whatever `--report-dir` /
 * `GATETEST_REPORT_DIR` say (`resolveCommittedRoot`, the one definition; the
 * split is stated in `report-paths.js`). Read and write share this one path
 * on purpose: `gatetest --baseline` writes the file the next run reads, and
 * the user commits it. Resolving it through the artifact root (move 17) made
 * `--report-dir` silently drop a repo's baseline and block on findings it had
 * grandfathered.
 */
function baselinePath(projectRoot) {
  return path.join(resolveCommittedRoot(projectRoot || process.cwd()), BASELINE_FILENAME);
}

function resolveRelFile(filePath, projectRoot) {
  let file = String(filePath || '');
  if (file && projectRoot) {
    const rel = repoRelative(projectRoot, file);
    if (rel && !rel.startsWith('..')) file = rel;
  }
  return toPosix(file).replace(/^\.\//, '');
}

/**
 * Legacy v1 finding identity (kept for backward compatibility with existing
 * v1 `.gatetest/baseline.json` files and callers like `corpus-verdicts.js`).
 */
function fingerprint(moduleName, checkName, filePath, projectRoot) {
  const normName = String(checkName || '')
    .toLowerCase()
    .split(':')
    .map((seg) => seg.trim())
    .filter((seg) => !/^\d+$/.test(seg))
    .join(':');
  const normFile = resolveRelFile(filePath, projectRoot).toLowerCase();
  return `${String(moduleName || '').toLowerCase()}::${normName}::${normFile}`;
}

/**
 * Stable GT-F.127 finding identity keyed to `ruleIdentity` (src/core/rule-identity.js)
 * plus repo-relative posix file path. Survives line-number shifts and column edits
 * while keeping distinct rules in the same file separate.
 */
function stableFingerprint(moduleName, check, filePath, projectRoot) {
  const isObj = check !== null && typeof check === 'object';
  const rawName = String(isObj ? (check.name || '') : (check || ''));
  const rawFile = filePath !== undefined ? filePath : (isObj ? (check.file || check.filePath || '') : '');
  const relFile = resolveRelFile(rawFile, projectRoot);
  const posixName = rawName.includes('\\') ? toPosix(rawName) : rawName;
  let id = ruleIdentity({ name: posixName, file: relFile });
  if (rawFile && id === posixName.replace(/:\d+$/, '')) {
    id = ruleIdentity({ name: rawName, file: String(rawFile) });
  }
  const normRule = String(id).replace(/(?::\d+)+$/, '').trim().toLowerCase();
  const normFile = relFile.toLowerCase();
  return `${String(moduleName || '').toLowerCase()}::${normRule}::${normFile}`;
}

/**
 * How many individual findings a check represents. Modules that aggregate
 * per file (secrets, broken links, ...) put the instance list in
 * `details`; a check without one counts as a single finding. Count-aware
 * baselines exist because per-file aggregation would otherwise mask a NEW
 * secret added to a file that already had one baselined.
 */
function instanceCount(check) {
  return Array.isArray(check && check.details) && check.details.length > 0
    ? check.details.length
    : 1;
}

/**
 * Capture a baseline from runner results.
 * @param {Array<{module: string, checks: Array}>} results — TestResult-shaped
 * @param {string} projectRoot
 * @returns {{ path: string, count: number, byModule: Record<string, number> }}
 *   `byModule` — distinct findings captured per module (same unit as `count`:
 *   one per fingerprint, not per raw instance) — the onboarding wizard
 *   (`gatetest baseline --init`, move 15) prints this breakdown so a team
 *   sees WHERE the grandfathered debt lives, not just the total.
 */
function capture(results, projectRoot) {
  const stableFingerprints = {};
  const fingerprints = {};
  const byModule = {};
  let count = 0;
  for (const r of results || []) {
    for (const c of r.checks || []) {
      if (c.passed) continue;
      if (c.suppressed) continue; // already silenced via .gatetestignore
      const sev = c.severity || 'error';
      if (sev !== 'error' && sev !== 'warning') continue;
      const file = c.file || c.filePath;
      const instances = instanceCount(c);
      const sfp = stableFingerprint(r.module, c, file, projectRoot);
      if (!stableFingerprints[sfp]) {
        const relFile = resolveRelFile(file, projectRoot);
        stableFingerprints[sfp] = {
          severity: sev,
          count: instances,
          rule: ruleIdentity({ name: c.name, file: relFile }),
        };
        count += 1;
        byModule[r.module] = (byModule[r.module] || 0) + 1;
      } else {
        stableFingerprints[sfp].count += instances;
      }
      const lfp = fingerprint(r.module, c.name, file, projectRoot);
      if (!fingerprints[lfp]) {
        fingerprints[lfp] = { severity: sev, count: instances };
      } else {
        fingerprints[lfp].count += instances;
      }
    }
  }

  const payload = {
    version: BASELINE_VERSION,
    identity: 'rule-identity',
    tool: 'gatetest',
    capturedAt: new Date().toISOString(),
    note:
      'Pre-existing findings grandfathered by `gatetest --baseline`. Later runs ' +
      'only fail on NEW findings. Commit this file. Refresh with `gatetest --baseline` ' +
      'after paying down debt; delete it to see everything again.',
    count,
    stableFingerprints,
    fingerprints,
  };

  const outPath = baselinePath(projectRoot);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, JSON.stringify(payload, null, 2) + '\n');
  return { path: outPath, count, byModule };
}

/**
 * Load the baseline into a matcher. Absent/corrupt file → inert matcher.
 *
 * `has` is count-aware, and it is aware across the WHOLE RUN — not per call.
 * That distinction is the entire feature.
 *
 * A fingerprint is `module::rule::file` with numeric segments stripped, so line
 * numbers do not un-grandfather a finding when code moves. The consequence is
 * that every finding of the same rule in the same file shares ONE fingerprint.
 *
 * So there are two shapes a module can report in, and a correct baseline has to
 * handle both:
 *
 *   - aggregating modules (secrets, broken links) emit ONE check carrying N
 *     instances in `details`, so `currentCount` is N.
 *   - most modules (errorSwallow, ...) emit ONE CHECK PER FINDING, so
 *     `currentCount` is 1 every time and N checks share the fingerprint.
 *
 * The first version compared `currentCount <= allowed` per call, which only ever
 * caught the first shape. In the second, two empty catches in a baselined file
 * each asked `1 <= 1` independently and both were grandfathered — so a baselined
 * file became a permanent dumping ground for new findings of an already-baselined
 * rule, which is the exact failure "clean as you code" exists to prevent, in the
 * files most likely to be edited. Measured before the fix: adding a second empty
 * catch to a baselined file kept the gate green and the run reported "7
 * pre-existing finding(s) baselined" against a baseline recording 6.
 *
 * Now the matcher tallies what each fingerprint has already claimed and stops
 * grandfathering once the baselined allowance is spent. With 1 baselined and 2
 * present, exactly one blocks.
 *
 * WHICH one blocks is arbitrary — it is whichever the runner happens to offer
 * second. That is acceptable and worth stating plainly: the count is what
 * carries meaning ("you added one"), not the identity, and the developer's next
 * step is the same either way — fix it or re-run `--baseline` deliberately.
 *
 * STATEFUL: one matcher instance expects at most one `has()` call per finding
 * per run. `load()` again for a fresh tally.
 *
 * @returns {{ has: (module, checkName, filePath, currentCount?) => boolean,
 *             isEmpty: boolean, count: number, capturedAt: string|null }}
 */
function emptyMatcher(filePath) {
  return {
    has: () => false,
    carriedCount: () => 0,
    carriedSummary: () => ({ total: 0, byModule: {}, baselinePath: null }),
    isEmpty: true,
    count: 0,
    version: 0,
    identity: null,
    capturedAt: null,
    path: filePath,
  };
}

function load(projectRoot) {
  const filePath = baselinePath(projectRoot);
  let data = null;
  try {
    data = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
  } catch {
    return emptyMatcher(filePath);
  }
  const stableTable = data && typeof data.stableFingerprints === 'object' && data.stableFingerprints;
  const legacyTable = (data && typeof data.fingerprints === 'object' && data.fingerprints) || {};
  const useStable = Boolean(stableTable && Object.keys(stableTable).length > 0);
  const activeTable = useStable ? stableTable : legacyTable;
  const keys = Object.keys(activeTable);

  // key -> instances already grandfathered in this run.
  const claimed = new Map();
  let carriedTotal = 0;
  const carriedByModule = {};

  return {
    has: (moduleName, checkOrName, checkFilePath, currentCount = 1) => {
      const checkName = checkOrName !== null && typeof checkOrName === 'object' ? checkOrName.name : checkOrName;
      const key = useStable
        ? stableFingerprint(moduleName, checkOrName, checkFilePath, projectRoot)
        : fingerprint(moduleName, checkName, checkFilePath, projectRoot);
      const entry = activeTable[key];
      if (!entry) return false;

      const allowed = typeof entry.count === 'number' && entry.count > 0 ? entry.count : 1;
      const already = claimed.get(key) || 0;
      const wanted = Number.isFinite(currentCount) && currentCount > 0 ? currentCount : 1;

      // Does not fit in what remains of the allowance → this one is NEW.
      // Deliberately does not consume on refusal: a later, smaller check for the
      // same fingerprint can still legitimately fit.
      if (already + wanted > allowed) return false;

      claimed.set(key, already + wanted);
      carriedTotal += 1;
      const mod = String(moduleName || 'unknown');
      carriedByModule[mod] = (carriedByModule[mod] || 0) + 1;
      return true;
    },
    carriedCount: () => carriedTotal,
    carriedSummary: () => ({
      total: carriedTotal,
      byModule: { ...carriedByModule },
      baselinePath: keys.length > 0 ? filePath : null,
    }),
    isEmpty: keys.length === 0,
    count: keys.length,
    version: useStable ? (data.version || BASELINE_VERSION) : (data.version || 1),
    identity: useStable ? 'rule-identity' : 'legacy-fingerprint',
    capturedAt: (data && data.capturedAt) || null,
    path: filePath,
  };
}

/**
 * GT-C.14: diff-only blocking. When GATETEST_PR_BASE names the PR base ref, a finding the diff did not
 * introduce is carried into the legacy backlog (reported, never blocking, never dropped); the one
 * definition of "introduced by the diff" is pr-diff-scope.js. An unresolvable base returns a matcher
 * that carries nothing and says NOT CHECKED (full blocking). GATETEST_BLOCK_ON_ALL=1 opts out.
 */
/**
 * The PR base this run is judged against, or '' when this is not a PR run. Explicit GATETEST_PR_BASE wins;
 * otherwise a PR / merge-queue context (GITHUB_BASE_REF, which Merjax also exports, or a pull_request /
 * merge_group event) is resolved by the one base definition, diff-base.js. A PR context whose base cannot
 * resolve still returns a ref, so the caller reports NOT CHECKED and blocks on everything.
 */
function resolvePrBaseRef(projectRoot, env) {
  const explicit = String((env && env.GATETEST_PR_BASE) || '').trim();
  if (explicit) return explicit;
  const event = String((env && env.GITHUB_EVENT_NAME) || '').trim();
  const baseEnv = String((env && env.GITHUB_BASE_REF) || '').trim();
  if (!baseEnv && event !== 'pull_request' && event !== 'merge_group') return '';
  const resolved = require('./diff-base').resolveDiffBase({ projectRoot, env, remoteOnly: true });
  return (resolved && resolved.ref) || (baseEnv ? `origin/${baseEnv}` : 'origin/main');
}

/** Uncommitted and untracked files are part of the change under scan (no line restriction). */
function includeWorkingTree(scope, projectRoot) {
  const { spawnSync } = require('child_process');
  const run = (args) => spawnSync('git', args, { cwd: projectRoot, encoding: 'utf8', timeout: 15000 });
  const tracked = run(['diff', '--name-only', 'HEAD']);
  const untracked = run(['ls-files', '--others', '--exclude-standard']);
  const extra = [tracked, untracked].filter((r) => r.status === 0).flatMap((r) => r.stdout.split('\n')).map((f) => f.trim()).filter(Boolean);
  for (const f of extra) if (!scope.files.includes(f)) scope.files.push(f);
}

function loadDiffOnly(projectRoot, env = process.env) {
  const baseRef = resolvePrBaseRef(projectRoot, env);
  if (!baseRef) return null;
  const prScope = require('./pr-diff-scope');
  if (!prScope.diffOnlyBlockingEnabled({ env })) return null;
  const scope = prScope.resolvePrDiffFromGit({ repoDir: projectRoot, baseRef, headRef: String(env.GATETEST_PR_HEAD || 'HEAD') });
  if (scope.status === 'scoped') includeWorkingTree(scope, projectRoot);
  const scoped = scope.status === 'scoped';
  const legacySeen = new Set();
  return {
    diffOnly: true,
    scopeStatus: scoped ? 'scoped' : 'not_checked',
    note: scoped ? null : `NOT CHECKED: diff scoping (${scope.reason || 'diff base could not be resolved'}); falling back to full blocking.`,
    has: (moduleName, check, checkFilePath) => {
      if (!scoped || !check || typeof check !== 'object') return false;
      const finding = { file: checkFilePath || check.file || check.filePath, line: check.line };
      if (!finding.file) return false;
      const { blocking } = prScope.partitionDiffOnlyFindings([finding], scope, { env });
      if (blocking.length > 0) return false;
      // Idempotent per finding: has() may be asked about one finding more than once.
      legacySeen.add(`${moduleName}\u0000${finding.file}\u0000${finding.line}\u0000${check.name || ''}`);
      return true;
    },
    legacyBacklogCount: () => legacySeen.size,
    carriedCount: () => legacySeen.size,
    carriedSummary: () => ({ total: legacySeen.size, byModule: {}, baselinePath: null }),
    isEmpty: false,
    count: 0,
    identity: 'diff-only',
    capturedAt: null,
    path: null,
  };
}

function combineMatchers(fileMatcher, diffMatcher) {
  if (!diffMatcher) return fileMatcher;
  if (!fileMatcher) return diffMatcher;
  return {
    ...fileMatcher,
    diffOnly: true,
    scopeStatus: diffMatcher.scopeStatus,
    note: diffMatcher.note,
    legacyBacklogCount: diffMatcher.legacyBacklogCount,
    has: (...args) => fileMatcher.has(...args) || diffMatcher.has(...args),
  };
}

function loadActive(projectRoot, env = process.env) {
  try {
    const matcher = load(projectRoot);
    return combineMatchers(matcher.isEmpty ? null : matcher, loadDiffOnly(projectRoot, env));
  } catch {
    return null;
  }
}

function applyToCheck(moduleName, check, matcher) {
  if (!matcher || !check || check.passed || check.suppressed) return false;
  const filePath = check.file || check.filePath;
  if (!matcher.has(moduleName, check, filePath, instanceCount(check))) return false;
  check.suppressed = true;
  check.suppressReason = 'baseline';
  check.carried = true;
  return true;
}

function applyBaselineToResults(results, matcher, projectRoot) {
  const active = matcher || loadActive(projectRoot);
  const byModule = {};
  let total = 0;
  let blocking = 0;
  for (const r of results || []) {
    for (const c of r.checks || []) {
      if (!c || c.passed || c.suppressed) continue;
      if (active && applyToCheck(r.module, c, active)) {
        total += 1;
        byModule[r.module] = (byModule[r.module] || 0) + 1;
      } else if ((c.severity || 'error') === 'error') {
        blocking += 1;
      }
    }
  }
  const bPath = active && active.path ? active.path : (projectRoot ? baselinePath(projectRoot) : null);
  return { total, byModule, blocking, baselinePath: active ? bPath : null };
}

function carriedFromResults(results, filePath) {
  const byModule = {};
  let total = 0;
  for (const r of results || []) {
    for (const c of r.checks || []) {
      if (c && (c.carried === true || c.suppressReason === 'baseline')) {
        total += 1;
        byModule[r.module] = (byModule[r.module] || 0) + 1;
      }
    }
  }
  return { total, byModule, baselinePath: filePath || null };
}

function summarizeRun(results, projectRoot, matcher, captureBaseline, totalBaselined) {
  if (captureBaseline) {
    try {
      const captured = capture(results, projectRoot);
      return {
        baselineInfo: { captured: captured.count, path: captured.path, byModule: captured.byModule || {} },
        carried: { total: 0, byModule: {}, baselinePath: null },
      };
    } catch (err) {
      return {
        baselineInfo: { error: err.message || String(err) },
        carried: { total: 0, byModule: {}, baselinePath: null },
      };
    }
  }
  if (matcher) {
    const carried = carriedFromResults(results, matcher.path || baselinePath(projectRoot));
    return {
      baselineInfo: {
        ...(matcher.diffOnly ? { diffOnly: true, scopeStatus: matcher.scopeStatus, legacyBacklog: matcher.legacyBacklogCount(), ...(matcher.note ? { note: matcher.note } : {}) } : {}),
        active: true,
        fingerprints: matcher.count,
        suppressed: totalBaselined,
        carried: carried.total,
        byModule: carried.byModule,
        identity: matcher.identity || 'rule-identity',
        capturedAt: matcher.capturedAt,
      },
      carried,
    };
  }
  return { baselineInfo: null, carried: { total: 0, byModule: {}, baselinePath: null } };
}

module.exports = {
  fingerprint,
  stableFingerprint,
  instanceCount,
  capture,
  load,
  loadActive,
  loadDiffOnly,
  applyToCheck,
  applyBaselineToResults,
  summarizeRun,
  baselinePath,
  BASELINE_FILENAME,
  BASELINE_VERSION,
};
