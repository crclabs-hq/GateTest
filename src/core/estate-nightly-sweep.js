'use strict';
/**
 * ADR-012 Continuous Estate Scanning — Stage A/B Registry Validator,
 * CRON_SECRET Verifier, and Deterministic Nightly Sweep Planner.
 * Pure core module: zero env reads, zero I/O, three-state honesty.
 */

const crypto = require('crypto');
const { DEFAULT_CONFIG } = require('./config');

const VALID_HOSTS = Object.freeze(new Set(['merjax', 'gluecron', 'github'])); // retired-ok: ADR-012 legacy host compatibility
const VALID_SUITES = Object.freeze(new Set([...Object.keys(DEFAULT_CONFIG.suites), 'smart', 'deterministic']));
const REPO_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}\/[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const HANDLE_RE = /^@?[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const IPV4_RE = /\b\d{1,3}(?:\.\d{1,3}){3}\b/;
const DEFAULT_MAX_DURATION_SEC = 300;
const MAX_DURATION_CEILING_SEC = 3600;
const DEFAULT_MAX_ENQUEUE_PER_RUN = 20;
const DEDUPE_PREFIX = 'estate';

const makeViolation = (index, repo, code, message) => ({ index, repo, code, message });

function hasIpAddress(entry) {
  return [entry.repo, entry.host, entry.ownerEmail, entry.ownerHandle, entry.suite]
    .some((v) => typeof v === 'string' && IPV4_RE.test(v));
}

function validateOwnerRouting(entry, index, repoLabel, violations) {
  let ownerEmail = null;
  let ownerHandle = null;
  if (entry.ownerEmail !== undefined && entry.ownerEmail !== null && entry.ownerEmail !== '') {
    if (typeof entry.ownerEmail !== 'string' || !EMAIL_RE.test(entry.ownerEmail.trim())) {
      violations.push(makeViolation(index, repoLabel, 'invalid_owner_email', 'ownerEmail must be a valid email address'));
    } else {
      ownerEmail = entry.ownerEmail.trim();
    }
  }
  if (entry.ownerHandle !== undefined && entry.ownerHandle !== null && entry.ownerHandle !== '') {
    if (typeof entry.ownerHandle !== 'string' || !HANDLE_RE.test(entry.ownerHandle.trim())) {
      violations.push(makeViolation(index, repoLabel, 'invalid_owner_handle', 'ownerHandle must be a valid handle'));
    } else {
      ownerHandle = entry.ownerHandle.trim();
    }
  }
  if (!ownerEmail && !ownerHandle) {
    violations.push(makeViolation(index, repoLabel, 'missing_owner_route', 'ownerHandle or ownerEmail is required'));
  }
  return { ownerEmail, ownerHandle };
}

function validateDurationAndEnabled(entry, index, repoLabel, violations) {
  if (entry.enabled !== undefined && typeof entry.enabled !== 'boolean') {
    violations.push(makeViolation(index, repoLabel, 'invalid_enabled', 'enabled must be a boolean'));
  }
  let maxDurationSec = DEFAULT_MAX_DURATION_SEC;
  if (entry.maxDurationSec !== undefined) {
    const ok = Number.isInteger(entry.maxDurationSec)
      && entry.maxDurationSec >= 1 && entry.maxDurationSec <= MAX_DURATION_CEILING_SEC;
    if (!ok) {
      violations.push(makeViolation(index, repoLabel, 'invalid_max_duration',
        `maxDurationSec must be an integer between 1 and ${MAX_DURATION_CEILING_SEC}`));
    } else {
      maxDurationSec = entry.maxDurationSec;
    }
  }
  return { enabled: entry.enabled !== false, maxDurationSec };
}

function validateRegistryEntry(entry, index, seenRepos, violations) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    violations.push(makeViolation(index, null, 'invalid_entry', 'registry entry must be an object'));
    return null;
  }
  const startCount = violations.length;
  const repo = typeof entry.repo === 'string' ? entry.repo.trim() : '';
  const repoLabel = repo || null;
  if (!repo || !REPO_RE.test(repo) || repo.includes('..')) {
    violations.push(makeViolation(index, repoLabel, 'invalid_repo', 'repo must match owner/repo format'));
  } else {
    const key = repo.toLowerCase();
    if (seenRepos.has(key)) violations.push(makeViolation(index, repoLabel, 'duplicate_repo', `duplicate repository "${repo}"`));
    seenRepos.add(key);
  }
  const host = typeof entry.host === 'string' ? entry.host.trim().toLowerCase() : '';
  if (!VALID_HOSTS.has(host)) violations.push(makeViolation(index, repoLabel, 'invalid_host', `unsupported host "${entry.host}"`));
  const suite = typeof entry.suite === 'string' ? entry.suite.trim() : '';
  if (!VALID_SUITES.has(suite)) violations.push(makeViolation(index, repoLabel, 'invalid_suite', `unsupported suite "${entry.suite}"`));
  const { enabled, maxDurationSec } = validateDurationAndEnabled(entry, index, repoLabel, violations);
  const { ownerEmail, ownerHandle } = validateOwnerRouting(entry, index, repoLabel, violations);
  if (hasIpAddress(entry)) {
    violations.push(makeViolation(index, repoLabel, 'ip_address_forbidden', 'IP addresses are forbidden in estate registry entries'));
  }
  if (violations.length > startCount) return null;
  return { repo, host, ownerEmail, ownerHandle, enabled, suite, maxDurationSec };
}

