'use strict';

/**
 * ADR-027 Daily Estate Full Scan — Stage 1+3 core intake verification,
 * tenant isolation, 26h freshness evaluation, and non-silent CLI failure formatting.
 * Reuses `src/core/report-provenance.js` (Doctrine 4) for digests and HMAC verification.
 */

const crypto = require('crypto');
const { MIN_SIGNING_KEY_LENGTH, REPORT_CLAIM_FIELDS, verifyReport, canonicalJson, packClaimDigests } = require('./report-provenance');

const ESTATE_FRESH_HOURS = 26;
const ESTATE_FRESHNESS_MAX_AGE_MS = ESTATE_FRESH_HOURS * 60 * 60 * 1000;
const SUBMIT_FAILURE_EXIT_CODE = 4;
const DEFAULT_MAX_PAST_MS = 60 * 60 * 1000;
const DEFAULT_MAX_FUTURE_MS = 5 * 60 * 1000;
const MAX_REPORT_BYTES = 8 * 1024 * 1024;
const REPO_SLUG_RE = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
const GIT_SHA_RE = /^[0-9a-f]{7,40}$/i;
const INCOMPLETE_GATE_STATUSES = new Set(['REPORT_ONLY', 'PARTIAL', 'NOT_CHECKED']);
const REPORT_ALLOWED_TOP_KEYS = new Set([...REPORT_CLAIM_FIELDS, 'results', 'provenance', 'signature']);
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isPosNum = (v) => typeof v === 'number' && Number.isFinite(v) && v > 0;
const isNonNeg = (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0;

function normalizeRepo(value) {
  if (typeof value !== 'string') return '';
  const s = value.trim().toLowerCase();
  if (!REPO_SLUG_RE.test(s) || s.includes('..')) return '';
  const [owner, name] = s.split('/');
  return owner === '.' || name === '.' ? '' : s;
}
function normalizeSha(v) { return typeof v === 'string' && GIT_SHA_RE.test(v.trim()) ? v.trim().toLowerCase() : null; }
function parseTimestampMs(v) {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (v instanceof Date && Number.isFinite(v.getTime())) return v.getTime();
  if (typeof v === 'string' && v.trim()) { const ms = Date.parse(v); if (Number.isFinite(ms)) return ms; }
  return null;
}
function allowedTokenRepos(tokenRepo) {
  if (typeof tokenRepo === 'string') { const n = normalizeRepo(tokenRepo); return n ? [n] : []; }
  return Array.isArray(tokenRepo) ? tokenRepo.map(normalizeRepo).filter(Boolean) : [];
}

function checkReportClaimsIntegrity(report) {
  const claims = report.provenance && report.provenance.artifacts && report.provenance.artifacts.reportClaims;
  if (claims === undefined || claims === null) return { ok: true, hasClaims: false };
  if (!isObj(claims)) return { ok: false, detail: 'malformed reportClaims in signed provenance' };
  const computed = packClaimDigests(report, REPORT_CLAIM_FIELDS);
  for (const f of REPORT_CLAIM_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(claims, f) || claims[f] !== computed[f]) {
      return { ok: false, detail: `report field "${f}" does not match signed reportClaims` };
    }
  }
  const extra = Object.keys(report).filter((k) => !REPORT_ALLOWED_TOP_KEYS.has(k));
  return extra.length ? { ok: false, detail: `report has unsigned top-level key(s): ${extra.join(', ')}` } : { ok: true, hasClaims: true };
}

