'use strict';

/**
 * Public grade page visibility, route, and honesty guard (GT-D.8, Decision D-AN).
 *
 * Enforces three fail-closed invariants:
 *   1. Public grade pages (/r/<owner>/<repo>, /site/<domain>) are rendered ONLY
 *      when explicitly requested (never unsolicited bulk scraping).
 *   2. Private, internal, unknown-visibility, unrequested, opted-out, and invalid
 *      targets all answer the exact same indistinguishable 404 payload so the
 *      route can never act as a repository existence oracle.
 *   3. Three-state honesty: any unparsed file (> 0) or incomplete/NOT CHECKED
 *      scan status refuses to display a passing grade badge and emits an honest
 *      NOT CHECKED coverage disclosure instead.
 */

const net = require('net');

const ALLOWED_KINDS = Object.freeze({ REPO: 'repo', SITE: 'site' });
const NOT_FOUND_CODE = 'not_found';
const MAX_PATH_LENGTH = 512;
const MAX_DOMAIN_LENGTH = 253;

const SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/;
const LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const TLD_RE = /^(?:[a-z]{2,63}|xn--[a-z0-9]{1,59})$/;

const INTERNAL_TLDS = new Set([
  'localhost', 'local', 'internal', 'localdomain', 'lan', 'home', 'arpa',
  'corp', 'intranet', 'private', 'invalid', 'test', 'svc', 'cluster',
]);

function notFoundRoute() {
  return { ok: false, httpStatus: 404, code: NOT_FOUND_CODE };
}

function denyPublicGrade() {
  return {
    eligible: false,
    httpStatus: 404,
    code: NOT_FOUND_CODE,
    badgeState: null,
    displayGrade: null,
    canShowPassingGrade: false,
    coverageDisclosed: false,
  };
}

function hasControlOrUnsafeChar(value) {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) return true;
    const ch = value[i];
    if (ch === '\\' || ch === '%' || ch === '?' || ch === '#') return true;
  }
  return false;
}

function isValidRepoSlug(segment) {
  if (typeof segment !== 'string' || !SLUG_RE.test(segment)) return false;
  if (segment.includes('..') || segment.endsWith('.')) return false;
  return true;
}

function isValidPublicDomain(rawDomain) {
  if (typeof rawDomain !== 'string' || rawDomain.length === 0 || rawDomain.length > MAX_DOMAIN_LENGTH) {
    return false;
  }
  const domain = rawDomain.toLowerCase();
  if (domain.includes('..') || domain.includes('[') || domain.includes(']')) return false;
  if (net.isIP(domain) !== 0) return false;

  const labels = domain.split('.');
  if (labels.length < 2) return false;
  for (const label of labels) {
    if (!LABEL_RE.test(label)) return false;
  }
  const tld = labels[labels.length - 1];
  if (!TLD_RE.test(tld) || INTERNAL_TLDS.has(tld)) return false;
  return true;
}

/**
 * Strictly parses /r/<owner>/<repo> and /site/<domain> routes.
 * Rejects path traversal, control chars, IP addresses, loopback/internal TLDs,
 * and malformed slugs with a uniform 404 shape.
 *
 * @param {string} pathname
 * @returns {object}
 */
function parsePublicGradeRoute(pathname) {
  if (typeof pathname !== 'string' || pathname.length === 0 || pathname.length > MAX_PATH_LENGTH) {
    return notFoundRoute();
  }
  if (!pathname.startsWith('/') || pathname.includes('..') || hasControlOrUnsafeChar(pathname)) {
    return notFoundRoute();
  }

  const segments = pathname.slice(1).split('/');
  if (segments.length === 3 && segments[0] === 'r') {
    const [, owner, repo] = segments;
    if (!isValidRepoSlug(owner) || !isValidRepoSlug(repo)) return notFoundRoute();
    const target = `${owner}/${repo}`;
    return {
      ok: true,
      httpStatus: 200,
      kind: ALLOWED_KINDS.REPO,
      owner,
      repo,
      target,
      canonicalPath: `/r/${target}`,
    };
  }

  if (segments.length === 2 && segments[0] === 'site') {
    const domain = segments[1].toLowerCase();
    if (!isValidPublicDomain(domain)) return notFoundRoute();
    return {
      ok: true,
      httpStatus: 200,
      kind: ALLOWED_KINDS.SITE,
      domain,
      target: domain,
      canonicalPath: `/site/${domain}`,
    };
  }

  return notFoundRoute();
}

