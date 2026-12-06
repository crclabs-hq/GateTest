'use strict';

/**
 * Deterministic fleet crawl pre-flight target validator and post-run honesty
 * verifier. Pure offline logic (zero network I/O, zero process spawning):
 * reuses src/core/ssrf-guard.js and enforces PASSED / BLOCKED / NOT CHECKED.
 */

const net = require('net');
const {
  isPrivateOrReservedIp,
  isMetadataAddress,
  isInternalMeshAddress,
  isMetadataHost,
  literalHostBlockReason,
} = require('./ssrf-guard');
const { validateDomainForProbing } = require('./pentest/dns-verify');

const DEFAULT_MAX_PAGES_PER_SITE = 60;
const DEFAULT_MAX_TOTAL_PAGES = 600;
const DEFAULT_MIN_PROBE_SUCCESS_RATE = 0.95;
const DEFAULT_MAX_BROKEN_PAGES = 0;

const isPositiveInt = (v) => typeof v === 'number' && Number.isInteger(v) && v >= 1;
const isNonNegInt = (v) => typeof v === 'number' && Number.isInteger(v) && v >= 0;

function checkResolvedIps(resolvedIps) {
  if (resolvedIps === undefined || resolvedIps === null) return null;
  if (!Array.isArray(resolvedIps)) return { code: 'invalid-resolved-ips', message: 'resolvedIps must be an array' };
  for (const ip of resolvedIps) {
    if (typeof ip !== 'string' || !ip.trim()) return { code: 'invalid-resolved-ips', message: 'resolvedIps contains an invalid entry' };
    if (isMetadataAddress(ip)) return { code: 'ssrf-metadata-host', message: `Resolved IP "${ip}" is a cloud metadata address` };
    if (isInternalMeshAddress(ip)) return { code: 'ssrf-internal-mesh', message: `Resolved IP "${ip}" is in the internal service mesh` };
    if (isPrivateOrReservedIp(ip)) return { code: 'ssrf-private-ip', message: `Resolved IP "${ip}" is private or reserved` };
  }
  return null;
}

function validateTargetUrl(rawUrl, resolvedIps) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return { ok: false, code: 'invalid-url', message: 'Target URL must be a non-empty string' };
  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch (err) {
    return { ok: false, code: 'invalid-url', message: `Unparseable target URL: ${err.message}` };
  }
  if (parsed.protocol !== 'https:') return { ok: false, code: 'non-https-protocol', message: `Target URL must use https (got ${parsed.protocol})` };
  if (parsed.username || parsed.password) return { ok: false, code: 'url-credentials-forbidden', message: 'Target URL must not embed credentials' };
  const hostname = parsed.hostname.toLowerCase();
  const bareHost = hostname.replace(/^\[|\]$/g, '');
  if (isMetadataHost(hostname) || isMetadataAddress(bareHost)) {
    return { ok: false, code: 'ssrf-metadata-host', message: `Host "${hostname}" is a blocked cloud metadata endpoint` };
  }
  if (isInternalMeshAddress(bareHost)) {
    return { ok: false, code: 'ssrf-internal-mesh', message: `Host "${hostname}" is in the blocked internal service mesh` };
  }
  const literalReason = literalHostBlockReason(hostname);
  if (literalReason) return { ok: false, code: 'ssrf-private-ip', message: `Host "${hostname}" is blocked (${literalReason})` };
  if (net.isIP(bareHost)) {
    const code = isPrivateOrReservedIp(bareHost) ? 'ssrf-private-ip' : 'ip-literal-not-allowed';
    return { ok: false, code, message: `IP literal "${bareHost}" refused; public domain required` };
  }
  const shape = validateDomainForProbing(bareHost);
  if (!shape.ok) return { ok: false, code: 'ssrf-blocked-host', message: `Host "${bareHost}" is blocked (${shape.reason})` };
  const ipErr = checkResolvedIps(resolvedIps);
  if (ipErr) return { ok: false, code: ipErr.code, message: ipErr.message };
  return { ok: true, url: parsed.href, hostname: bareHost };
}

