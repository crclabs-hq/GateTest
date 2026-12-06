'use strict';
/**
 * ADR-034 Answer-Key Harness Stage 2 (GT-F.316): CleanVul fix-commit filtering,
 * exact one-sided Clopper-Pearson 95% lower bound, positive+quiet control pair
 * scoring inside changed ranges, and repo lab-cache hygiene verification.
 */

const SHA40_RE = /^[0-9a-f]{40}$/;
const CLEANVUL_LIMITS = Object.freeze({ maxFiles: 3, maxHunks: 5, maxChangedLines: 120 });
const DEFAULT_ALPHA = 0.05;
const DEFAULT_PROVEN_BOUND = 0.95;

const LOCKFILE_OR_VERSION_RE = /(?:^|\/)(?:package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|poetry\.lock|Pipfile\.lock|uv\.lock|go\.sum|Cargo\.lock|composer\.lock|Gemfile\.lock|packages\.lock\.json|flake\.lock|package\.json|VERSION)$/i;
const LAB_CACHE_RE = /(?:^|\/)(?:\.lab-cache|lab-cache|cleanvul-cache|gatetest-answer-keys|answer-key-cache|\.answer-key-cache|realvuln-cache|codeql-cache|openssf-cache|secbench-cache|secretbench-cache|holdout-cache|benchmarks\/raw)(?:\/|$)/i;
const LANCZOS_COEFFS = [
  0.99999999999980993, 676.5203681218851, -1259.1392167224028,
  771.32342877765313, -176.61502916214059, 12.507343278686905,
  -0.13857109526572012, 9.9843695780195716e-6, 1.5056327351493116e-7,
];

