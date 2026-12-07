'use strict';

/**
 * Public grade page guard bridge & /site/<domain> resolver (GT-D.8, Decision D-AN).
 *
 * Wraps src/core/public-grade-page-guard.js so both /r/<owner>/<repo> and
 * /site/<domain> share the exact same fail-closed route validation, on-demand
 * eligibility check, three-state coverage honesty, and caching/robots headers.
 */

const {
  ALLOWED_KINDS,
  evaluatePublicGradeEligibility,
  parsePublicGradeRoute,
  buildPublicGradeHeaders,
} = require('../../../src/core/public-grade-page-guard');
const { computeScanGrade } = require('./scan-grade');
const { moduleWasChecked } = require('./free-suite');
const { hashRepoUrl, ensureScanHistoryTable, visibilityColumnReady } = require('./scan-history-store');

const PUBLIC_VISIBILITY = 'public';
const MAX_NOT_CHECKED = 50;

function extractUnparsedFileCount(result) {
  if (!result || typeof result !== 'object') return 0;
  if (typeof result.unparsedFiles === 'number') return result.unparsedFiles;
  if (result.readCoverage && typeof result.readCoverage.unread === 'number' && result.readCoverage.unread > 0) {
    return result.readCoverage.unread;
  }
  return 0;
}

/**
 * Evaluate guard eligibility and response headers for a target whose public
 * visibility has already been verified by the canonical visibility store.
 */
function evaluateVerifiedPublicGrade({ kind, target, model, rawResult, explicitlyRequested = true, optedOut = false }) {
  const unparsedFiles = extractUnparsedFileCount(rawResult);
  const scanStatus = model && model.grade ? 'PASSED' : 'NOT CHECKED';
  const guard = evaluatePublicGradeEligibility({
    kind,
    target,
    visibility: PUBLIC_VISIBILITY,
    explicitlyRequested,
    optedOut,
    scanStatus,
    unparsedFiles,
  });
  const headers = buildPublicGradeHeaders({
    eligible: guard.eligible,
    visibility: guard.eligible ? PUBLIC_VISIBILITY : 'private',
  });
  return { guard, headers };
}

/** Build fail-closed response headers for any public grade page decision. */
function buildGradeResponseHeaders(guard) {
  const eligible = Boolean(guard && guard.eligible === true);
  return buildPublicGradeHeaders({
    eligible,
    visibility: eligible ? PUBLIC_VISIBILITY : 'private',
  });
}

/**
 * Enforce three-state honesty on a grade model when the guard withholds a
 * passing grade (e.g. unparsedFiles > 0).
 */
function applyGuardToModel(model, guard) {
  if (!model || !guard || guard.canShowPassingGrade || guard.badgeState !== 'NOT CHECKED') {
    return model;
  }
  const hasCoverageGap = Array.isArray(model.notChecked)
    && model.notChecked.some((n) => n && (n.name === 'Grade' || n.name === 'Coverage'));
  const extraGap = !hasCoverageGap && guard.disclosure
    ? [{ name: 'Coverage', reason: guard.disclosure }]
    : [];
  return {
    ...model,
    grade: null,
    gradeColor: null,
    score: null,
    notChecked: [...extraGap, ...(Array.isArray(model.notChecked) ? model.notChecked : [])],
  };
}

function parseJsonObject(v) {
  if (v && typeof v === 'object') return v;
  if (typeof v !== 'string') return null;
  try { return JSON.parse(v); } catch { return null; }
}