function validateSingleTarget(entry, index, maxPagesPerSite) {
  const isStr = typeof entry === 'string';
  const isObj = entry && typeof entry === 'object' && !Array.isArray(entry);
  if (!isStr && !isObj) {
    return { validTarget: null, violations: [{ index, target: null, code: 'invalid-target', severity: 'BLOCKED', message: 'Target must be a URL string or object' }] };
  }
  const rawUrl = isStr ? entry : (entry.url ?? entry.siteUrl);
  const label = typeof rawUrl === 'string' ? rawUrl : null;
  const issues = [];
  const urlCheck = validateTargetUrl(rawUrl, isObj ? entry.resolvedIps : undefined);
  if (!urlCheck.ok) issues.push({ index, target: label, code: urlCheck.code, severity: 'BLOCKED', message: urlCheck.message });
  const planned = isObj && entry.maxPages !== undefined ? entry.maxPages : maxPagesPerSite;
  if (!isPositiveInt(planned)) {
    issues.push({ index, target: label, code: 'invalid-max-pages', severity: 'BLOCKED', message: `maxPages must be a positive integer (got ${String(planned)})` });
  } else if (planned > maxPagesPerSite) {
    issues.push({ index, target: label, code: 'max-pages-exceeded', severity: 'BLOCKED', message: `maxPages ${planned} exceeds per-site cap of ${maxPagesPerSite}` });
  }
  if (issues.length > 0) return { validTarget: null, violations: issues };
  const validTarget = { url: urlCheck.url, hostname: urlCheck.hostname, maxPages: planned };
  if (isObj && typeof entry.name === 'string' && entry.name.trim()) validTarget.name = entry.name.trim();
  return { validTarget, violations: [] };
}

function validateFleetCrawlTargets(targets, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const maxPagesPerSite = opts.maxPagesPerSite === undefined ? DEFAULT_MAX_PAGES_PER_SITE : opts.maxPagesPerSite;
  const maxTotalPages = opts.maxTotalPages === undefined ? DEFAULT_MAX_TOTAL_PAGES : opts.maxTotalPages;
  const violations = [];
  const validTargets = [];

  if (!isPositiveInt(maxPagesPerSite) || !isPositiveInt(maxTotalPages)) {
    violations.push({ index: null, target: null, code: 'invalid-budget-config', severity: 'BLOCKED', message: 'maxPagesPerSite and maxTotalPages must be positive integers' });
    return { status: 'BLOCKED', validTargets, violations, totalPlannedPages: 0 };
  }
  if (!Array.isArray(targets) || targets.length === 0) {
    violations.push({ index: null, target: null, code: 'no-targets', severity: 'NOT CHECKED', message: 'No fleet crawl targets were provided' });
    return { status: 'NOT CHECKED', validTargets, violations, totalPlannedPages: 0 };
  }

  let totalPlannedPages = 0;
  for (let i = 0; i < targets.length; i += 1) {
    const res = validateSingleTarget(targets[i], i, maxPagesPerSite);
    violations.push(...res.violations);
    if (res.validTarget) {
      validTargets.push(res.validTarget);
      totalPlannedPages += res.validTarget.maxPages;
    }
  }
  if (totalPlannedPages > maxTotalPages) {
    violations.push({ index: null, target: null, code: 'fleet-page-budget-exceeded', severity: 'BLOCKED', message: `Total planned pages (${totalPlannedPages}) exceeds fleet cap of ${maxTotalPages}` });
  }
  const hasBlocked = violations.some((v) => v.severity === 'BLOCKED');
  const status = hasBlocked ? 'BLOCKED' : (validTargets.length === 0 ? 'NOT CHECKED' : 'PASSED');
  return { status, validTargets, violations, totalPlannedPages };
}

function parseEvalOptions(options) {
  const opts = options && typeof options === 'object' ? options : {};
  const minProbeSuccessRate = opts.minProbeSuccessRate === undefined ? DEFAULT_MIN_PROBE_SUCCESS_RATE : opts.minProbeSuccessRate;
  const maxBrokenPages = opts.maxBrokenPages === undefined ? DEFAULT_MAX_BROKEN_PAGES : opts.maxBrokenPages;
  const { expectedSiteCount, maxConsoleErrors } = opts;
  const errors = [];
  if (typeof minProbeSuccessRate !== 'number' || !Number.isFinite(minProbeSuccessRate) || minProbeSuccessRate < 0 || minProbeSuccessRate > 1) {
    errors.push({ siteUrl: null, code: 'invalid-threshold', severity: 'BLOCKED', message: 'minProbeSuccessRate must be between 0 and 1' });
  }
  if (!isNonNegInt(maxBrokenPages)) errors.push({ siteUrl: null, code: 'invalid-threshold', severity: 'BLOCKED', message: 'maxBrokenPages must be a non-negative integer' });
  if (expectedSiteCount !== undefined && expectedSiteCount !== null && !isPositiveInt(expectedSiteCount)) {
    errors.push({ siteUrl: null, code: 'invalid-threshold', severity: 'BLOCKED', message: 'expectedSiteCount must be a positive integer' });
  }
  if (maxConsoleErrors !== undefined && maxConsoleErrors !== null && !isNonNegInt(maxConsoleErrors)) {
    errors.push({ siteUrl: null, code: 'invalid-threshold', severity: 'BLOCKED', message: 'maxConsoleErrors must be a non-negative integer' });
  }
  return { minProbeSuccessRate, maxBrokenPages, expectedSiteCount, maxConsoleErrors, errors };
}