const normPath = (p) => String(p || '').replace(/\\/g, '/').replace(/^\.\//, '');
const round4 = (n) => (n === null || n === undefined ? null : Math.round(n * 10000) / 10000);
const entryMatches = (pat, rule) => (pat.endsWith('*') ? rule.startsWith(pat.slice(0, -1)) : pat === rule);

function checkBoundInt(val, name, max, reasons) {
  if (!Number.isInteger(val) || val < 1) reasons.push(`${name} must be a positive integer`);
  else if (val > max) reasons.push(`large-refactor: ${name} ${val} exceeds limit ${max}`);
}

/**
 * CleanVul-style fix-commit filter for GHSA/OSV/RealVuln/OpenSSF pairs.
 * @param {object} pair
 * @returns {{ accepted: boolean, reasons: string[] }}
 */
function filterCleanVulCommitPair(pair) {
  if (!pair || typeof pair !== 'object') return { accepted: false, reasons: ['pair must be an object'] };
  const reasons = [];
  const preFixSha = typeof pair.preFixSha === 'string' ? pair.preFixSha.trim() : '';
  const fixSha = typeof pair.fixSha === 'string' ? pair.fixSha.trim() : '';
  if (!SHA40_RE.test(preFixSha)) reasons.push('preFixSha must be a pinned 40-char hex commit SHA');
  if (!SHA40_RE.test(fixSha)) reasons.push('fixSha must be a pinned 40-char hex commit SHA');
  if (SHA40_RE.test(preFixSha) && preFixSha === fixSha) reasons.push('preFixSha and fixSha must be distinct commits');

  const files = Array.isArray(pair.files) ? pair.files.map(normPath).filter(Boolean) : [];
  const changedFiles = Number.isInteger(pair.changedFiles) ? pair.changedFiles : files.length;
  checkBoundInt(changedFiles, 'changedFiles', CLEANVUL_LIMITS.maxFiles, reasons);
  checkBoundInt(pair.hunks, 'hunks', CLEANVUL_LIMITS.maxHunks, reasons);
  checkBoundInt(pair.changedLines, 'changedLines', CLEANVUL_LIMITS.maxChangedLines, reasons);

  if (pair.versionBumpOnly === true) reasons.push('version-bump-only commit rejected');
  else if (files.length > 0 && files.every((f) => LOCKFILE_OR_VERSION_RE.test(f))) {
    reasons.push('version-bump-only: only lockfile or package version edits');
  }
  if (pair.isRefactor === true || pair.largeRefactor === true) reasons.push('large-refactor commit rejected');
  return { accepted: reasons.length === 0, reasons };
}

function logGamma(z) {
  if (z < 0.5) return Math.log(Math.PI / Math.sin(Math.PI * z)) - logGamma(1 - z);
  const s = z - 1;
  let x = LANCZOS_COEFFS[0];
  for (let i = 1; i < LANCZOS_COEFFS.length; i += 1) x += LANCZOS_COEFFS[i] / (s + i);
  const t = s + 7.5;
  return 0.5 * Math.log(2 * Math.PI) + (s + 0.5) * Math.log(t) - t + Math.log(x);
}

function betaCf(a, b, x) {
  const fpMin = 1e-300;
  const qab = a + b;
  const qap = a + 1;
  const qam = a - 1;
  let c = 1;
  let d = 1 / (Math.abs(1 - (qab * x) / qap) < fpMin ? fpMin : 1 - (qab * x) / qap);
  let h = d;
  for (let m = 1; m <= 200; m += 1) {
    const m2 = 2 * m;
    for (const aa of [
      (m * (b - m) * x) / ((qam + m2) * (a + m2)),
      (-(a + m) * (qab + m) * x) / ((a + m2) * (qap + m2)),
    ]) {
      d = 1 + aa * d;
      if (Math.abs(d) < fpMin) d = fpMin;
      c = 1 + aa / c;
      if (Math.abs(c) < fpMin) c = fpMin;
      d = 1 / d;
      const del = d * c;
      h *= del;
      if (Math.abs(del - 1) < 3e-15) return h;
    }
  }
  return h;
}

function regularizedIncompleteBeta(x, a, b) {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  const lnBeta = logGamma(a) + logGamma(b) - logGamma(a + b);
  const front = Math.exp(a * Math.log(x) + b * Math.log(1 - x) - lnBeta);
  return x < (a + 1) / (a + b + 2)
    ? (front * betaCf(a, b, x)) / a
    : 1 - (front * betaCf(b, a, 1 - x)) / b;
}

/**
 * Exact one-sided Clopper-Pearson (1 - alpha) lower confidence bound.
 * Solves P(X >= tp | Binomial(total, p)) = I_p(tp, total - tp + 1) = alpha.
 * @param {number} tp
 * @param {number} total
 * @param {number} [alpha=0.05]
 * @returns {number}
 */
function clopperPearsonLowerBound(tp, total, alpha = DEFAULT_ALPHA) {
  if (!Number.isFinite(alpha) || alpha <= 0 || alpha >= 1) {
    throw new RangeError(`alpha must be in (0, 1), got ${alpha}`);
  }
  if (total === 0 || tp === 0) return 0;
  if (!Number.isInteger(tp) || !Number.isInteger(total) || total < 0 || tp < 0 || tp > total) {
    throw new RangeError(`invalid binomial counts: tp=${tp}, total=${total}`);
  }
  if (tp === total) return Math.pow(alpha, 1 / total);
  let lo = 0;
  let hi = 1;
  const b = total - tp + 1;
  for (let i = 0; i < 64; i += 1) {
    const mid = (lo + hi) / 2;
    if (regularizedIncompleteBeta(mid, tp, b) < alpha) lo = mid;
    else hi = mid;
  }
  return (lo + hi) / 2;
}

function normalizeRanges(ranges) {
  const out = [];
  for (const r of Array.isArray(ranges) ? ranges : []) {
    const start = Array.isArray(r) ? r[0] : r && r.start;
    const end = Array.isArray(r) ? r[1] : r && r.end;
    if (Number.isInteger(start) && Number.isInteger(end) && start >= 1 && end >= start) out.push({ start, end });
  }
  return out;
}

function extractControls(pair) {
  const c = pair && pair.controls ? pair.controls : {};
  const pos = c.positive || pair.positiveControl || pair.preFix || pair.bad || null;
  const quiet = c.quiet || pair.quietControl || pair.postFix || pair.good || null;
  const posFile = typeof pos === 'string' ? normPath(pos) : normPath(pos && (pos.file || pair.file));
  const quietFile = typeof quiet === 'string' ? normPath(quiet) : normPath(quiet && (quiet.file || pair.file));
  const ranges = normalizeRanges((pos && pos.changedRanges) || pair.changedRanges);
  return { hasPositive: Boolean(pos && posFile && ranges.length > 0), hasQuiet: Boolean(quiet && quietFile), posFile, quietFile, ranges };
}

function getKeyFindings(findingsByKey, id) {
  if (!findingsByKey) return null;
  const entry = findingsByKey instanceof Map ? findingsByKey.get(id) : findingsByKey[id];
  if (!entry || typeof entry !== 'object') return null;
  return { preFix: entry.preFix ?? entry.bad ?? entry.positive, postFix: entry.postFix ?? entry.good ?? entry.quiet };
}

function firedInRanges(findings, rulePattern, file, ranges) {
  return findings.some((f) => (
    f && typeof f.rule === 'string' && entryMatches(rulePattern, f.rule)
    && normPath(f.file) === file && Number.isInteger(f.line)
    && ranges.some((r) => f.line >= r.start && f.line <= r.end)
  ));
}

function firedOnFile(findings, rulePattern, file) {
  return findings.some((f) => f && typeof f.rule === 'string' && entryMatches(rulePattern, f.rule) && normPath(f.file) === file);
}

function validatePair(pair, findingsByKey, enforceCleanVul) {
  const id = pair && (pair.id || pair.key) ? String(pair.id || pair.key) : '';
  const rule = pair && pair.rule ? String(pair.rule) : '';
  const reasons = [];
  if (!id) reasons.push('missing pair id');
  if (!rule) reasons.push('missing rule id');
  const controls = pair && typeof pair === 'object' ? extractControls(pair) : null;
  if (!controls || !controls.hasPositive) reasons.push('missing positive (pre-fix/BAD) control or changedRanges');
  if (!controls || !controls.hasQuiet) reasons.push('missing quiet (post-fix/GOOD) control');
  const hasShas = Boolean(pair && (pair.preFixSha !== undefined || pair.fixSha !== undefined));
  if (enforceCleanVul === true || (enforceCleanVul !== false && hasShas)) {
    const cv = filterCleanVulCommitPair(pair);
    if (!cv.accepted) reasons.push(...cv.reasons);
  }
  const found = id ? getKeyFindings(findingsByKey, id) : null;
  if (!found || !Array.isArray(found.preFix)) reasons.push('missing pre-fix/BAD control findings');
  if (!found || !Array.isArray(found.postFix)) reasons.push('missing post-fix/GOOD control findings');
  return { id, rule, controls, found, reasons };
}

/**
 * Score ADR-034 Stage 2 answer-key pairs with mandatory positive+quiet controls.
 * @param {Array<object>} pairs
 * @param {object|Map} findingsByKey
 * @param {{ alpha?: number, provenBound?: number, enforceCleanVul?: boolean }} [options]
 * @returns {{ pairsScored: number, rules: Record<string, object>, uncheckedKeys: Array<object> }}
 */
function scoreAnswerKeyStage2(pairs, findingsByKey, options = {}) {
  const alpha = options.alpha ?? DEFAULT_ALPHA;
  const provenBound = options.provenBound ?? DEFAULT_PROVEN_BOUND;
  const buckets = new Map();
  const uncheckedKeys = [];
  let pairsScored = 0;
  for (const pair of Array.isArray(pairs) ? pairs : []) {
    const check = validatePair(pair, findingsByKey, options.enforceCleanVul);
    if (check.reasons.length > 0) {
      uncheckedKeys.push({ id: check.id || '(missing-id)', rule: check.rule || '(missing-rule)', status: 'NOT CHECKED', reasons: check.reasons });
      continue;
    }
    pairsScored += 1;
    if (!buckets.has(check.rule)) buckets.set(check.rule, { tp: 0, fp: 0, fn: 0 });
    const b = buckets.get(check.rule);
    if (firedInRanges(check.found.preFix, check.rule, check.controls.posFile, check.controls.ranges)) b.tp += 1;
    else b.fn += 1;
    if (firedOnFile(check.found.postFix, check.rule, check.controls.quietFile)) b.fp += 1;
  }
  const rules = {};
  for (const rule of [...buckets.keys()].sort()) {
    const { tp, fp, fn } = buckets.get(rule);
    const fired = tp + fp;
    const totalVuln = tp + fn;
    const lb = round4(clopperPearsonLowerBound(tp, fired, alpha));
    const status = fired === 0 ? 'NOT CHECKED' : (lb >= provenBound ? 'PASSED' : 'BLOCKED');
    rules[rule] = {
      rule, tp, fp, fn,
      precision: fired > 0 ? round4(tp / fired) : null,
      recall: totalVuln > 0 ? round4(tp / totalVuln) : null,
      clopperPearsonLower95: lb,
      status,
    };
  }
  return { pairsScored, rules, uncheckedKeys };
}

/**
 * Verify no lab-cache directories or raw benchmark artifacts are tracked in the repo tree.
 * @param {string[]} repoFiles
 * @returns {{ clean: boolean, violations: string[] }}
 */
function assertNoLabCacheInRepo(repoFiles) {
  if (!Array.isArray(repoFiles)) return { clean: false, violations: ['repoFiles must be an array of tracked paths'] };
  const violations = [...new Set(repoFiles.map(normPath).filter((p) => LAB_CACHE_RE.test(p)))].sort();
  return { clean: violations.length === 0, violations };
}

module.exports = {
  CLEANVUL_LIMITS,
  filterCleanVulCommitPair,
  clopperPearsonLowerBound,
  scoreAnswerKeyStage2,
  assertNoLabCacheInRepo,
};
