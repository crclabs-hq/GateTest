'use strict';

/**
 * Website grade, A to F (GT-D.9). One rubric, one function that applies it.
 *
 * Grades what ONE URL scan measured, in four categories:
 *
 *   headers  security response headers (CSP, HSTS, framing, nosniff, CORS) and
 *            cookie flags, from the page's own response
 *   tls      the certificate and protocol a real TLS handshake returned
 *            (site-grade-probe.js), or "this URL is plain http"
 *   a11y     the accessibility checks on the fetched page's markup
 *   perf     server response of the landing document from one request made by
 *            this scanner: time to first byte, size, compression. NOT browser
 *            rendering metrics (no LCP, no CLS).
 *
 * THE RUBRIC (every number below is exported; tests/site-grade.test.js pins them)
 *
 *   Category score  start at 100, then take points off per distinct finding:
 *                   critical 100 (the category is 0), error 30, warning 15,
 *                   info 3 (info is capped at 9 in total). A finding seen on
 *                   several pages or elements costs more, sub-linearly, by the
 *                   same instanceMultiplier() the Health Score uses.
 *   Letters         scoreToGrade() from health-score.js: A 90+, B 75+, C 60+,
 *                   D 40+, F below. One definition, imported (Doctrine #4).
 *   Overall score   weighted mean of the CHECKED categories (headers 35, tls 25,
 *                   a11y 20, perf 20, renormalised over what was checked), then
 *                   capped at the weakest checked category plus 15 points: a
 *                   site is only as good as its worst area, within one letter.
 *
 * THE NOT-CHECKED RULE (Doctrine #1, three states: clean, found, not checked)
 *
 *   A category with no usable measurement (page blocked or errored, handshake
 *   failed, module did not finish, SPA shell, JSON host) is "not checked" and
 *   carries its reason. It is never scored 100 and never scored 0.
 *   A category that reads module results is checked only when EVERY module it
 *   depends on finished (not skipped, pending, crashed or timed out) AND emitted
 *   its own live-summary check; headers needs webHeaders and cookieSecurity, a11y
 *   needs accessibility. A module that finished with blocking findings is
 *   finished and scored; one that failed to run is not checked.
 *   The overall grade is WITHHELD (grade null, rendered "Not graded: N of 4
 *   categories checked") unless BOTH headers and tls were checked AND at least
 *   3 of the 4 categories were. A grade that says nothing about transport
 *   security or response headers would be an A on missing data.
 *   A graded result with any category not checked can never be an A: the
 *   ceiling is B (score 89), and the result says which category is missing.
 *
 * Pure: no network, no clock, no randomness. The same evidence always yields
 * the same grade, so a saved result can be re-graded and a test can pin it.
 */

const { scoreToGrade, instanceMultiplier, CONTENT_UNINSPECTED_CEILING } = require('./health-score');
// The pure half only: this file reaches client components, so no Node built-ins (guarded-fetch).
const { assessPageContent } = require('../../../src/core/page-content-assess');

const { customerSafeReason } = require('./not-checked-reason');

const RUBRIC_VERSION = 1;

const CATEGORIES = Object.freeze(['headers', 'tls', 'a11y', 'perf']);
const CATEGORY_LABELS = Object.freeze({
  headers: 'Security headers',
  tls: 'TLS',
  a11y: 'Accessibility',
  perf: 'Performance',
});
const CATEGORY_WEIGHTS = Object.freeze({ headers: 35, tls: 25, a11y: 20, perf: 20 });
/** What each category measured, in the words the page shows (no claim beyond it). */
const CATEGORY_MEASURES = Object.freeze({
  headers: 'Security headers and cookie flags on the page response.',
  tls: 'Certificate trust, expiry and protocol from a real TLS handshake.',
  a11y: 'Accessibility checks on the markup of the fetched page.',
  perf: 'Server response of the page from one request: time to first byte, size, compression. Not browser rendering metrics.',
});

const SEVERITY_POINTS = Object.freeze({ critical: 100, error: 30, warning: 15, info: 3 });
const INFO_POINTS_CAP = 9;
const WEAKEST_CATEGORY_MARGIN = 15;
const MIN_CATEGORIES_CHECKED = 3;
const REQUIRED_CATEGORIES = Object.freeze(['headers', 'tls']);
/** A grade with any category not checked is held to this score (a B). */
const UNCHECKED_SCORE_CEILING = 89;