function evaluateSiteDiagnostics(entry, label, siteUrl, cfg, state) {
  if (entry.brokenUrls !== undefined && !Array.isArray(entry.brokenUrls)) {
    state.violations.push({ siteUrl, code: 'invalid-broken-urls', severity: 'BLOCKED', message: `Site "${label}" brokenUrls must be an array` });
  } else {
    const brokenLen = Array.isArray(entry.brokenUrls) ? entry.brokenUrls.length : 0;
    state.brokenCount += brokenLen;
    if (brokenLen > cfg.maxBrokenPages) {
      state.violations.push({ siteUrl, code: 'broken-pages-exceeded', severity: 'BLOCKED', message: `Site "${label}" reported ${brokenLen} broken URL(s), exceeding limit ${cfg.maxBrokenPages}` });
    }
  }
  if (entry.consoleErrors !== undefined) {
    const ceCount = Array.isArray(entry.consoleErrors) ? entry.consoleErrors.length : (isNonNegInt(entry.consoleErrors) ? entry.consoleErrors : null);
    if (ceCount === null) {
      state.violations.push({ siteUrl, code: 'invalid-console-errors', severity: 'BLOCKED', message: `Site "${label}" consoleErrors must be an array or integer` });
    } else if (cfg.maxConsoleErrors !== undefined && cfg.maxConsoleErrors !== null && ceCount > cfg.maxConsoleErrors) {
      state.violations.push({ siteUrl, code: 'console-errors-exceeded', severity: 'BLOCKED', message: `Site "${label}" reported ${ceCount} console error(s), exceeding limit ${cfg.maxConsoleErrors}` });
    }
  }
  if (entry.timedOut === true) {
    state.timedOutSites.push(label);
    state.violations.push({ siteUrl, code: 'crawl-timed-out', severity: 'NOT CHECKED', message: `Site "${label}" timed out before crawl completion` });
  }
  const unparsed = entry.unparsedPages === undefined || entry.unparsedPages === null ? 0 : entry.unparsedPages;
  if (!isNonNegInt(unparsed)) {
    state.violations.push({ siteUrl, code: 'invalid-unparsed-pages', severity: 'BLOCKED', message: `Site "${label}" reported invalid unparsedPages (${String(unparsed)})` });
  } else if (unparsed > 0) {
    state.violations.push({ siteUrl, code: 'unparsed-pages', severity: 'NOT CHECKED', message: `Site "${label}" had ${unparsed} unparsed page(s); cannot assert PASSED` });
  }
}