function resolveTargetRoute(kind, target) {
  if (typeof target !== 'string' || target.length === 0 || target.startsWith('/')) {
    return notFoundRoute();
  }
  if (kind === ALLOWED_KINDS.REPO) return parsePublicGradeRoute(`/r/${target}`);
  if (kind === ALLOWED_KINDS.SITE) return parsePublicGradeRoute(`/site/${target}`);
  return notFoundRoute();
}

function coverageResult(state, canShowPassingGrade, unparsedFiles, disclosure) {
  return {
    badgeState: state,
    displayGrade: state,
    canShowPassingGrade,
    coverageDisclosed: true,
    unparsedFiles,
    disclosure,
  };
}

function resolveCoverageState(scanStatus, unparsedFiles) {
  const count = unparsedFiles === undefined ? 0 : unparsedFiles;
  const validCount = typeof count === 'number' && Number.isInteger(count) && count >= 0;
  const normalized = typeof scanStatus === 'string' ? scanStatus.trim().toUpperCase() : '';

  if (!validCount) {
    return coverageResult('NOT CHECKED', false, null, 'Unparsed file count is invalid; grade is NOT CHECKED.');
  }
  if (count > 0) {
    return coverageResult('NOT CHECKED', false, count, `${count} file(s) could not be parsed; grade is NOT CHECKED.`);
  }
  if (normalized === 'PASSED') return coverageResult('PASSED', true, 0, null);
  if (normalized === 'BLOCKED') {
    return coverageResult('BLOCKED', false, 0, 'Blocking findings present; grade is BLOCKED.');
  }
  return coverageResult('NOT CHECKED', false, 0, 'Scan did not produce a verified passing result; grade is NOT CHECKED.');
}

/** Evaluates whether a public grade page may be rendered under Decision D-AN. */
function evaluatePublicGradeEligibility(input) {
  if (!input || typeof input !== 'object') return denyPublicGrade();

  const { kind, target, visibility, explicitlyRequested, optedOut, scanStatus, unparsedFiles = 0 } = input;
  if (visibility !== 'public') return denyPublicGrade();
  if (explicitlyRequested !== true) return denyPublicGrade();
  if (optedOut) return denyPublicGrade();

  const route = resolveTargetRoute(kind, target);
  if (!route.ok) return denyPublicGrade();

  const coverage = resolveCoverageState(scanStatus, unparsedFiles);
  return {
    eligible: true,
    httpStatus: 200,
    code: 'ok',
    kind: route.kind,
    target: route.target,
    canonicalPath: route.canonicalPath,
    ...coverage,
  };
}

/**
 * Builds caching and indexing headers for public grade page responses.
 * Fails closed to private, no-store and noindex, nofollow unless BOTH
 * eligible === true and visibility === 'public'.
 *
 * @param {{ eligible?: boolean, visibility?: string }} input
 * @returns {Record<string, string>}
 */
function buildPublicGradeHeaders(input) {
  const opts = input && typeof input === 'object' ? input : {};
  if (opts.eligible === true && opts.visibility === 'public') {
    return {
      'Cache-Control': 'public, max-age=300, stale-while-revalidate=60',
      'X-Robots-Tag': 'index, follow',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'strict-origin-when-cross-origin',
    };
  }
  return {
    'Cache-Control': 'private, no-store',
    'X-Robots-Tag': 'noindex, nofollow',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
  };
}

module.exports = {
  ALLOWED_KINDS,
  INTERNAL_TLDS,
  evaluatePublicGradeEligibility,
  parsePublicGradeRoute,
  buildPublicGradeHeaders,
};