// Performance thresholds (one request from a datacentre; deliberately loose).
const TTFB_WARN_MS = 800;
const TTFB_ERROR_MS = 1800;
const HTML_WARN_BYTES = 1024 * 1024;
const HTML_ERROR_BYTES = 3 * 1024 * 1024;
const COMPRESSION_MIN_BYTES = 2048;
const COMPRESSED_ENCODING = /\b(gzip|br|zstd|deflate|compress)\b/i;

// TLS thresholds.
const CERT_ERROR_DAYS = 5;
const CERT_WARN_DAYS = 14;
const LEGACY_PROTOCOL = /^(SSLv[23]|TLSv1(\.[01])?)$/;

// ── the rubric ───────────────────────────────────────────────────────────────

function pointsFor(finding) {
  const severity = Object.prototype.hasOwnProperty.call(SEVERITY_POINTS, finding.severity) ? finding.severity : 'warning';
  const base = SEVERITY_POINTS[severity];
  if (severity === 'critical' || severity === 'info') return { severity, points: base };
  const count = Number.isFinite(finding.count) && finding.count > 0 ? finding.count : 1;
  return { severity, points: Math.round(base * instanceMultiplier(count) * 10) / 10 };
}

/** @returns {{score:number, grade:string, deductions:Array<object>}} */
function scoreCategory(findings) {
  const deductions = [];
  let infoTotal = 0;
  let lost = 0;
  for (const f of Array.isArray(findings) ? findings : []) {
    if (!f || typeof f !== 'object') continue;
    const { severity, points } = pointsFor(f);
    let taken = points;
    if (severity === 'info') {
      taken = Math.min(points, INFO_POINTS_CAP - infoTotal);
      infoTotal += taken;
    }
    if (taken <= 0) continue;
    lost += taken;
    deductions.push({ id: f.id || '(unknown)', severity, points: taken, count: f.count || 1, label: f.label || '' });
  }
  const score = Math.max(0, Math.min(100, Math.round(100 - lost)));
  return { score, grade: scoreToGrade(score), deductions };
}

function checkedCategory(input) {
  const { score, grade, deductions } = scoreCategory(input.findings);
  const out = { checked: true, score, grade, reason: null, deductions };
  if (input.measured) out.measured = input.measured;
  return out;
}

function uncheckedCategory(input) {
  const reason = input && typeof input.reason === 'string' && input.reason ? input.reason : 'no measurement was supplied';
  return { checked: false, score: null, grade: null, reason, deductions: [] };
}

function withheldReason(categories, checkedCount) {
  const missing = REQUIRED_CATEGORIES.filter((c) => !categories[c].checked);
  if (missing.length > 0) {
    return `${missing.map((c) => CATEGORY_LABELS[c]).join(' and ')} must be checked to grade a site`;
  }
  if (checkedCount < MIN_CATEGORIES_CHECKED) {
    return `at least ${MIN_CATEGORIES_CHECKED} of ${CATEGORIES.length} categories must be checked to grade a site`;
  }
  return null;
}

function overallScore(categories) {
  const checked = CATEGORIES.filter((c) => categories[c].checked);
  const weight = checked.reduce((n, c) => n + CATEGORY_WEIGHTS[c], 0);
  const mean = checked.reduce((n, c) => n + categories[c].score * CATEGORY_WEIGHTS[c], 0) / weight;
  const weakest = Math.min(...checked.map((c) => categories[c].score));
  const ceilings = [];
  let score = Math.round(mean);
  if (weakest + WEAKEST_CATEGORY_MARGIN < score) {
    score = weakest + WEAKEST_CATEGORY_MARGIN;
    ceilings.push('weakest-category');
  }
  if (checked.length < CATEGORIES.length && score > UNCHECKED_SCORE_CEILING) {
    score = UNCHECKED_SCORE_CEILING;
    ceilings.push('category-not-checked');
  }
  return { score, ceilings };
}

