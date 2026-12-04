'use strict';

/**
 * ADR-027 Daily Estate Full Scan — Stage 1+3 core intake verification,
 * tenant isolation, 26h freshness evaluation, and non-silent CLI failure formatting.
 * Reuses `src/core/report-provenance.js` (Doctrine 4) for digests and HMAC verification.
 */

const crypto = require('crypto');
const { MIN_SIGNING_KEY_LENGTH, verifyReport, canonicalJson } = require('./report-provenance');

const ESTATE_FRESH_HOURS = 26;
const ESTATE_FRESHNESS_MAX_AGE_MS = ESTATE_FRESH_HOURS * 60 * 60 * 1000;
const SUBMIT_FAILURE_EXIT_CODE = 4;
const DEFAULT_MAX_PAST_MS = 60 * 60 * 1000;
const DEFAULT_MAX_FUTURE_MS = 5 * 60 * 1000;

function normalizeRepo(value) {
  if (typeof value !== 'string') return '';
  const s = value.trim().toLowerCase();
  return s && s.includes('/') && !/\s/.test(s) ? s : '';
}

function parseTimestampMs(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (value instanceof Date && Number.isFinite(value.getTime())) return value.getTime();
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function allowedTokenRepos(tokenRepo) {
  if (typeof tokenRepo === 'string') {
    const norm = normalizeRepo(tokenRepo);
    return norm ? [norm] : [];
  }
  return Array.isArray(tokenRepo) ? tokenRepo.map(normalizeRepo).filter(Boolean) : [];
}

function extractSuite(report) {
  const raw = report.suite || (report.gatetest && report.gatetest.suite) || (report.provenance && report.provenance.suite) || '';
  return typeof raw === 'string' ? raw.trim().toLowerCase() : '';
}

function extractCommitSha(report) {
  const sha = report.commitSha || report.commit_sha
    || (report.gatetest && report.gatetest.commitSha)
    || (report.provenance && report.provenance.engine && report.provenance.engine.commit) || null;
  return typeof sha === 'string' && sha.trim() ? sha.trim() : null;
}

function extractReportTimestampMs(report) {
  for (const val of [report.timestamp, report.generatedAt, report.gatetest && report.gatetest.timestamp, report.provenance && report.provenance.timestamp]) {
    const ms = parseTimestampMs(val);
    if (ms !== null) return ms;
  }
  return null;
}

function checkFileCoverage(src) {
  if (!src || typeof src !== 'object') return { ok: true };
  const { filesRead: read, filesTotal: total } = src;
  if (typeof read !== 'number' || typeof total !== 'number') return { ok: true };
  if (!Number.isFinite(read) || !Number.isFinite(total) || read < 0 || total < 0) {
    return { ok: false, detail: 'invalid file coverage counts' };
  }
  if (read >= total) return { ok: true };
  const excl = typeof src.filesExcluded === 'number' ? src.filesExcluded
    : Array.isArray(src.excludedFiles) ? src.excludedFiles.length
      : typeof src.excludedFiles === 'number' ? src.excludedFiles : 0;
  if (excl > 0 && src.cleanExclusion !== false && read + excl >= total) return { ok: true };
  return { ok: false, detail: `filesRead (${read}) < filesTotal (${total}) without clean exclusion` };
}

function checkUncapped(report) {
  if (report.capped === true || report.truncated === true) {
    return { ok: false, detail: 'report marked capped or truncated' };
  }
  const s = report.summary && typeof report.summary === 'object' ? report.summary : null;
  if (s && (s.budgetLimited === true || s.interrupted === true || s.nothingChecked === true)) {
    return { ok: false, detail: 'summary indicates incomplete scan' };
  }
  if (s && Array.isArray(s.deferred) && s.deferred.length > 0) {
    return { ok: false, detail: 'summary reports deferred modules' };
  }
  const p = report.provenance && typeof report.provenance === 'object' ? report.provenance : null;
  if (p && p.honesty && (p.honesty.budgetLimited === true || p.honesty.interrupted === true || p.honesty.nothingChecked === true)) {
    return { ok: false, detail: 'provenance indicates incomplete scan' };
  }
  if (p && p.scope && p.scope.diffOnly === true) return { ok: false, detail: 'diff-only scan is not uncapped full' };
  if (p && p.modules && Array.isArray(p.modules.deferred) && p.modules.deferred.length > 0) {
    return { ok: false, detail: 'provenance lists deferred modules' };
  }
  for (const scope of [report, report.coverage, s]) {
    const cov = checkFileCoverage(scope);
    if (!cov.ok) return cov;
  }
  return { ok: true };
}

function checkSignature(report, verifySignature, signingKey) {
  const sig = report.signature;
  const missing = !sig || (typeof sig === 'string' && !sig.trim())
    || (typeof sig === 'object' && (!sig.signature || Boolean(sig.unsigned)));
  if (missing) return { ok: false, detail: 'report signature missing or unsigned' };
  if (typeof verifySignature === 'function') {
    try {
      const out = verifySignature(report);
      if (out === true || (out && typeof out === 'object' && out.ok === true)) return { ok: true };
      return { ok: false, detail: (out && out.reason) || 'signature verification rejected' };
    } catch (err) {
      return { ok: false, detail: err && err.message ? err.message : 'signature verifier threw' };
    }
  }
  if (typeof signingKey === 'string' && signingKey.length >= MIN_SIGNING_KEY_LENGTH) {
    const res = verifyReport(report, signingKey);
    return res && res.ok ? { ok: true } : { ok: false, detail: (res && res.reason) || 'HMAC verification failed' };
  }
  return { ok: false, detail: 'signature verifier or valid signing key required' };
}

function extractSummaryMetrics(report) {
  const fs = report.findingSummary && typeof report.findingSummary === 'object' ? report.findingSummary : null;
  const prov = report.provenance && typeof report.provenance === 'object' ? report.provenance : null;
  const findingsCount = typeof report.findingsCount === 'number' ? report.findingsCount
    : fs && typeof fs.total === 'number' ? fs.total
      : Array.isArray(report.findings) ? report.findings.length
        : prov && prov.findings && typeof prov.findings.count === 'number' ? prov.findings.count : 0;
  const blockingCount = typeof report.blockingCount === 'number' ? report.blockingCount
    : fs && typeof fs.blocking === 'number' ? fs.blocking
      : report.summary && report.summary.checks && typeof report.summary.checks.blockingErrors === 'number'
        ? report.summary.checks.blockingErrors
        : Array.isArray(report.findings) ? report.findings.filter((f) => f && f.blocking === true).length : 0;
  const notCheckedCount = typeof report.notCheckedCount === 'number' ? report.notCheckedCount
    : Array.isArray(report.notChecked) ? report.notChecked.length
      : prov && Array.isArray(prov.notChecked) ? prov.notChecked.length : 0;
  const digest = (prov && prov.findings && typeof prov.findings.sha256 === 'string' && prov.findings.sha256)
    || (typeof report.digest === 'string' && report.digest.trim())
    || crypto.createHash('sha256').update(canonicalJson(report)).digest('hex');
  return { findingsCount, blockingCount, notCheckedCount, digest };
}

const reject = (statusCode, reason, detail) => ({ accepted: false, statusCode, reason, detail });

function verifyEstateReportSubmission(input) {
  const opts = input && typeof input === 'object' ? input : {};
  const repo = normalizeRepo(opts.repo);
  const allowed = allowedTokenRepos(opts.tokenRepo);
  if (!repo || allowed.length === 0 || !allowed.includes(repo)) {
    return reject(403, 'tenant_repo_mismatch', 'token repo scope does not match submission repo');
  }
  const report = opts.report;
  if (!report || typeof report !== 'object' || Array.isArray(report)) {
    return reject(401, 'invalid_signature', 'report payload missing');
  }
  if (typeof report.repo === 'string' && report.repo.trim() && normalizeRepo(report.repo) !== repo) {
    return reject(403, 'tenant_repo_mismatch', 'report payload repo does not match submission repo');
  }
  const sigCheck = checkSignature(report, opts.verifySignature, opts.signingKey);
  if (!sigCheck.ok) return reject(401, 'invalid_signature', sigCheck.detail);
  const suite = extractSuite(report);
  if (suite !== 'full') return reject(400, 'suite_must_be_full', `expected suite "full", received "${suite || 'none'}"`);
  const uncapped = checkUncapped(report);
  if (!uncapped.ok) return reject(400, 'scan_must_be_uncapped', uncapped.detail);
  const nowMs = parseTimestampMs(opts.now !== undefined ? opts.now : Date.now());
  const reportTsMs = extractReportTimestampMs(report);
  const maxPast = typeof opts.maxPastMs === 'number' && opts.maxPastMs >= 0 ? opts.maxPastMs : DEFAULT_MAX_PAST_MS;
  const maxFuture = typeof opts.maxFutureMs === 'number' && opts.maxFutureMs >= 0 ? opts.maxFutureMs : DEFAULT_MAX_FUTURE_MS;
  if (nowMs === null || reportTsMs === null || nowMs - reportTsMs > maxPast || nowMs - reportTsMs < -maxFuture) {
    return reject(400, 'timestamp_out_of_window', 'report timestamp missing or outside replay window');
  }
  const m = extractSummaryMetrics(report);
  return {
    accepted: true,
    statusCode: 200,
    record: {
      repo, commitSha: extractCommitSha(report), acceptedAt: new Date(nowMs).toISOString(),
      findingsCount: m.findingsCount, blockingCount: m.blockingCount, notCheckedCount: m.notCheckedCount, digest: m.digest,
    },
  };
}

function normalizeStore(latestByRepo) {
  const map = new Map();
  const entries = latestByRepo instanceof Map ? latestByRepo.entries() : Object.entries(latestByRepo);
  for (const [k, v] of entries) {
    const norm = normalizeRepo(k);
    if (norm) map.set(norm, v);
  }
  return map;
}

function evaluatePlatformEntry(rawRepo, store, nowMs, maxAgeMs) {
  const slug = typeof rawRepo === 'string' ? rawRepo : (rawRepo && rawRepo.repo);
  const norm = normalizeRepo(slug);
  const label = typeof slug === 'string' && slug.trim() ? slug.trim() : norm;
  const entry = norm ? store.get(norm) : null;
  const acceptedMs = entry && typeof entry === 'object' ? parseTimestampMs(entry.acceptedAt ?? entry.receivedAt ?? entry.received_at) : null;
  const commitSha = (entry && (entry.commitSha || entry.commit_sha)) || null;
  if (acceptedMs === null) {
    return { repo: label, status: 'red', reason: 'never_reported', ageHours: null, commitSha, acceptedAt: null };
  }
  const ageMs = nowMs - acceptedMs;
  const ageHours = Number((ageMs / (60 * 60 * 1000)).toFixed(2));
  const acceptedAt = new Date(acceptedMs).toISOString();
  if (ageMs > maxAgeMs) return { repo: label, status: 'red', reason: 'stale_over_26h', ageHours, commitSha, acceptedAt };
  return { repo: label, status: 'green', reason: 'fresh', ageHours, commitSha, acceptedAt };
}

function evaluateEstateFreshness(input) {
  const opts = input && typeof input === 'object' ? input : {};
  const { expectedRepos, latestByRepo } = opts;
  const maxAgeMs = typeof opts.maxAgeMs === 'number' && opts.maxAgeMs > 0 ? opts.maxAgeMs : ESTATE_FRESHNESS_MAX_AGE_MS;
  const notChecked = (reason) => ({ status: 'not_checked', checked: false, healthy: false, reason, platforms: [], staleRepos: [] });
  if (!latestByRepo || typeof latestByRepo !== 'object' || Array.isArray(latestByRepo)) return notChecked('intake_store_unreadable');
  if (!Array.isArray(expectedRepos) || expectedRepos.length === 0) return notChecked('no_expected_repos');
  const nowMs = parseTimestampMs(opts.now !== undefined ? opts.now : Date.now());
  if (nowMs === null) return notChecked('invalid_clock');
  const store = normalizeStore(latestByRepo);
  const platforms = expectedRepos.map((item) => evaluatePlatformEntry(item, store, nowMs, maxAgeMs));
  const staleRepos = platforms.filter((p) => p.status !== 'green').map((p) => p.repo);
  const allGreen = staleRepos.length === 0;
  return {
    status: allGreen ? 'green' : 'red', checked: true, healthy: allGreen,
    reason: allGreen ? 'all_platforms_fresh' : 'stale_platforms_present',
    maxAgeMs, freshCount: platforms.length - staleRepos.length, totalCount: platforms.length, staleRepos, platforms,
  };
}

function redactTokens(text) {
  return String(text || '').replace(/\b(?:gtes|gtns|gtmcp)_[A-Za-z0-9_-]+/g, '[redacted-key]')
    .replace(/Bearer\s+\S+/gi, 'Bearer [redacted]').trim();
}

function formatSubmitFailure(error) {
  let message = 'SUBMIT: NOT SENT unknown submission error';
  if (typeof error === 'string' && error.trim()) {
    message = `SUBMIT: NOT SENT ${redactTokens(error)}`;
  } else if (error instanceof Error) {
    message = `SUBMIT: NOT SENT ${error.code ? `${error.code}: ` : ''}${redactTokens(error.message || 'error')}`;
  } else if (error && typeof error === 'object') {
    if (error.accepted === false || typeof error.statusCode === 'number') {
      const detail = error.detail ? ` (${redactTokens(error.detail)})` : '';
      message = `SUBMIT: REJECTED ${error.statusCode || 400} ${error.reason || 'rejected'}${detail}`;
    } else if (error.message) {
      message = `SUBMIT: NOT SENT ${redactTokens(error.message)}`;
    }
  }
  return { exitCode: SUBMIT_FAILURE_EXIT_CODE, ok: false, message };
}

module.exports = {
  ESTATE_FRESH_HOURS, ESTATE_FRESHNESS_MAX_AGE_MS, SUBMIT_FAILURE_EXIT_CODE,
  DEFAULT_MAX_PAST_MS, DEFAULT_MAX_FUTURE_MS,
  verifyEstateReportSubmission, evaluateEstateFreshness, formatSubmitFailure,
};
