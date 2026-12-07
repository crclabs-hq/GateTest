'use strict';

/**
 * Hosted `/wp` site-URL handoff and 11-check honest coverage verifier (GT-F.265 / KI 203).
 */

const net = require('net');
const { isPrivateOrReservedIp, isMetadataHost, isMetadataAddress, isInternalMeshAddress } = require('./ssrf-guard');

const WP_ELEVEN_CHECKS = Object.freeze([
  'wp-admin-protection',
  'wp-backup-validation',
  'wp-exposed-files',
  'wp-malware-patterns',
  'wp-php-version-eol',
  'wp-plugin-cve-check',
  'wp-probe-judge',
  'wp-theme-abandonment',
  'wp-user-enumerate',
  'wp-version-leak',
  'wp-xmlrpc-exposed',
]);

const WP_ELEVEN_CHECK_SET = new Set(WP_ELEVEN_CHECKS);
const EXTRA_METADATA_HOSTS = new Set(['metadata.azure.com', 'metadata.aws.internal', 'metadata.internal', 'metadata.packet.net']);
const INTERNAL_TLDS = ['.localhost', '.local', '.internal', '.lan', '.corp', '.home.arpa'];
const NON_EXECUTED_STATUSES = new Set([
  'skipped', 'not_checked', 'not checked', 'not-checked',
  'unexecuted', 'error', 'errored', 'crashed', 'pending', 'cancelled', 'canceled',
]);
const BLOCKING_STATUSES = new Set(['blocked', 'failed', 'fail']);
const BLOCKING_SEVERITIES = new Set(['error', 'critical', 'high']);
const VALID_HOST_RE = /^[a-z0-9.-]+$/;
const LOOPBACK_V4_RE = /^127\./;

function hasControlOrWhitespace(str) {
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) return true;
  }
  return false;
}

function normalizeWpCheckId(rawId) {
  if (typeof rawId !== 'string') return null;
  const trimmed = rawId.trim();
  return trimmed ? trimmed.replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase() : null;
}

function classifyBlockedHost(hostname) {
  const bare = String(hostname || '').toLowerCase().trim().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (!bare) return 'invalid_hostname';
  if (bare === 'localhost' || bare.endsWith('.localhost')) return 'ssrf_blocked_loopback';

  if (EXTRA_METADATA_HOSTS.has(bare) || bare.endsWith('.metadata.google.internal') || isMetadataHost(bare)) {
    return bare.startsWith('169.254.') && bare !== '169.254.169.254' ? 'ssrf_blocked_link_local' : 'ssrf_blocked_metadata';
  }
  if (net.isIP(bare) !== 0) {
    if (isInternalMeshAddress(bare)) return 'ssrf_blocked_private_ip';
    if (isMetadataAddress(bare)) return bare === '169.254.169.254' ? 'ssrf_blocked_metadata' : 'ssrf_blocked_link_local';
    if (isPrivateOrReservedIp(bare)) {
      return LOOPBACK_V4_RE.test(bare) || bare === '::1' || bare === '0:0:0:0:0:0:0:1' ? 'ssrf_blocked_loopback' : 'ssrf_blocked_private_ip';
    }
    return null;
  }
  if (INTERNAL_TLDS.some((tld) => bare.endsWith(tld))) return 'ssrf_blocked_internal_domain';
  if (!bare.includes('.')) return 'ssrf_blocked_local_hostname';
  if (!VALID_HOST_RE.test(bare) || bare.startsWith('.') || bare.includes('..')) return 'invalid_hostname';
  return null;
}

function notCheckedUrl(reason) {
  return { ok: false, status: 'NOT CHECKED', reason, siteUrl: null };
}