function validateEstateRegistry(registry) {
  if (!Array.isArray(registry)) {
    return {
      status: 'NOT CHECKED', validRepos: [], disabledRepos: [],
      violations: [makeViolation(-1, null, 'invalid_registry', 'registry must be an array')],
    };
  }
  if (registry.length === 0) {
    return {
      status: 'NOT CHECKED', validRepos: [], disabledRepos: [],
      violations: [makeViolation(-1, null, 'empty_registry', 'registry contains no repositories')],
    };
  }
  const validRepos = [];
  const disabledRepos = [];
  const violations = [];
  const seenRepos = new Set();
  for (let i = 0; i < registry.length; i += 1) {
    const normalized = validateRegistryEntry(registry[i], i, seenRepos, violations);
    if (!normalized) continue;
    if (normalized.enabled) validRepos.push(normalized);
    else disabledRepos.push(normalized);
  }
  return { status: violations.length > 0 ? 'BLOCKED' : 'PASSED', validRepos, disabledRepos, violations };
}

function verifyCronSweepAuth(opts) {
  const { providedSecret, expectedSecret } = opts && typeof opts === 'object' ? opts : {};
  if (typeof expectedSecret !== 'string' || expectedSecret.trim().length === 0) {
    return { authorized: false, status: 'NOT CHECKED', reason: 'expectedSecret is not configured' };
  }
  if (typeof providedSecret !== 'string' || providedSecret.trim().length === 0) {
    return { authorized: false, status: 'BLOCKED', reason: 'providedSecret is missing or empty' };
  }
  const providedDigest = crypto.createHash('sha256').update(providedSecret, 'utf8').digest();
  const expectedDigest = crypto.createHash('sha256').update(expectedSecret, 'utf8').digest();
  const matched = crypto.timingSafeEqual(providedDigest, expectedDigest);
  return matched
    ? { authorized: true, status: 'PASSED', reason: null }
    : { authorized: false, status: 'BLOCKED', reason: 'invalid cron sweep secret' };
}

function parseUtcDay(now) {
  if (now === undefined) return new Date().toISOString().slice(0, 10);
  if (now instanceof Date || typeof now === 'string' || typeof now === 'number') {
    const parsed = now instanceof Date ? now : new Date(now);
    if (!Number.isNaN(parsed.getTime())) return parsed.toISOString().slice(0, 10);
  }
  return null;
}