/** Build a public /site/<domain> grade model from a scan_history row. */
function siteModelFromRow(domain, row) {
  if (!row) return null;
  const rawMods = parseJsonObject(row.module_summary);
  const modules = Array.isArray(rawMods) ? rawMods : [];
  const totalIssues = typeof row.total_issues === 'number' && Number.isFinite(row.total_issues) ? row.total_issues : 0;
  const totalModules = typeof row.total_modules === 'number' && Number.isFinite(row.total_modules) ? row.total_modules : modules.length;
  const checkedModules = modules.filter((m) => m && moduleWasChecked(m) && m.status !== 'crashed');
  const moduleGaps = modules
    .filter((m) => m && typeof m.name === 'string' && (!moduleWasChecked(m) || m.status === 'crashed'))
    .map((m) => ({ name: m.name.slice(0, 80), reason: m.status === 'crashed' ? 'did not finish' : 'produced no result' }));

  const hasModules = modules.length > 0;
  const graded = hasModules
    ? computeScanGrade({
      modules,
      counts: { critical: 0, error: totalIssues, warning: 0, info: 0 },
      cut: null,
    })
    : null;
  const gaps = hasModules ? [] : [{ name: 'Grade', reason: 'the stored site scan has no module list to grade' }];
  if (graded && graded.notChecked) gaps.push({ name: 'Grade', reason: graded.summary });

  const shown = moduleGaps.slice(0, MAX_NOT_CHECKED);
  const scanned = row.scannedAt || row.scanned_at ? new Date(row.scannedAt || row.scanned_at) : null;
  const letter = graded && !graded.notChecked ? graded.grade : null;

  return {
    domain,
    grade: letter,
    gradeColor: letter ? graded.gradeColor : null,
    score: letter ? graded.score : null,
    countLabel: graded ? graded.countLabel : null,
    gradeNote: graded ? graded.summary : null,
    scannedAt: scanned && Number.isFinite(scanned.getTime()) ? scanned.toISOString() : null,
    modulesChecked: checkedModules.length,
    modulesTotal: totalModules,
    notChecked: [...gaps, ...shown],
    notCheckedMore: Math.max(0, moduleGaps.length - shown.length),
  };
}

/**
 * Dark flag-gated resolver for /site/<domain> (GT-D.8, Decision D-AN).
 * Checks flag and strict domain route BEFORE any DB read.
 */
async function resolveSiteGradePage({ domain, env, getSql, isEnabled }) {
  // Single switch definition lives in grade-page.js (`gradePagesEnabled`); fail closed if omitted.
  const enabled = typeof isEnabled === 'function' && Boolean(isEnabled(env));
  if (!enabled) return { kind: 'not_found' };

  const route = parsePublicGradeRoute(`/site/${String(domain || '')}`);
  if (!route.ok || route.kind !== ALLOWED_KINDS.SITE || typeof getSql !== 'function') {
    return { kind: 'not_found' };
  }

  let rows;
  try {
    const sql = getSql();
    await ensureScanHistoryTable(sql);
    if (!(await visibilityColumnReady())) return { kind: 'not_found' };
    const siteHash = hashRepoUrl(`https://${route.domain}`);
    rows = await sql`
      SELECT repo_hash, tier, total_issues, total_modules, module_summary, visibility, "scannedAt"
      FROM (
        SELECT repo_hash, tier, total_issues, total_modules, module_summary, visibility,
               scanned_at AS "scannedAt", COALESCE(visibility_observed_at, scanned_at) AS observed_at
        FROM scan_history
        WHERE repo_hash = ${siteHash}
        ORDER BY scanned_at DESC
        LIMIT 1
      ) latest
      WHERE visibility = 'public'
        AND NOT EXISTS (SELECT 1 FROM repo_visibility_marks m WHERE m.repo_hash = latest.repo_hash AND m.marked_at >= latest.observed_at)
    `;
  } catch {
    return { kind: 'not_found' };
  }

  const row = Array.isArray(rows) && rows[0] ? rows[0] : null;
  if (!row || row.visibility !== PUBLIC_VISIBILITY) return { kind: 'not_found' };

  const rawModel = siteModelFromRow(route.domain, row);
  if (!rawModel) return { kind: 'not_found' };

  const { guard, headers } = evaluateVerifiedPublicGrade({
    kind: ALLOWED_KINDS.SITE,
    target: route.domain,
    model: rawModel,
    rawResult: row,
    explicitlyRequested: row.explicitly_requested !== false,
    optedOut: Boolean(row.opted_out),
  });
  if (!guard.eligible) return { kind: 'not_found' };

  return { kind: 'page', model: applyGuardToModel(rawModel, guard), guard, headers };
}

module.exports = {
  ALLOWED_KINDS,
  parsePublicGradeRoute,
  evaluatePublicGradeEligibility,
  buildPublicGradeHeaders,
  extractUnparsedFileCount,
  evaluateVerifiedPublicGrade,
  buildGradeResponseHeaders,
  applyGuardToModel,
  siteModelFromRow,
  resolveSiteGradePage,
};
