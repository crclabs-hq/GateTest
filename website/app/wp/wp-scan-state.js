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
const { customerNotCheckedList, customerReason, WP_CATCH_ALL_REASON, WP_REDIRECT_ALL_REASON, WP_NOT_WORDPRESS_REASON } = require('../lib/not-checked-copy');
// The ONE definition of the evidence marker (the modules write it, this reads it).
const { WP_EVIDENCE_PREFIX } = require('../../../src/modules/wp-probe-judge');
const { redactForLog } = require('../lib/api-error');
const { salesPaused, SALES_PAUSED_LINE } = require('../lib/sales-pause');

const PREVIEW_LIMIT = 3;
const CHECKOUT_PATH = '/checkout?tier=wp_health';

/**
 * @param {{results?: Array<object>, notCheckedModules?: Array<{module: string, error?: string}>}} summary
 * @returns {{totalModules: number, checkedModules: number, notChecked: Array<{module: string, reason: string}>}}
 */
/**
 * The modules that only mean something on a WordPress site (the probe for wp-content paths, xmlrpc, the
 * login page, plugin and theme fingerprints...). wpExposedFiles stays out: backups and dumps are worth
 * finding on any site. On a site that is not WordPress these say so, plainly, instead of reporting a pass.
 */
const WP_ONLY_MODULES = Object.freeze([
  'wpVersionLeak', 'wpXmlrpcExposed', 'wpPluginCveCheck', 'wpMalwarePatterns', 'wpUserEnumerate',
  'wpAdminProtection', 'wpPhpVersionEol', 'wpThemeAbandonment', 'wpBackupValidation',
]);

/**
 * Does the fetched home page carry WordPress's own fingerprints? true / false, or null when there is no page
 * to judge (then nothing is changed: the modules speak for themselves).
 * @param {{html?: string, headers?: {get?: Function}}|null|undefined} livePage
 */
