'use strict';

/* eslint-disable @typescript-eslint/no-require-imports -- CommonJS module, required by the routes and by node:test */

/**
 * The WordPress scan's three-state answer, ONE definition shared by
 * /api/wp/scan and /api/wp/scan/stream (Doctrine #1, #4, #6).
 *
 * The engine reports a check it could not run as a PASSING info check carrying
 * `notChecked: true` (and files the module `skipped`). The routes used to drop
 * every passing check, so a site that blocked the scanner or was unreachable
 * came back as an empty findings list, which the plugin printed as "passed
 * every check". This module keeps that information:
 *
 *   verdict 'clean'       at least one module really ran, none could not run, no findings
 *   verdict 'findings'    findings, and every module ran
 *   verdict 'partial'     some module could not run (findings may or may not exist)
 *   verdict 'not_checked' nothing really ran: the site could not be scanned
 *
 * "Could not run" comes from the engine's own data, never from string matching:
 * `deriveModuleCoverage` (health-score.js, the definition /api/web/scan uses)
 * for the per-check `notChecked` flag, plus the runner's `notCheckedModules`
 * (a module that crashed) and a `skipKind: 'not_checked'` module.
 */

const { translateFinding } = require('../lib/scan-finding-translate');
const { clusterAndRankUrlFindings } = require('../lib/url-finding-clusterer');
const { computeHealthScore, deriveModuleCoverage } = require('../lib/health-score');
const { customerNotCheckedList, customerReason } = require('../lib/not-checked-copy');
const { redactForLog } = require('../lib/api-error');
const { DEFAULT_CONFIG } = require('../../../src/core/config');
const { WP_ONLY_MODULES, NOT_WORDPRESS_REASON, isNotWordPress } = require('../../../src/core/wp-site');
const { unreachableCoverage, contentNotChecked } = require('../../../src/core/page-content-assess');
const { normalizeWpCheckId, buildWpHostedScanOptions, evaluateWpElevenCheckCoverage } = require('../../../src/core/wp-hosted-site-url');
const { salesPaused, SALES_PAUSED_LINE } = require('../lib/sales-pause');

// Registered WP probe modules from suites.wp (excludes helper libraries like wp-probe-judge.js).
const REGISTERED_WP_PROBE_CHECKS = Object.freeze(
  (DEFAULT_CONFIG.suites && Array.isArray(DEFAULT_CONFIG.suites.wp) ? DEFAULT_CONFIG.suites.wp : [])
    .filter((name) => /^wp[A-Z]/.test(name))
    .map((name) => normalizeWpCheckId(name))
    .filter(Boolean),
);

const PREVIEW_LIMIT = 3;
const CHECKOUT_PATH = '/checkout?tier=wp_health';

/**
 * @param {{results?: Array<object>, notCheckedModules?: Array<{module: string, error?: string}>}} summary
 * @param {object|null} [livePage] the fetched home page  @param {object|null} [content] its coverage when it was not read
 * @returns {{totalModules: number, checkedModules: number, notChecked: Array<{module: string, reason: string}>}}
 */
function deriveWpCoverage(summary, livePage, content) {
  const results = Array.isArray(summary && summary.results) ? summary.results : [];
  const coverage = deriveModuleCoverage(results);
  const notChecked = coverage.notChecked.slice();
  const named = new Set(notChecked.map((n) => n.module));
  // The runner's raw error text goes to the operator log; the list carries only the sentence.
  const add = (module, reason, raw) => {
    if (raw) console.error('[wp-scan-state]', module, 'not checked; raw:', redactForLog(String(raw)));
    if (!named.has(module)) { named.add(module); notChecked.push({ module, reason }); }
  };
  for (const c of Array.isArray(summary && summary.notCheckedModules) ? summary.notCheckedModules : []) {
    if (c && c.module) add(c.module, 'the check failed to finish', c.error);
  }
  // "Nothing exposed" on a site that is not WordPress is not a WordPress result (src/core/wp-site.js).
  if (isNotWordPress(livePage, results)) {
    for (const r of results) if (r && WP_ONLY_MODULES.includes(r.module || r.name)) add(r.module || r.name, NOT_WORDPRESS_REASON);
  }
  for (const n of contentNotChecked(content)) add(n.module, n.reason);
  // A module "really ran" when it recorded at least one check, was not marked
  // not-checked and was not filed skipped (nothing to look at there).
  let ran = 0;
  for (const r of results) {
    if (!r || !Array.isArray(r.checks) || r.checks.length === 0) continue;
    if (named.has(r.module || r.name || '(unknown)')) continue;
    if (r.status === 'skipped') continue;
    ran += 1;
  }
  // Mapped here, at the one place the list is built: /api/wp/scan and the stream's complete event both read it.
  return { totalModules: coverage.totalModules, checkedModules: ran, notChecked: customerNotCheckedList(notChecked) };
}