function checkSignature(report, verifySignature, signingKey) {
  const sig = report.signature;
  const validShape = (typeof sig === 'string' && sig.trim().length > 0)
    || (isObj(sig) && typeof sig.signature === 'string' && sig.signature.trim().length > 0 && !sig.unsigned);
  if (!validShape) return { ok: false, code: 'unsigned', detail: 'report signature missing or unsigned' };
  if (!isObj(report.provenance)) return { ok: false, code: 'bad-signature', detail: 'report missing signed provenance object' };
  try {
    if (typeof verifySignature === 'function') {
      const out = verifySignature(report);
      if (!(out === true || (out && typeof out === 'object' && out.ok === true))) {
        return { ok: false, code: 'bad-signature', detail: (out && out.reason) || 'signature verification rejected' };
      }
    } else if (typeof signingKey === 'string' && signingKey.length >= MIN_SIGNING_KEY_LENGTH) {
      const res = verifyReport(report, signingKey);
      if (!res || res.ok !== true) return { ok: false, code: 'bad-signature', detail: (res && res.reason) || 'HMAC verification failed' };
    } else return { ok: false, code: 'bad-signature', detail: 'signature verifier or valid signing key required' };
    const claims = checkReportClaimsIntegrity(report);
    return claims.ok ? { ok: true, hasClaims: claims.hasClaims } : { ok: false, code: 'bad-signature', detail: claims.detail };
  } catch (err) {
    return { ok: false, code: 'bad-signature', detail: err && err.message ? err.message : 'signature verifier threw' };
  }
}

function extractSuite(report, hasClaims) {
  const p = report.provenance;
  const raw = (p.scope && p.scope.suite) || p.suite || (hasClaims && isObj(report.gatetest) && report.gatetest.suite) || '';
  return typeof raw === 'string' ? raw.trim().toLowerCase() : '';
}
function extractCommitSha(report) { const p = report.provenance; return normalizeSha((isObj(p.git) && p.git.commit) || (isObj(p.repo) && p.repo.commit) || null); }
function extractReportTimestampMs(report, hasClaims) {
  const provMs = parseTimestampMs(report.provenance.timestamp);
  if (provMs === null) return null;
  if (hasClaims && isObj(report.gatetest) && report.gatetest.timestamp !== undefined) {
    const gtMs = parseTimestampMs(report.gatetest.timestamp);
    if (gtMs === null || gtMs !== provMs) return null;
  }
  return provMs;
}
function checkCountOrArray(val, label, issues) {
  if (Array.isArray(val) && val.length > 0) issues.push(`${label} (${val.length})`);
  else if (typeof val === 'number' && (!isNonNeg(val) || val > 0)) issues.push(`${label} (${String(val)})`);
}

function checkFileCoverage(src, issues) {
  if (!isObj(src)) return;
  if (src.capped === true || src.truncated === true) issues.push('coverage marked capped or truncated');
  if (src.filesExcluded !== undefined && (!isNonNeg(src.filesExcluded) || src.filesExcluded > 0)) issues.push(`filesExcluded (${String(src.filesExcluded)})`);
  checkCountOrArray(src.excludedFiles, 'excludedFiles', issues);
  for (const [rk, tk] of [['filesRead', 'filesTotal'], ['filesAnalysed', 'filesInRepo']]) {
    const [r, t] = [src[rk], src[tk]];
    if (r === undefined && t === undefined) continue;
    if (!isNonNeg(r) || !isNonNeg(t)) issues.push(`invalid coverage counts (${rk}/${tk})`);
    else if (r < t) issues.push(`${rk} (${r}) < ${tk} (${t})`);
  }
}

