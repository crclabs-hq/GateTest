'use strict';

/**
 * Public grade page model (GT-D.8, D-AN). Dark behind GATETEST_GRADE_PAGES_ENABLED.
 *
 * One function decides what /r/<owner>/<repo> shows, so the route stays thin and
 * a test can run it with a fake `sql`:
 *
 *   flag off                -> not_found, and `getSql` is never called (no DB read)
 *   bad owner/repo shape    -> not_found, no DB read
 *   not public              -> not_found
 *   public + stored scan    -> a model: grade (or "not checked") + the not-checked list
 *
 * "Public" is decided by ONE function, isPublicRepo in scan-history-store (the same
 * read behind /score, /api/score and the badges): the repository's newest scan was
 * recorded public from the host's own signed data. Private, unknown visibility and
 * never scanned are all false, take the same path (one visibility read, no scan
 * detail read) and answer the same not_found, so the page is no existence oracle.
 * This file holds no visibility rule of its own. Only after that gate does it read
 * the latest finished scan_queue row for the repository on GitHub (GRADE_HOST: the
 * slug carries no host, so a same-named repository on another host is never read).
 * The model carries counts and module names only: never a finding message, a file
 * path or any code.
 *
 * Trust (GT-F.105): the grade is shown only when the stored result's own
 * `summary.trust` record says the scan ran untrusted (src/core/trust-context.js
 * TRUST.UNTRUSTED, the mode the website routes request). Any other record, or none,
 * means the grade is "not checked" and the page says why.
 */

const { computeScanGrade } = require('./scan-grade');
const { moduleWasChecked } = require('./free-suite');
const { partialSummaryOf } = require('./gate-verdict');
const { isPublicRepo, SCAN_HOSTS } = require('./scan-history-store');
const { TRUST } = require('../../../src/core/trust-context');
const { countBands } = require('../../../src/core/severity-map');
const { ALLOWED_KINDS, parsePublicGradeRoute } = require('../../../src/core/public-grade-page-guard');
const {
  evaluateVerifiedPublicGrade,
  buildGradeResponseHeaders,
  applyGuardToModel,
  siteModelFromRow,
  resolveSiteGradePage: resolveSiteGradeWithFlag,
} = require('./grade-page-site');

// Only GitHub scans are read: the slug names no host.
const GRADE_HOST = 'github';
// The host domain the visibility store records GRADE_HOST's scans under.
const GRADE_HOST_DOMAIN = SCAN_HOSTS[0];

// off-by-default: 2026-11-22 GT-D.8 first slice is for Craig's review; see docs/ops/FEATURE-SWITCHES.md (class c)
const FLAG = 'GATETEST_GRADE_PAGES_ENABLED';
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/;
const MAX_NOT_CHECKED = 50;

/** Exactly "1" turns the pages on; anything else (unset, "true", " 1") is off. */
function gradePagesEnabled(env) {
  const e = env && typeof env === 'object' ? env : process.env;
  return e[FLAG] === '1';
}

function validSlug(owner, repo) {
  if (typeof owner !== 'string' || typeof repo !== 'string') return false;
  if (!NAME_RE.test(owner) || !NAME_RE.test(repo)) return false;
  const parsed = parsePublicGradeRoute(`/r/${owner}/${repo}`);
  return parsed.ok === true && parsed.kind === ALLOWED_KINDS.REPO;
}

function parseJson(v) {
  if (v && typeof v === 'object') return v;
  if (typeof v !== 'string') return null;
  try { return JSON.parse(v); } catch { return null; }
}

/** Module names and reasons only. No paths, no messages. */
function notCheckedModules(modules) {
  const out = [];
  for (const m of modules) {
    if (!m || typeof m !== 'object' || typeof m.name !== 'string') continue;
    if (moduleWasChecked(m) && m.status !== 'crashed') continue;
    out.push({ name: m.name.slice(0, 80), reason: m.status === 'crashed' ? 'did not finish' : 'produced no result' });
  }
  return out;
}

function trustGap(trust) {
  return {
    name: 'Grade',
    reason: trust && trust.mode
      ? "this scan applied the repository's own committed ignore rules, so it is not the untrusted view"
      : 'the stored scan does not record whether it ran untrusted',
  };
}

const hasTrustSlot = (o) => Boolean(o && typeof o === 'object' && Object.prototype.hasOwnProperty.call(o, 'trust') && o.trust !== undefined);
const isValidTrustObj = (v) => Boolean(v && typeof v === 'object' && !Array.isArray(v) && typeof v.mode === 'string');