function wpVerdict({ checkedModules, notChecked, findingCount }) {
  if (checkedModules === 0) return 'not_checked';
  if (notChecked.length > 0) return 'partial';
  return findingCount > 0 ? 'findings' : 'clean';
}

/** Plain-language line for a verdict; the one sentence every surface may print. */
function verdictSentence(verdict, notCheckedCount) {
  if (verdict === 'not_checked') return 'We could not scan this site, so nothing was checked. The reasons are listed below.';
  if (verdict === 'partial') {
    return `We could not check ${notCheckedCount} thing${notCheckedCount === 1 ? '' : 's'}, so this is not a clean result. The reasons are listed below.`;
  }
  return null;
}

/**
 * The paywall block. While sales are paused it carries the site's one paused
 * line (sales-pause.js) and no checkout URL or price: a purchase that cannot complete is never offered, and the client
 * cannot print a stale price. The price is the owner's.
 */
function buildWpPaywall({ preview, remainingCount, paused }) {
  if (!preview) return null;
  return paused
    ? { state: 'paused', remainingCount, message: SALES_PAUSED_LINE }
    : { state: 'open', remainingCount, fullReportPriceUsd: require('../lib/paywall-price.js').paywallPriceUsd('wp_health'), fullReportCadence: 'one-shot', ctaUrl: CHECKOUT_PATH };
}

/**
 * Wire the validated hosted site URL onto the GateTest instance (GT-F.265 / KI 203).
 * Call after `gt.init()` and `applyLiveScanConfig(...)`; never call `gt.init()` again.
 */
function applyWpHostedSiteUrl(gt, targetUrl, opts = {}) {
  const wpScanOptions = {
    ...buildWpHostedScanOptions({ suite: 'wp', hosted: true }, targetUrl, { allowHttp: true, ...opts }),
    wpChecksExpected: REGISTERED_WP_PROBE_CHECKS,
  };
  const cfg = gt && gt.config;
  if (cfg && typeof cfg.set === 'function') {
    if (!wpScanOptions.siteUrlProvided) { cfg.set('targetUrl', null); cfg.set('webUrl', null); }
    cfg.set('wpUrl', wpScanOptions.wpUrl);
    cfg.set('siteUrl', wpScanOptions.siteUrl);
  } else if (cfg && cfg.data) {
    if (!wpScanOptions.siteUrlProvided) { cfg.data.targetUrl = null; cfg.data.webUrl = null; }
    cfg.data.wpUrl = wpScanOptions.wpUrl;
    cfg.data.siteUrl = wpScanOptions.siteUrl;
  }
  return wpScanOptions;
}

/** Route raw engine skip reasons through customerReason() so public API responses never leak internal errors. */
function sanitizeWpCheckCoverage(rawCoverage, results) {
  if (!rawCoverage || typeof rawCoverage !== 'object') return null;
  const kindsById = new Map();
  for (const r of Array.isArray(results) ? results : []) {
    if (!r || typeof r !== 'object') continue;
    const id = normalizeWpCheckId(r.module || r.id || r.name || r.checkId);
    if (!id) continue;
    const checkKind = Array.isArray(r.checks) ? r.checks.find((c) => c && c.notChecked && c.reasonKind)?.reasonKind : undefined;
    const kind = r.reasonKind || checkKind;
    if (kind) kindsById.set(id, kind);
  }
  const skippedReasons = {};
  for (const [id, raw] of Object.entries(rawCoverage.skippedReasons || {})) {
    skippedReasons[id] = customerReason(raw, id, undefined, kindsById.get(id));
  }
  return { ...rawCoverage, skippedReasons };
}