function looksLikeWordPress(livePage) {
  if (!livePage || typeof livePage.html !== 'string') return null;
  const html = livePage.html;
  if (/wp-content\/|wp-includes\/|\/wp-json\/|name=["']generator["'][^>]*WordPress|<link[^>]+rel=["']https:\/\/api\.w\.org\//i.test(html)) return true;
  const link = livePage.headers && typeof livePage.headers.get === 'function' ? String(livePage.headers.get('link') || '') : '';
  return /api\.w\.org/i.test(link);
}

/**
 * Positive evidence of WordPress from the scan itself, for a hardened site whose home page carries none of the usual
 * fingerprints (generator removed, paths rewritten): a module verified WordPress from CONTENT (a real login form,
 * the xmlrpc.php fingerprint text, the readme's WordPress heading, WordPress's own users API shape) and recorded a
 * `wp-evidence:` check (src/modules/wp-probe-judge.js `addWpEvidence`, the one definition). Never a bare status and
 * never a failed check: a site that answers 200 to every path must not turn "everything answered" into "WordPress".
 */
function scanHasWordPressEvidence(summary) {
  for (const r of (summary && summary.results) || []) {
    if (!r || !Array.isArray(r.checks)) continue;
    if (r.checks.some((c) => c && typeof c.name === 'string' && c.name.startsWith(WP_EVIDENCE_PREFIX))) return true;
  }
  return false;
}

function deriveWpCoverage(summary, { siteIsWordPress } = {}) {
  const results = Array.isArray(summary && summary.results) ? summary.results : [];
  const coverage = deriveModuleCoverage(results);
  const notChecked = coverage.notChecked.slice();
  const named = new Set(notChecked.map((n) => n.module));
  // The runner's raw error text goes to the operator log; the list carries only the sentence.
  const add = (module, reason, raw) => {
    if (raw) console.error('[wp-scan-state]', module, 'not checked; raw:', redactForLog(String(raw)));
    if (!named.has(module)) { named.add(module); notChecked.push({ module, reason }); }
  };
  if (siteIsWordPress === false && !scanHasWordPressEvidence(summary)) {
    // Why the site could not be told apart, when a WordPress-family module already learned it: it redirects every
    // address, or answers 200 to every address. That reason is the honest one for every WordPress-only check; "does
    // not look like WordPress" is only for a site that answered normally and showed no WordPress.
    const isAccess = (text) => text === WP_CATCH_ALL_REASON || text === WP_REDIRECT_ALL_REASON || /^the site answered HTTP [45]\d\d to unknown paths, so it blocks or fails the scanner$/.test(text);
    const wpFamily = new Set([...WP_ONLY_MODULES, 'wpExposedFiles']);
    const access = notChecked.find((n) => wpFamily.has(n.module) && isAccess(customerReason(n.reason, n.module)));
    const why = access ? customerReason(access.reason, access.module) : WP_NOT_WORDPRESS_REASON;
    for (const r of results) {
      const name = r && (r.module || r.name);
      if (!WP_ONLY_MODULES.includes(name)) continue;
      // The module's own message (a "clean" pass, or "no plugins") is replaced: it was not looking at WordPress.
      const at = notChecked.findIndex((n) => n.module === name);
      if (at >= 0) notChecked.splice(at, 1);
      named.delete(name);
      add(name, why);
    }
  }
  for (const c of Array.isArray(summary && summary.notCheckedModules) ? summary.notCheckedModules : []) {
    if (c && c.module) add(c.module, 'the check failed to finish', c.error);
  }
  for (const r of results) {
    if (r && r.skipKind === 'not_checked') add(r.module || r.name || '(unknown)', r.error || 'not checked');
  }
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
  return { totalModules: results.length, checkedModules: ran, notChecked: customerNotCheckedList(notChecked) };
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
    : { state: 'open', remainingCount, fullReportPriceUsd: 19, fullReportCadence: 'one-shot', ctaUrl: CHECKOUT_PATH };
}

/**
 * Turn the engine's suite summary into the scan response body (everything the
 * route returns except what only the route knows).
 *
 * @param {{summary: object, fullReport: boolean, authenticatedScan?: boolean, paused?: boolean}} args
 */
function buildWpScanResult({ summary, fullReport, authenticatedScan = false, paused = salesPaused(), siteIsWordPress }) {
  const allFindings = [];
  // A site judged not WordPress shows no WordPress finding: a result the scan cannot stand behind is not shown, and the
  // verdict and counts below follow what remains.
  const notWordPress = siteIsWordPress === false && !scanHasWordPressEvidence(summary);
  for (const r of (summary && summary.results) || []) {
    if (!Array.isArray(r.checks)) continue;
    if (notWordPress && WP_ONLY_MODULES.includes(r.module || r.name)) continue;
    for (const c of r.checks) {
      if (c.passed === true) continue;
      const t = translateFinding(c);
      if (t) allFindings.push(t);
    }
  }
  const clusterResult = clusterAndRankUrlFindings(allFindings);
  const score = computeHealthScore(clusterResult.clusters);
  const coverage = deriveWpCoverage(summary, { siteIsWordPress });
  const verdict = wpVerdict({
    checkedModules: coverage.checkedModules,
    notChecked: coverage.notChecked,
    findingCount: clusterResult.clusters.length,
  });
  const preview = !fullReport;
  const visible = preview ? clusterResult.clusters.slice(0, PREVIEW_LIMIT) : clusterResult.clusters;
  const findings = visible.map((c) => ({
    severity: c.severity, title: c.title, body: c.body, module: c.module,
    ruleKey: c.ruleKey, instanceCount: c.count, highSignal: c.isHighSignal,
    verdictSource: c.verdictSource,
  }));
  const sentence = verdictSentence(verdict, coverage.notChecked.length);
  return {
    healthScore: { score: score.score, grade: score.grade, summary: sentence || score.summary },
    verdict,
    totalModules: coverage.totalModules,
    checkedModules: coverage.checkedModules,
    notChecked: coverage.notChecked,
    // Same shape /api/web/scan returns, so the shared result card prints them.
    notCheckedModules: coverage.notChecked.map((n) => n.module),
    notCheckedReasons: coverage.notChecked,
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

module.exports = { scanHasWordPressEvidence, looksLikeWordPress, WP_ONLY_MODULES, buildWpScanResult, buildWpPaywall, deriveWpCoverage, wpVerdict, verdictSentence, PREVIEW_LIMIT };