function resolveHostedWpSiteUrl(input, options = {}) {
  if (typeof input !== 'string') return notCheckedUrl('missing_site_url');
  const trimmed = input.trim();
  if (!trimmed) return notCheckedUrl('missing_site_url');
  if (hasControlOrWhitespace(trimmed)) return notCheckedUrl('invalid_site_url');

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch (err) {
    return notCheckedUrl(err && err.code === 'ERR_INVALID_URL' ? 'invalid_site_url' : 'unparseable_site_url');
  }

  const allowHttp = Boolean(options && options.allowHttp === true);
  if (parsed.protocol === 'http:' && !allowHttp) return notCheckedUrl('http_not_allowed');
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return notCheckedUrl('disallowed_protocol');

  const blockedReason = classifyBlockedHost(parsed.hostname);
  if (blockedReason) return notCheckedUrl(blockedReason);

  parsed.username = '';
  parsed.password = '';
  parsed.hash = '';

  const origin = parsed.origin;
  const siteUrl = parsed.pathname === '/' && !parsed.search ? origin : `${origin}${parsed.pathname}${parsed.search}`;
  return { ok: true, siteUrl, origin };
}

function buildWpHostedScanOptions(baseOptions, siteUrlInput, urlOptions = {}) {
  const base = baseOptions && typeof baseOptions === 'object' ? { ...baseOptions } : {};
  const allowHttp = Boolean((urlOptions && urlOptions.allowHttp === true) || base.allowHttp === true);
  const candidate = siteUrlInput !== undefined ? siteUrlInput : (base.siteUrl ?? base.targetUrl ?? base.wpUrl ?? null);
  const resolved = resolveHostedWpSiteUrl(candidate, { allowHttp });
  const siteUrl = resolved.ok ? resolved.siteUrl : null;
  return {
    ...base,
    siteUrl,
    targetUrl: siteUrl,
    wpUrl: siteUrl,
    siteOrigin: resolved.ok ? resolved.origin : null,
    siteUrlProvided: resolved.ok,
    wpChecksExpected: WP_ELEVEN_CHECKS,
    wpChecksSkippedReason: resolved.ok ? null : resolved.reason,
  };
}

function resolveExpectedChecks(options) {
  const raw = options && Array.isArray(options.expectedChecks) ? options.expectedChecks
    : (options && Array.isArray(options.wpChecksExpected) ? options.wpChecksExpected : null);
  if (!raw || raw.length === 0) return WP_ELEVEN_CHECKS;
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    const id = normalizeWpCheckId(item);
    if (id && !seen.has(id)) { seen.add(id); out.push(id); }
  }
  return out.length > 0 ? out : WP_ELEVEN_CHECKS;
}

function indexModuleResults(moduleResults, expectedSet = WP_ELEVEN_CHECK_SET) {
  const byId = new Map();
  if (Array.isArray(moduleResults)) {
    for (const entry of moduleResults) {
      if (!entry || typeof entry !== 'object') continue;
      const id = normalizeWpCheckId(entry.module || entry.id || entry.name || entry.checkId);
      if (id && expectedSet.has(id)) byId.set(id, entry);
    }
    return byId;
  }
  if (moduleResults && typeof moduleResults === 'object') {
    for (const [key, entry] of Object.entries(moduleResults)) {
      const id = normalizeWpCheckId(key);
      if (id && expectedSet.has(id) && entry && typeof entry === 'object') byId.set(id, entry);
    }
  }
  return byId;
}

function hasBlockingFindings(entry, status) {
  if (BLOCKING_STATUSES.has(status) || entry.passed === false) return true;
  if (typeof entry.blockingFindings === 'number' && entry.blockingFindings > 0) return true;
  if (Array.isArray(entry.blockingFindings) && entry.blockingFindings.length > 0) return true;
  if (Array.isArray(entry.findings)) {
    const flagged = entry.findings.some(
      (f) => f && f.blocking !== false && (f.blocking === true || BLOCKING_SEVERITIES.has(String(f.severity || '').toLowerCase())),
    );
    if (flagged) return true;
  }
  if (Array.isArray(entry.checks)) {
    return entry.checks.some(
      (c) => c && c.passed === false && c.notChecked !== true && c.blocking !== false
        && (c.blocking === true || c.severity === undefined || BLOCKING_SEVERITIES.has(String(c.severity).toLowerCase())),
    );
  }
  return false;
}