/**
 * Turn the engine's suite summary into the scan response body (everything the
 * route returns except what only the route knows).
 *
 * @param {{summary: object, fullReport: boolean, authenticatedScan?: boolean, paused?: boolean, wpScanOptions?: object|null, livePage?: object|null}} args  `livePage` null = the home page could not be fetched; absent = not judged
 */
function buildWpScanResult({ summary, fullReport, authenticatedScan = false, paused = salesPaused(), wpScanOptions, livePage }) {
  const allFindings = [];
  for (const r of (summary && summary.results) || []) {
    if (!Array.isArray(r.checks)) continue;
    for (const c of r.checks) {
      if (c.passed === true) continue;
      const t = translateFinding(c);
      if (t) allFindings.push(t);
    }
  }
  const clusterResult = clusterAndRankUrlFindings(allFindings);
  const content = livePage === undefined ? null : unreachableCoverage(livePage);
  const coverage = deriveWpCoverage(summary, livePage, content);
  const wpCheckCoverage = wpScanOptions
    ? sanitizeWpCheckCoverage(
      evaluateWpElevenCheckCoverage(summary && summary.results, { ...wpScanOptions, expectedChecks: REGISTERED_WP_PROBE_CHECKS }),
      summary && summary.results,
    )
    : null;
  const missingUrl = Boolean(wpScanOptions && !wpScanOptions.siteUrlProvided);
  const effectiveNotChecked = missingUrl && coverage.notChecked.length === 0
    ? customerNotCheckedList([{ module: 'wp-site-url', reason: 'the URL could not be parsed' }])
    : coverage.notChecked;
  const findingCount = clusterResult.clusters.length;
  const verdict = wpVerdict({
    checkedModules: missingUrl || (content && findingCount === 0) ? 0 : coverage.checkedModules,
    notChecked: effectiveNotChecked,
    findingCount,
  });
  const score = computeHealthScore(clusterResult.clusters, { ...coverage, notChecked: effectiveNotChecked.filter((n) => n.module !== 'page-content') }, content || undefined);
  const graded = verdict !== 'not_checked';
  const preview = !fullReport;
  const visible = preview ? clusterResult.clusters.slice(0, PREVIEW_LIMIT) : clusterResult.clusters;
  const findings = visible.map((c) => ({
    severity: c.severity, title: c.title, body: c.body, module: c.module,
    ruleKey: c.ruleKey, instanceCount: c.count, highSignal: c.isHighSignal,
    verdictSource: c.verdictSource,
  }));
  const sentence = verdictSentence(verdict, effectiveNotChecked.length);
  return {
    healthScore: { score: graded ? score.score : null, grade: graded ? score.grade : null, summary: sentence || score.summary, completeness: score.completeness },
    verdict,
    totalModules: coverage.totalModules,
    checkedModules: missingUrl ? 0 : coverage.checkedModules,
    notChecked: effectiveNotChecked,
    // Same shape /api/web/scan returns, so the shared result card prints them.
    notCheckedModules: effectiveNotChecked.map((n) => n.module),
    notCheckedReasons: effectiveNotChecked,
    ...(wpCheckCoverage ? { wpCheckCoverage } : {}),
    totalFindings: allFindings.length,
    totalClusters: clusterResult.clusters.length,
    errorCount: clusterResult.clusters.filter((c) => c.severity === 'error').length,
    warningCount: clusterResult.clusters.filter((c) => c.severity === 'warning').length,
    infoCount: clusterResult.droppedInfo,
    preview,
    findings,
    authenticatedScan: Boolean(authenticatedScan),
    paywall: buildWpPaywall({
      preview,
      remainingCount: Math.max(0, clusterResult.clusters.length - findings.length),
      paused,
    }),
  };
}

module.exports = {
  REGISTERED_WP_PROBE_CHECKS,
  applyWpHostedSiteUrl,
  buildWpScanResult,
  buildWpPaywall,
  deriveWpCoverage,
  wpVerdict,
  verdictSentence,
  PREVIEW_LIMIT,
};