function checkUncapped(report, hasClaims) {
  const issues = [];
  const p = report.provenance;
  if (p.capped === true || p.truncated === true) issues.push('provenance capped/truncated');
  if (typeof p.gateStatus === 'string' && INCOMPLETE_GATE_STATUSES.has(p.gateStatus)) issues.push(`gateStatus ${p.gateStatus}`);
  if (isObj(p.honesty)) {
    if (p.honesty.budgetLimited === true) issues.push('provenance.honesty.budgetLimited');
    if (Boolean(p.honesty.interrupted)) issues.push('provenance.honesty.interrupted');
    if (p.honesty.nothingChecked === true) issues.push('provenance.honesty.nothingChecked');
    if (p.honesty.enforcing === false || p.honesty.reportOnly === true) issues.push('report-only / non-enforcing');
  }
  if (isObj(p.scope)) {
    if (p.scope.diffOnly === true) issues.push('diff-only scan');
    if (p.scope.paths !== null && p.scope.paths !== undefined) issues.push('path-filtered scan');
    checkFileCoverage(p.scope.coverage, issues);
  }
  if (isObj(p.modules)) {
    for (const k of ['deferred', 'skipped', 'skippedNotChecked', 'notCheckedModules']) checkCountOrArray(p.modules[k], `provenance.modules.${k}`, issues);
    if (Array.isArray(p.modules.ran) && p.modules.ran.length === 0) issues.push('provenance.modules.ran empty');
  }
  checkCountOrArray(p.notChecked, 'provenance.notChecked', issues);
  checkFileCoverage(p, issues); checkFileCoverage(p.coverage, issues);
  if (hasClaims && isObj(report.summary)) {
    const s = report.summary;
    if (s.budgetLimited === true) issues.push('summary.budgetLimited');
    if (Boolean(s.interrupted)) issues.push('summary.interrupted');
    if (s.nothingChecked === true) issues.push('summary.nothingChecked');
    if (s.enforcing === false || s.reportOnly === true) issues.push('summary.enforcing false');
    if (isObj(s.budget) && typeof s.budget.deferredCount === 'number' && s.budget.deferredCount > 0) issues.push(`summary.budget.deferredCount (${s.budget.deferredCount})`);
    for (const k of ['deferred', 'notChecked', 'skippedNotChecked']) checkCountOrArray(s[k], `summary.${k}`, issues);
    if (isObj(s.modules)) { checkCountOrArray(s.modules.skipped, 'summary.modules.skipped', issues); checkCountOrArray(s.modules.notLoaded, 'summary.modules.notLoaded', issues); }
    checkFileCoverage(s, issues); checkFileCoverage(s.coverage, issues);
  }
  return issues.length ? { ok: false, detail: issues.join('; '), notChecked: issues } : { ok: true, notChecked: [] };
}

function extractSummaryMetrics(report, hasClaims) {
  const p = report.provenance;
  const fs = hasClaims && isObj(report.findingSummary) ? report.findingSummary : null;
  const checks = hasClaims && isObj(report.summary) && isObj(report.summary.checks) ? report.summary.checks : null;
  const findingsCount = fs && isNonNeg(fs.total) ? fs.total : isObj(p.findings) && isNonNeg(p.findings.count) ? p.findings.count : 0;
  const blockingCount = fs && isNonNeg(fs.blocking) ? fs.blocking : checks && isNonNeg(checks.blockingErrors) ? checks.blockingErrors : isObj(p.findings) && isNonNeg(p.findings.blocking) ? p.findings.blocking : 0;
  const notCheckedCount = Array.isArray(p.notChecked) ? p.notChecked.length : 0;
  const digest = (isObj(p.findings) && typeof p.findings.sha256 === 'string' && p.findings.sha256) || crypto.createHash('sha256').update(canonicalJson(p)).digest('hex');
  return { findingsCount, blockingCount, notCheckedCount, digest };
}

const reject = (statusCode, code, detail, extra = {}) => ({ ok: false, accepted: false, statusCode, code, reason: code, detail, ...extra });