function inspectCheckEntry(entry) {
  if (!entry || typeof entry !== 'object') return { executed: false, blocking: false, skipReason: 'missing' };
  const status = typeof entry.status === 'string' ? entry.status.trim().toLowerCase() : '';
  if (entry.executed === false || entry.skipped === true || entry.notChecked === true
    || entry.skipKind === 'not_checked' || NON_EXECUTED_STATUSES.has(status)) {
    return { executed: false, blocking: false, skipReason: String(entry.reason || entry.skipReason || entry.error || status || 'skipped') };
  }
  const blocking = hasBlockingFindings(entry, status);
  if (Array.isArray(entry.checks) && entry.checks.length > 0 && !blocking) {
    const unverified = entry.checks.find((c) => c && c.notChecked === true);
    if (unverified) return { executed: false, blocking: false, skipReason: unverified.message || 'not_checked' };
  }
  return { executed: true, blocking, skipReason: null };
}

function collectCoverageBuckets(moduleResults, expectedChecks = WP_ELEVEN_CHECKS) {
  const byId = indexModuleResults(moduleResults, new Set(expectedChecks));
  const executedChecks = [];
  const missingChecks = [];
  const blockingChecks = [];
  const skippedReasons = {};

  for (const id of expectedChecks) {
    const verdict = inspectCheckEntry(byId.get(id));
    if (!verdict.executed) {
      missingChecks.push(id);
      if (verdict.skipReason) skippedReasons[id] = verdict.skipReason;
      continue;
    }
    executedChecks.push(id);
    if (verdict.blocking) blockingChecks.push(id);
  }
  return { executedChecks, missingChecks, blockingChecks, skippedReasons };
}

function buildCoverageResult(status, buckets, siteUrlProvided, message, totalExpected = WP_ELEVEN_CHECKS.length) {
  return {
    status,
    executedChecks: buckets.executedChecks,
    missingChecks: buckets.missingChecks,
    blockingChecks: buckets.blockingChecks,
    skippedReasons: buckets.skippedReasons,
    totalExpected,
    siteUrlProvided,
    message,
  };
}

function evaluateWpElevenCheckCoverage(moduleResults, options = {}) {
  const siteUrlProvided = Boolean(options && options.siteUrlProvided === true);
  const expectedChecks = resolveExpectedChecks(options);
  const totalExpected = expectedChecks.length;

  if (!siteUrlProvided) {
    const suffix = options && typeof options.wpChecksSkippedReason === 'string' && options.wpChecksSkippedReason
      ? ` (${options.wpChecksSkippedReason})` : '';
    const empty = { executedChecks: [], missingChecks: [...expectedChecks], blockingChecks: [], skippedReasons: {} };
    const msg = `Live WordPress checks were not checked: no validated hosted site URL was provided${suffix}, so ${totalExpected} WordPress checks could not run.`;
    return buildCoverageResult('NOT CHECKED', empty, false, msg, totalExpected);
  }

  const buckets = collectCoverageBuckets(moduleResults, expectedChecks);
  if (buckets.blockingChecks.length > 0) {
    const extra = buckets.missingChecks.length > 0 ? ` (${buckets.missingChecks.length} additional check(s) did not run: ${buckets.missingChecks.join(', ')}).` : '.';
    const msg = `WordPress hosted scan blocked: ${buckets.blockingChecks.length} check(s) reported blocking findings (${buckets.blockingChecks.join(', ')})${extra}`;
    return buildCoverageResult('BLOCKED', buckets, true, msg, totalExpected);
  }
  if (buckets.missingChecks.length > 0) {
    const msg = `WordPress hosted scan incomplete: ${buckets.executedChecks.length} of ${totalExpected} checks executed; ${buckets.missingChecks.length} did not run (${buckets.missingChecks.join(', ')}). Refusing PASSED.`;
    return buildCoverageResult('NOT CHECKED', buckets, true, msg, totalExpected);
  }
  const msg = `All ${totalExpected} WordPress checks executed cleanly against the hosted site URL with zero blocking findings.`;
  return buildCoverageResult('PASSED', buckets, true, msg, totalExpected);
}

module.exports = {
  WP_ELEVEN_CHECKS,
  normalizeWpCheckId,
  resolveHostedWpSiteUrl,
  buildWpHostedScanOptions,
  evaluateWpElevenCheckCoverage,
};