function summaryLine(result) {
  if (result.grade === null) {
    return `Not graded: ${result.checkedCount} of ${CATEGORIES.length} categories checked (${result.withheldReason}).`;
  }
  const parts = CATEGORIES.map((c) => `${CATEGORY_LABELS[c].toLowerCase()} ${result.categories[c].grade || 'not checked'}`);
  const missing = result.notChecked.length > 0 ? ` Graded on ${result.checkedCount} of ${CATEGORIES.length} categories; the rest were not checked.` : '';
  return `Website grade ${result.grade}: ${parts.join(', ')}.${missing}`;
}

/**
 * @typedef {{id:string, severity:'critical'|'error'|'warning'|'info', count?:number, label?:string}} GradeFinding
 * @typedef {{checked:boolean, reason?:string, findings?:GradeFinding[], measured?:object}} CategoryEvidence
 *
 * @param {Partial<Record<'headers'|'tls'|'a11y'|'perf', CategoryEvidence>>} evidence
 * @returns {{
 *   rubricVersion:number, grade:('A'|'B'|'C'|'D'|'F'|null), score:(number|null),
 *   categories:Record<string,{checked:boolean, score:(number|null), grade:(string|null), reason:(string|null), deductions:Array<object>, measured?:object}>,
 *   checkedCount:number, totalCategories:number, notChecked:Array<{category:string, reason:string}>,
 *   withheldReason:(string|null), ceilings:string[], summary:string,
 * }}
 */
function gradeSite(evidence) {
  const input = evidence && typeof evidence === 'object' ? evidence : {};
  const categories = {};
  for (const c of CATEGORIES) {
    const e = input[c];
    categories[c] = e && e.checked === true ? checkedCategory(e) : uncheckedCategory(e);
  }
  const notChecked = CATEGORIES.filter((c) => !categories[c].checked).map((c) => ({ category: c, reason: categories[c].reason }));
  const checkedCount = CATEGORIES.length - notChecked.length;
  const reason = withheldReason(categories, checkedCount);
  const result = {
    rubricVersion: RUBRIC_VERSION,
    grade: null,
    score: null,
    categories,
    checkedCount,
    totalCategories: CATEGORIES.length,
    notChecked,
    withheldReason: reason,
    ceilings: [],
    summary: '',
  };
  if (reason === null) {
    const { score, ceilings } = overallScore(categories);
    result.score = score;
    result.grade = scoreToGrade(score);
    result.ceilings = ceilings;
  }
  result.summary = summaryLine(result);
  return result;
}

// ── evidence: what each category reads out of one URL scan ──────────────────

/** Group failed checks by id (first two name segments) so one rule on many pages is one finding. */
function groupFailed(checks, labelOf) {
  const groups = new Map();
  for (const c of Array.isArray(checks) ? checks : []) {
    if (!c || c.passed !== false || c.notChecked === true || c.suppressed === true) continue;
    const severity = ['error', 'warning', 'info'].includes(c.severity) ? c.severity : 'error';
    const id = String(c.name || '').split(':').slice(0, 2).join(':') || '(unknown)';
    const key = `${id}|${severity}`;
    const g = groups.get(key) || { id, severity, count: 0, label: labelOf ? labelOf(c) : String(c.message || '').slice(0, 160) };
    g.count += 1;
    groups.set(key, g);
  }
  return [...groups.values()];
}

function moduleOf(results, name) {
  return (Array.isArray(results) ? results : []).find((r) => r && (r.module === name || r.name === name)) || null;
}

function moduleNotChecked(result) {
  const checks = result && Array.isArray(result.checks) ? result.checks : [];
  return checks.find((c) => c && c.notChecked === true) || null;
}

/** A module that failed ON FINDINGS finished (runner.js: "N error(s): ..."); one that threw or timed out did not. */
const FAILED_ON_FINDINGS = /^\d+ error\(s\): /;

/**
 * Why a module's result cannot stand for its category, or null when the module
 * finished and said so. A result counts only when ALL hold: it was not skipped
 * or left pending, it did not crash or time out (runner.js `result.fail(err)`
 * records `status:'failed'` with an error and no summary; a module that merely
 * failed on blocking findings is finished), it did not report itself not
 * checked, and it emitted its own `summaryName` check, the line a module adds
 * only after it has audited the page. Absent is also a problem: the module
 * never reported. Checks with no `status` (a bare `{module, checks}`) are
 * judged on the summary alone.
 *
 * @returns {string|null}
 */