function evaluateSiteResult(entry, index, cfg, state) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    state.violations.push({ siteUrl: null, code: 'invalid-crawl-entry', severity: 'BLOCKED', message: `Crawl entry at index ${index} must be an object` });
    return;
  }
  const siteUrl = typeof entry.siteUrl === 'string' && entry.siteUrl.trim() ? entry.siteUrl.trim() : null;
  const label = siteUrl || String(index);
  if (!siteUrl) state.violations.push({ siteUrl: null, code: 'missing-site-url', severity: 'BLOCKED', message: `Crawl entry ${index} is missing siteUrl` });
  if (entry.probeOk === true) { state.probedCount += 1; state.probeOkCount += 1; }
  else if (entry.probeOk === false) { state.probedCount += 1; }
  else { state.violations.push({ siteUrl, code: 'probe-missing', severity: 'NOT CHECKED', message: `Site "${label}" is missing a deterministic probeOk verdict` }); }
  const cap = entry.maxPages === undefined ? DEFAULT_MAX_PAGES_PER_SITE : entry.maxPages;
  if (!isPositiveInt(cap)) state.violations.push({ siteUrl, code: 'invalid-max-pages', severity: 'BLOCKED', message: `Site "${label}" has invalid maxPages (${String(cap)})` });
  if (entry.pagesCrawled === undefined || entry.pagesCrawled === null) {
    state.violations.push({ siteUrl, code: 'pages-crawled-missing', severity: 'NOT CHECKED', message: `Site "${label}" did not report pagesCrawled` });
  } else if (!isNonNegInt(entry.pagesCrawled)) {
    state.violations.push({ siteUrl, code: 'invalid-pages-crawled', severity: 'BLOCKED', message: `Site "${label}" reported invalid pagesCrawled (${String(entry.pagesCrawled)})` });
  } else {
    state.totalPagesCrawled += entry.pagesCrawled;
    if (isPositiveInt(cap) && entry.pagesCrawled > cap) {
      state.violations.push({ siteUrl, code: 'max-pages-exceeded', severity: 'BLOCKED', message: `Site "${label}" crawled ${entry.pagesCrawled} pages, exceeding cap ${cap}` });
    } else if (entry.pagesCrawled === 0 && entry.timedOut !== true) {
      state.violations.push({ siteUrl, code: 'zero-pages-crawled', severity: 'NOT CHECKED', message: `Site "${label}" crawled 0 pages; cannot assert PASSED` });
    }
  }
  evaluateSiteDiagnostics(entry, label, siteUrl, cfg, state);
}

function evaluateFleetCrawlRun(crawlResults, options = {}) {
  const cfg = parseEvalOptions(options);
  const state = { probedCount: 0, probeOkCount: 0, totalPagesCrawled: 0, brokenCount: 0, timedOutSites: [], violations: [...cfg.errors] };
  if (cfg.errors.length > 0) {
    return { status: 'BLOCKED', sitesEvaluated: 0, probeSuccessRate: null, totalPagesCrawled: 0, brokenCount: 0, timedOutSites: [], violations: state.violations };
  }
  if (!Array.isArray(crawlResults) || crawlResults.length === 0) {
    state.violations.push({ siteUrl: null, code: 'no-crawl-results', severity: 'NOT CHECKED', message: 'No fleet crawl results were provided' });
    return { status: 'NOT CHECKED', sitesEvaluated: 0, probeSuccessRate: null, totalPagesCrawled: 0, brokenCount: 0, timedOutSites: [], violations: state.violations };
  }
  for (let i = 0; i < crawlResults.length; i += 1) evaluateSiteResult(crawlResults[i], i, cfg, state);
  if (cfg.expectedSiteCount !== undefined && cfg.expectedSiteCount !== null && crawlResults.length < cfg.expectedSiteCount) {
    state.violations.push({ siteUrl: null, code: 'missing-expected-sites', severity: 'NOT CHECKED', message: `Evaluated ${crawlResults.length} site(s), fewer than expected ${cfg.expectedSiteCount}` });
  }
  const probeSuccessRate = state.probedCount > 0 ? Number((state.probeOkCount / state.probedCount).toFixed(4)) : null;
  if (probeSuccessRate !== null && probeSuccessRate < cfg.minProbeSuccessRate) {
    state.violations.push({ siteUrl: null, code: 'probe-success-rate-below-threshold', severity: 'BLOCKED', message: `Probe success rate ${probeSuccessRate} is below minimum ${cfg.minProbeSuccessRate}` });
  }
  const hasBlocked = state.violations.some((v) => v.severity === 'BLOCKED');
  const hasNotChecked = state.violations.some((v) => v.severity === 'NOT CHECKED');
  const status = hasBlocked ? 'BLOCKED' : (hasNotChecked ? 'NOT CHECKED' : 'PASSED');
  return {
    status, sitesEvaluated: crawlResults.length, probeSuccessRate,
    totalPagesCrawled: state.totalPagesCrawled, brokenCount: state.brokenCount,
    timedOutSites: state.timedOutSites, violations: state.violations,
  };
}

module.exports = {
  DEFAULT_MAX_PAGES_PER_SITE,
  DEFAULT_MAX_TOTAL_PAGES,
  DEFAULT_MIN_PROBE_SUCCESS_RATE,
  DEFAULT_MAX_BROKEN_PAGES,
  validateFleetCrawlTargets,
  evaluateFleetCrawlRun,
};