function verifyEstateReportSubmission(input) {
  const opts = isObj(input) ? input : {};
  const repo = normalizeRepo(opts.repo);
  const allowed = allowedTokenRepos(opts.tokenRepo);
  if (!repo || allowed.length === 0 || !allowed.includes(repo)) return reject(403, 'repo-not-in-scope', 'token repo scope does not match submission repo');
  if (opts.payloadBytes !== undefined) {
    const limit = opts.maxBytes !== undefined ? opts.maxBytes : MAX_REPORT_BYTES;
    if (!isPosNum(limit) || !isNonNeg(opts.payloadBytes) || opts.payloadBytes > limit) return reject(413, 'too-large', 'report payload exceeds maximum byte limit');
  }
  const report = opts.report;
  if (!isObj(report)) return reject(422, 'unsigned', 'report payload missing');
  const sigCheck = checkSignature(report, opts.verifySignature, opts.signingKey);
  if (!sigCheck.ok) return reject(422, sigCheck.code, sigCheck.detail);
  const provRepo = isObj(report.provenance.repo) ? report.provenance.repo.slug : report.provenance.repo;
  if ((typeof provRepo === 'string' && provRepo.trim() && normalizeRepo(provRepo) !== repo)
    || (typeof report.repo === 'string' && report.repo.trim() && normalizeRepo(report.repo) !== repo)) return reject(403, 'repo-not-in-scope', 'report repo does not match submission repo');
  const suite = extractSuite(report, sigCheck.hasClaims);
  if (suite !== 'full') return reject(422, 'not-full', `expected suite "full", received "${suite || 'none'}"`, { notChecked: [`suite:${suite || 'none'}`] });
  const uncapped = checkUncapped(report, sigCheck.hasClaims);
  if (!uncapped.ok) return reject(422, 'not-full', uncapped.detail, { notChecked: uncapped.notChecked });
  const commitSha = extractCommitSha(report);
  if (!commitSha) return reject(422, 'missing-commit', 'signed provenance missing scanned repository commit SHA');
  if (opts.commitSha !== undefined && opts.commitSha !== null && normalizeSha(opts.commitSha) !== commitSha) return reject(422, 'commit-mismatch', 'claimed commit does not match provenance commit');
  if ((opts.maxPastMs !== undefined && !isPosNum(opts.maxPastMs)) || (opts.maxFutureMs !== undefined && !isPosNum(opts.maxFutureMs))) return reject(400, 'invalid-window', 'replay window bounds must be finite positive numbers');
  const nowMs = parseTimestampMs(opts.now !== undefined ? opts.now : Date.now());
  const reportTsMs = extractReportTimestampMs(report, sigCheck.hasClaims);
  const maxPast = opts.maxPastMs !== undefined ? opts.maxPastMs : DEFAULT_MAX_PAST_MS;
  const maxFuture = opts.maxFutureMs !== undefined ? opts.maxFutureMs : DEFAULT_MAX_FUTURE_MS;
  if (nowMs === null || reportTsMs === null || nowMs - reportTsMs > maxPast || nowMs - reportTsMs < -maxFuture) return reject(400, 'timestamp-out-of-window', 'signed report timestamp missing or outside replay window');
  const m = extractSummaryMetrics(report, sigCheck.hasClaims);
  const engineVersion = isObj(report.provenance.engine) && typeof report.provenance.engine.version === 'string' ? report.provenance.engine.version : null;
  return {
    ok: true, accepted: true, statusCode: 200,
    record: { repo, commitSha, engineVersion, suite: 'full', gateStatus: typeof report.provenance.gateStatus === 'string' ? report.provenance.gateStatus : null, acceptedAt: new Date(nowMs).toISOString(), ...m },
  };
}

function evaluatePlatformEntry(rawRepo, store, nowMs, maxAgeMs) {
  const slug = typeof rawRepo === 'string' ? rawRepo : (rawRepo && rawRepo.repo);
  const norm = normalizeRepo(slug);
  const label = typeof slug === 'string' && slug.trim() ? slug.trim() : norm;
  if (!norm) return { repo: label, status: 'red', reason: 'invalid_repo_slug', ageHours: null, commitSha: null, acceptedAt: null };
  const entry = store.get(norm) || null;
  const acceptedMs = isObj(entry) ? parseTimestampMs(entry.acceptedAt ?? entry.receivedAt ?? entry.received_at) : null;
  const commitSha = (isObj(entry) && typeof (entry.commitSha || entry.commit_sha) === 'string' && (entry.commitSha || entry.commit_sha).trim()) || null;
  if (acceptedMs === null) return { repo: label, status: 'red', reason: 'never_reported', ageHours: null, commitSha, acceptedAt: null };
  const ageMs = nowMs - acceptedMs;
  const ageHours = Number((ageMs / (60 * 60 * 1000)).toFixed(2));
  const acceptedAt = new Date(acceptedMs).toISOString();
  if (ageMs < 0) return { repo: label, status: 'red', reason: 'future_timestamp', ageHours, commitSha, acceptedAt };
  if (ageMs > maxAgeMs) return { repo: label, status: 'red', reason: 'stale_over_26h', ageHours, commitSha, acceptedAt };
  return { repo: label, status: 'green', reason: 'fresh', ageHours, commitSha, acceptedAt };
}