function moduleProblem(results, name, label, summaryName) {
  const mod = moduleOf(results, name);
  if (!mod) return `the ${label} check did not finish`;
  if (mod.status === 'skipped') return `the ${label} check was skipped${mod.error ? ` (${customerSafeReason(String(mod.error))})` : ''}`;
  if (mod.status === 'pending' || mod.status === 'running') return `the ${label} check did not finish`;
  if (mod.status === 'failed' && mod.failedOnFindings !== true && !FAILED_ON_FINDINGS.test(String(mod.error || ''))) {
    return `the ${label} check failed to run${mod.error ? ` (${customerSafeReason(String(mod.error))})` : ''}`;
  }
  const nc = moduleNotChecked(mod);
  if (nc) return customerSafeReason(nc.message) || `the ${label} check did not run`;
  const summary = (mod.checks || []).find((c) => c && c.name === summaryName && c.passed === true);
  if (!summary) return `the ${label} check did not report a result`;
  return null;
}

/** Why the fetched page cannot stand for the site, or null when it can. */
function pageProblem(livePage) {
  if (!livePage) return 'the page could not be fetched';
  if (typeof livePage.status === 'number' && livePage.status >= 400) {
    return `the page answered HTTP ${livePage.status} (blocked or an error page), so it does not describe the site`;
  }
  return null;
}

function headersEvidence({ results, livePage }) {
  const problem = pageProblem(livePage);
  if (problem) return { checked: false, reason: problem };
  // Both modules read the same response; the category is measured only when both finished.
  const unfinished = [
    moduleProblem(results, 'webHeaders', 'security headers', 'web-headers:live-summary'),
    moduleProblem(results, 'cookieSecurity', 'cookie', 'cookie-sec:live-summary'),
  ].filter(Boolean);
  if (unfinished.length > 0) return { checked: false, reason: unfinished.join('; ') };
  return { checked: true, findings: [...groupFailed(moduleOf(results, 'webHeaders').checks), ...groupFailed(moduleOf(results, 'cookieSecurity').checks)] };
}

function a11yEvidence({ results, livePage }) {
  const problem = pageProblem(livePage);
  if (problem) return { checked: false, reason: problem };
  const unfinished = moduleProblem(results, 'accessibility', 'accessibility', 'a11y:live-summary');
  if (unfinished) return { checked: false, reason: unfinished };
  const mod = moduleOf(results, 'accessibility');
  // An SPA shell, an image or an API endpoint ends in a different summary line; only a page the module audited in full counts.
  const summary = mod.checks.find((c) => c && c.name === 'a11y:live-summary');
  if (!String(summary.message || '').startsWith('Live accessibility check:')) {
    return { checked: false, reason: summary.message ? customerSafeReason(summary.message) : 'the page could not be audited for accessibility' };
  }
  return { checked: true, findings: groupFailed(mod.checks) };
}

function headerOf(headers, name) {
  if (!headers) return null;
  if (typeof headers.get === 'function') return headers.get(name);
  const key = Object.keys(headers).find((k) => k.toLowerCase() === name);
  return key ? headers[key] : null;
}

function perfEvidence({ livePage }) {
  const problem = pageProblem(livePage);
  if (problem) return { checked: false, reason: problem };
  const t = livePage.timing;
  if (!t || !Number.isFinite(t.ttfbMs)) return { checked: false, reason: 'no response timing was recorded for this page' };
  const bytes = new TextEncoder().encode(typeof livePage.html === 'string' ? livePage.html : '').length;
  const encoding = headerOf(livePage.headers, 'content-encoding');
  const findings = [];
  if (t.ttfbMs > TTFB_ERROR_MS) findings.push({ id: 'perf:slow-ttfb', severity: 'error', label: `The server took ${t.ttfbMs} ms to start responding (over ${TTFB_ERROR_MS} ms)` });
  else if (t.ttfbMs > TTFB_WARN_MS) findings.push({ id: 'perf:slow-ttfb', severity: 'warning', label: `The server took ${t.ttfbMs} ms to start responding (over ${TTFB_WARN_MS} ms)` });
  if (bytes > HTML_ERROR_BYTES) findings.push({ id: 'perf:heavy-document', severity: 'error', label: `The page document is ${Math.round(bytes / 1024)} KB (over ${HTML_ERROR_BYTES / 1024} KB)` });
  else if (bytes > HTML_WARN_BYTES) findings.push({ id: 'perf:heavy-document', severity: 'warning', label: `The page document is ${Math.round(bytes / 1024)} KB (over ${HTML_WARN_BYTES / 1024} KB)` });
  if (bytes >= COMPRESSION_MIN_BYTES && !(encoding && COMPRESSED_ENCODING.test(encoding))) {
    findings.push({ id: 'perf:no-compression', severity: 'warning', label: `The ${Math.round(bytes / 1024)} KB page document was sent without compression` });
  }
  return {
    checked: true,
    findings,
    measured: { ttfbMs: t.ttfbMs, totalMs: Number.isFinite(t.totalMs) ? t.totalMs : null, documentBytes: bytes, contentEncoding: encoding || null },
  };
}