function resolveStoredTrust(result) {
  const hasSummary = hasTrustSlot(result.summary);
  const hasMeta = hasTrustSlot(result.engineMeta);
  if (!hasSummary && !hasMeta) return { trust: null, untrusted: false };
  const s = hasSummary ? result.summary.trust : null;
  const m = hasMeta ? result.engineMeta.trust : null;
  if ((hasSummary && !isValidTrustObj(s)) || (hasMeta && !isValidTrustObj(m))) return { trust: null, untrusted: false };
  if (hasSummary && hasMeta && s.mode !== m.mode) return { trust: { mode: TRUST.TRUSTED }, untrusted: false };
  const trust = s || m;
  return { trust, untrusted: trust.mode === TRUST.UNTRUSTED };
}

/**
 * @param {{repository:string, sha?:string, completed_at?:any, result_json?:any}} row
 * @returns {object|null} the model (the caller has already passed the visibility gate)
 */
function modelFromRow(row) {
  if (!row) return null;
  const result = parseJson(row.result_json) || {};
  const modules = Array.isArray(result.modules) ? result.modules : [];
  const { trust, untrusted } = resolveStoredTrust(result);
  const hasFindings = Array.isArray(result.findings);

  const gaps = [];
  let graded = null;
  if (!untrusted) gaps.push(trustGap(trust));
  if (!hasFindings) gaps.push({ name: 'Findings', reason: 'the stored scan has no finding list to count' });
  if (untrusted && hasFindings) {
    graded = computeScanGrade({ modules, counts: countBands(result.findings), cut: partialSummaryOf(result) });
    if (graded.notChecked) gaps.push({ name: 'Grade', reason: graded.summary });
  }
  const moduleGaps = notCheckedModules(modules);
  const shown = moduleGaps.slice(0, MAX_NOT_CHECKED);
  const completed = row.completed_at ? new Date(row.completed_at) : null;
  const letter = graded && !graded.notChecked ? graded.grade : null;
  return {
    repository: String(row.repository),
    grade: letter,
    gradeColor: letter ? graded.gradeColor : null,
    score: letter ? graded.score : null,
    countLabel: graded ? graded.countLabel : null,
    summary: graded ? graded.summary : null,
    scannedAt: completed && Number.isFinite(completed.getTime()) ? completed.toISOString() : null,
    commit: typeof row.sha === 'string' ? row.sha.slice(0, 7) : null,
    modulesChecked: modules.filter(moduleWasChecked).length,
    modulesTotal: modules.length,
    notChecked: [...gaps, ...shown],
    notCheckedMore: Math.max(0, moduleGaps.length - shown.length),
    untrusted,
  };
}

/**
 * @param {{owner:string, repo:string, env?:object, getSql:()=>Function}} p
 * @returns {Promise<{kind:'not_found'}|{kind:'page', model:object}>}
 */
async function resolveGradePage({ owner, repo, env, getSql }) {
  if (!gradePagesEnabled(env)) return { kind: 'not_found' };
  const route = parsePublicGradeRoute(`/r/${String(owner || '')}/${String(repo || '')}`);
  if (!route.ok || route.kind !== ALLOWED_KINDS.REPO || !validSlug(owner, repo) || typeof getSql !== 'function') {
    return { kind: 'not_found' };
  }
  let rows;
  try {
    const sql = getSql();
    // The one visibility definition, before any scan detail is read.
    if (!(await isPublicRepo(sql, owner, repo, GRADE_HOST_DOMAIN))) return { kind: 'not_found' };
    const slug = `${owner}/${repo}`;
    rows = await sql`
      SELECT repository, sha, host, completed_at, result_json
      FROM scan_queue
      WHERE lower(repository) = lower(${slug})
        AND (
          host = ${GRADE_HOST}
          OR (host = 'api' AND metadata->>'requestKind' = 'grade-rescan' AND metadata->>'targetKind' = 'repo')
        )
        AND status = 'done'
      ORDER BY completed_at DESC NULLS LAST, id DESC
      LIMIT 1
    `;
  } catch {
    return { kind: 'not_found' };
  }
  const row = Array.isArray(rows) && rows[0] ? rows[0] : null;
  const rawModel = row ? modelFromRow(row) : null;
  if (!rawModel) return { kind: 'not_found' };
  const rawResult = parseJson(row.result_json) || {};
  const { guard, headers } = evaluateVerifiedPublicGrade({
    kind: ALLOWED_KINDS.REPO,
    target: route.target,
    model: rawModel,
    rawResult,
    explicitlyRequested: rawResult.explicitlyRequested !== false,
    optedOut: Boolean(row.opted_out || rawResult.optedOut),
  });
  if (!guard.eligible) return { kind: 'not_found' };
  return { kind: 'page', model: applyGuardToModel(rawModel, guard), guard, headers };
}

function resolveSiteGradePage({ domain, env, getSql }) {
  return resolveSiteGradeWithFlag({ domain, env, getSql, isEnabled: gradePagesEnabled });
}

module.exports = {
  FLAG,
  GRADE_HOST,
  gradePagesEnabled,
  validSlug,
  modelFromRow,
  siteModelFromRow,
  resolveGradePage,
  resolveSiteGradePage,
  buildGradeResponseHeaders,
};