function evaluateEstateFreshness(input) {
  const opts = isObj(input) ? input : {};
  const { expectedRepos, latestByRepo } = opts;
  const notChecked = (reason) => ({ status: 'not_checked', checked: false, healthy: false, reason, platforms: [], staleRepos: [] });
  if (opts.maxAgeMs !== undefined && !isPosNum(opts.maxAgeMs)) return notChecked('invalid_max_age');
  const maxAgeMs = opts.maxAgeMs !== undefined ? opts.maxAgeMs : ESTATE_FRESHNESS_MAX_AGE_MS;
  if (!latestByRepo || typeof latestByRepo !== 'object' || Array.isArray(latestByRepo)) return notChecked('intake_store_unreadable');
  if (!Array.isArray(expectedRepos) || expectedRepos.length === 0) return notChecked('no_expected_repos');
  const nowMs = parseTimestampMs(opts.now !== undefined ? opts.now : Date.now());
  if (nowMs === null) return notChecked('invalid_clock');
  const store = new Map();
  for (const [k, v] of (latestByRepo instanceof Map ? latestByRepo.entries() : Object.entries(latestByRepo))) { const n = normalizeRepo(k); if (n) store.set(n, v); }
  const platforms = expectedRepos.map((item) => evaluatePlatformEntry(item, store, nowMs, maxAgeMs));
  const staleRepos = platforms.filter((p) => p.status !== 'green').map((p) => p.repo);
  const allGreen = staleRepos.length === 0;
  return {
    status: allGreen ? 'green' : 'red', checked: true, healthy: allGreen, reason: allGreen ? 'all_platforms_fresh' : 'stale_platforms_present',
    maxAgeMs, freshCount: platforms.length - staleRepos.length, totalCount: platforms.length, staleRepos, platforms,
  };
}

function redactTokens(t) { return String(t || '').replace(/\b(?:gtes|gtns|gtmcp)_[A-Za-z0-9_-]+/g, '[redacted-key]').replace(/Bearer\s+\S+/gi, 'Bearer [redacted]').trim(); }
function formatSubmitFailure(error) {
  let message = 'SUBMIT: NOT SENT unknown submission error';
  if (typeof error === 'string' && error.trim()) message = `SUBMIT: NOT SENT ${redactTokens(error)}`;
  else if (error instanceof Error) message = `SUBMIT: NOT SENT ${error.code ? `${error.code}: ` : ''}${redactTokens(error.message || 'error')}`;
  else if (isObj(error)) {
    if (error.accepted === false || typeof error.statusCode === 'number') message = `SUBMIT: REJECTED ${error.statusCode || 400} ${error.code || error.reason || 'rejected'}${error.detail ? ` (${redactTokens(error.detail)})` : ''}`;
    else if (error.message) message = `SUBMIT: NOT SENT ${redactTokens(error.message)}`;
  }
  return { exitCode: SUBMIT_FAILURE_EXIT_CODE, ok: false, message };
}

module.exports = {
  ESTATE_FRESH_HOURS, ESTATE_FRESHNESS_MAX_AGE_MS, SUBMIT_FAILURE_EXIT_CODE, DEFAULT_MAX_PAST_MS, DEFAULT_MAX_FUTURE_MS, MAX_REPORT_BYTES,
  normalizeRepo, verifyEstateReportSubmission, evaluateEstateFreshness, formatSubmitFailure,
};