function tlsEvidence({ tls, targetUrl }) {
  if (/^http:/i.test(targetUrl || '')) {
    return { checked: true, findings: [{ id: 'tls:served-over-http', severity: 'critical', label: 'The URL is plain http: traffic to it is not encrypted' }] };
  }
  if (!tls || tls.status !== 'ok') {
    return { checked: false, reason: (tls && tls.reason) || 'no TLS handshake was attempted' };
  }
  const findings = [];
  if (tls.authorized === false) {
    findings.push({ id: 'tls:untrusted-certificate', severity: 'critical', label: `The certificate is not trusted: ${tls.authorizationError || 'verification failed'}` });
  }
  if (LEGACY_PROTOCOL.test(tls.protocol || '')) {
    findings.push({ id: 'tls:legacy-protocol', severity: 'error', label: `The server negotiated ${tls.protocol}, a deprecated protocol` });
  } else if (tls.protocol === 'TLSv1.2') {
    findings.push({ id: 'tls:no-tls13', severity: 'info', label: 'The server negotiated TLS 1.2; TLS 1.3 was not offered' });
  }
  if (tls.authorized !== false && Number.isFinite(tls.daysToExpiry)) {
    if (tls.daysToExpiry < CERT_ERROR_DAYS) findings.push({ id: 'tls:cert-expiring', severity: 'error', label: `The certificate expires in ${Math.max(0, tls.daysToExpiry)} days` });
    else if (tls.daysToExpiry < CERT_WARN_DAYS) findings.push({ id: 'tls:cert-expiring', severity: 'warning', label: `The certificate expires in ${tls.daysToExpiry} days` });
  }
  return { checked: true, findings, measured: { protocol: tls.protocol || null, daysToExpiry: Number.isFinite(tls.daysToExpiry) ? tls.daysToExpiry : null } };
}

/**
 * Read all four categories out of one URL scan and grade them.
 *
 * @param {{
 *   results: Array<{module?:string, name?:string, checks?:Array<object>}>,
 *   livePage: ({status:number, headers:unknown, html:string, timing?:{ttfbMs:number, totalMs:number}}|null),
 *   tls: ({status:string, reason?:string}|null|undefined),
 *   targetUrl: string,
 * }} scan   `results` is the web suite's per-module results; `tls` is probeTls()'s answer.
 */
/**
 * Was the page's main content in the HTML the modules read? A caller that
 * resolved iframes (the hosted route) passes `scan.contentCoverage`; any other
 * caller is judged from the fetched HTML alone, and an iframe-only page it did
 * not resolve counts as not inspected. null = nothing fetched, nothing to say.
 */
function contentCoverageOf(s) {
  if (s.contentCoverage && typeof s.contentCoverage === 'object') return s.contentCoverage;
  const page = s.livePage;
  if (!page || typeof page.html !== 'string' || page.isJson) return null;
  const a = assessPageContent(page.html);
  if (a.dominantIframe) return { inspected: false, kind: 'iframe-content', reason: 'the page content is an iframe that this scan did not fetch' };
  return { inspected: a.inspected, kind: a.kind, reason: a.reason };
}