function normalizeQueuedSet(activeQueuedRepos) {
  if (activeQueuedRepos === undefined || activeQueuedRepos === null) return { ok: true, set: new Set() };
  if (!(activeQueuedRepos instanceof Set) && !Array.isArray(activeQueuedRepos)) return { ok: false, set: null };
  const set = new Set();
  for (const item of activeQueuedRepos) {
    if (typeof item !== 'string' || item.trim().length === 0) return { ok: false, set: null };
    set.add(item.trim().toLowerCase());
  }
  return { ok: true, set };
}

function compareRepoAsc(a, b) {
  const la = a.repo.toLowerCase();
  const lb = b.repo.toLowerCase();
  return la < lb ? -1 : (la > lb ? 1 : 0);
}

function emptyPlan(status, day, violations) {
  return { status, day, toEnqueue: [], skippedAlreadyQueued: [], deferredByCap: [], ownerRoutes: {}, violations };
}

function buildEnqueuePlan(sortedRepos, queuedSet, day, maxEnqueuePerRun) {
  const toEnqueue = [];
  const skippedAlreadyQueued = [];
  const deferredByCap = [];
  const ownerRoutes = {};
  for (const entry of sortedRepos) {
    ownerRoutes[entry.repo] = { ownerHandle: entry.ownerHandle, ownerEmail: entry.ownerEmail, host: entry.host };
    if (queuedSet.has(entry.repo.toLowerCase())) {
      skippedAlreadyQueued.push(entry.repo);
      continue;
    }
    if (toEnqueue.length >= maxEnqueuePerRun) {
      deferredByCap.push(entry.repo);
      continue;
    }
    toEnqueue.push({
      repo: entry.repo,
      host: entry.host,
      suite: entry.suite,
      maxDurationSec: entry.maxDurationSec,
      dedupeKey: [DEDUPE_PREFIX, entry.repo, day].join(':'),
      day,
      source: 'estate',
      ownerHandle: entry.ownerHandle,
      ownerEmail: entry.ownerEmail,
    });
  }
  return { status: 'PASSED', day, toEnqueue, skippedAlreadyQueued, deferredByCap, ownerRoutes, violations: [] };
}

function planNightlyEstateSweep(opts) {
  const { registry, activeQueuedRepos, now, maxEnqueuePerRun = DEFAULT_MAX_ENQUEUE_PER_RUN } =
    opts && typeof opts === 'object' ? opts : {};
  const validation = validateEstateRegistry(registry);
  if (validation.status !== 'PASSED') return emptyPlan(validation.status, null, validation.violations);
  const day = parseUtcDay(now);
  if (!day) {
    return emptyPlan('NOT CHECKED', null, [
      makeViolation(-1, null, 'invalid_now', 'now must be a valid Date, ISO string, or timestamp'),
    ]);
  }
  if (!Number.isInteger(maxEnqueuePerRun) || maxEnqueuePerRun < 1) {
    return emptyPlan('BLOCKED', day, [
      makeViolation(-1, null, 'invalid_cap', 'maxEnqueuePerRun must be a positive integer'),
    ]);
  }
  const queued = normalizeQueuedSet(activeQueuedRepos);
  if (!queued.ok) {
    return emptyPlan('BLOCKED', day, [
      makeViolation(-1, null, 'invalid_active_queue', 'activeQueuedRepos must be an array or Set of repo strings'),
    ]);
  }
  if (validation.validRepos.length === 0) {
    return emptyPlan('NOT CHECKED', day, [
      makeViolation(-1, null, 'no_enabled_repos', 'no enabled estate repositories to sweep'),
    ]);
  }
  const sorted = [...validation.validRepos].sort(compareRepoAsc);
  return buildEnqueuePlan(sorted, queued.set, day, maxEnqueuePerRun);
}

module.exports = {
  VALID_HOSTS,
  VALID_SUITES,
  validateEstateRegistry,
  verifyCronSweepAuth,
  planNightlyEstateSweep,
};