/**
 * Same rule as an unchecked category (UNCHECKED_SCORE_CEILING): a grade over a
 * page whose content was not inspected is capped below A and says so, rather
 * than withheld, because headers, TLS and response measurements are real.
 */
function capForUninspectedContent(grade, coverage) {
  if (!coverage || coverage.inspected !== false) return grade;
  const note = `Page content was not inspected (${coverage.reason}); the grade covers the response and markup that were fetched, not the page content.`;
  const out = { ...grade, contentCoverage: coverage, summary: `${grade.summary} ${note}` };
  if (out.score !== null && out.score > CONTENT_UNINSPECTED_CEILING) {
    out.score = CONTENT_UNINSPECTED_CEILING;
    out.grade = scoreToGrade(out.score);
    out.ceilings = [...out.ceilings, 'content-not-inspected'];
  }
  return out;
}

function gradeScan(scan) {
  const s = scan || {};
  const grade = gradeSite({
    headers: headersEvidence(s),
    tls: tlsEvidence(s),
    a11y: a11yEvidence(s),
    perf: perfEvidence(s),
  });
  return capForUninspectedContent(grade, contentCoverageOf(s));
}

const GRADE_LETTERS = ['A', 'B', 'C', 'D', 'F'];
const isLetterOrNull = (v) => v === null || GRADE_LETTERS.includes(v);
const isNumberOrNull = (v) => v === null || (typeof v === 'number' && Number.isFinite(v));
const isStringOrNull = (v) => v === null || typeof v === 'string';

function validCategory(c) {
  return Boolean(c) && typeof c === 'object' && typeof c.checked === 'boolean'
    && isNumberOrNull(c.score) && isLetterOrNull(c.grade) && isStringOrNull(c.reason)
    && Array.isArray(c.deductions)
    && c.deductions.every((d) => d && typeof d === 'object' && typeof d.label === 'string' && typeof d.points === 'number');
}

/**
 * The siteGrade a page may render, or null. A result restored from a `?s=`
 * link is whatever the link's author encoded, so the card trusts only a
 * complete, well-typed grade and shows "Not graded" for anything else.
 */
function normalizeSiteGrade(value) {
  const g = value;
  if (!g || typeof g !== 'object' || !isLetterOrNull(g.grade) || !isNumberOrNull(g.score)) return null;
  if (typeof g.summary !== 'string' || !isStringOrNull(g.withheldReason)) return null;
  if (!Number.isInteger(g.checkedCount) || !Number.isInteger(g.totalCategories)) return null;
  if (!g.categories || typeof g.categories !== 'object' || !CATEGORIES.every((c) => validCategory(g.categories[c]))) return null;
  if (g.grade !== null && g.score === null) return null;
  return g;
}

/** One line to paste somewhere: the verdict, what was measured, and the link. */
function renderGradeShareText(siteGrade, targetUrl, link) {
  let host = String(targetUrl || '');
  try { host = new URL(targetUrl).host; } catch { /* error-ok — an unparseable URL is shown as typed */ }
  const head = siteGrade && siteGrade.grade
    ? `${host}: website grade ${siteGrade.grade} (${CATEGORIES.map((c) => `${CATEGORY_LABELS[c].toLowerCase()} ${siteGrade.categories[c].grade || 'not checked'}`).join(', ')})`
    : `${host}: not graded, ${siteGrade ? siteGrade.checkedCount : 0} of ${CATEGORIES.length} categories checked`;
  return `${head}. One scan, measured on the day it ran.${link ? ` ${link}` : ''}`;
}

module.exports = {
  RUBRIC_VERSION,
  CATEGORIES,
  CATEGORY_LABELS,
  CATEGORY_MEASURES,
  CATEGORY_WEIGHTS,
  SEVERITY_POINTS,
  INFO_POINTS_CAP,
  WEAKEST_CATEGORY_MARGIN,
  MIN_CATEGORIES_CHECKED,
  REQUIRED_CATEGORIES,
  UNCHECKED_SCORE_CEILING,
  TTFB_WARN_MS,
  TTFB_ERROR_MS,
  scoreCategory,
  gradeSite,
  gradeScan,
  headersEvidence,
  tlsEvidence,
  a11yEvidence,
  perfEvidence,
  pageProblem,
  renderGradeShareText,
  normalizeSiteGrade,
};
