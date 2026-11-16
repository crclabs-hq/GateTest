'use strict';

/**
 * Public grade page model (GT-D.8, D-AN). Dark behind GATETEST_GRADE_PAGES_ENABLED.
 *
 * One function decides what /r/<owner>/<repo> shows, so the route stays thin and
 * a test can run it with a fake `sql`:
 *
 *   flag off                -> not_found, and `getSql` is never called (no DB read)
 *   bad owner/repo shape    -> not_found, no DB read
 *   no stored scan          -> not_found
 *   stored visibility not "public" (private, absent, unknown) -> not_found
 *   public + stored scan    -> a model: grade (or "not checked") + the not-checked list
 *
 * Reads only the latest finished scan_queue row for the repository on GitHub
 * (GRADE_HOST): the slug carries no host, and only GitHub's signed webhook stores
 * a visibility, so a same-named repository on another host is never read. The
 * visibility is judged on that latest row, not used to pick it: a repository
 * that went private after a public scan is not_found. Nothing is
 * graded that nobody scanned. The model carries counts and module names only:
 * never a finding message, a file path or any code.
 *
 * Trust (GT-F.105): the grade is shown only when the stored result's own
 * `summary.trust` record says the scan ran untrusted (src/core/trust-context.js
 * TRUST.UNTRUSTED, the mode the website routes request). Any other record, or none,
 * means the grade is "not checked" and the page says why.
 */

const { computeScanGrade } = require('./scan-grade');
const { moduleWasChecked } = require('./free-suite');
const { partialSummaryOf } = require('./gate-verdict');
const { VISIBILITY } = require('../../../lib/public-pr-comment');
const { TRUST } = require('../../../src/core/trust-context');
const { countBands } = require('../../../src/core/severity-map');

// The only host whose events store `repoVisibility` (lib/github-events.js).
const GRADE_HOST = 'github';

const FLAG = 'GATETEST_GRADE_PAGES_ENABLED';
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/;
const MAX_NOT_CHECKED = 50;

/** Exactly "1" turns the pages on; anything else (unset, "true", " 1") is off. */
function gradePagesEnabled(env) {
  const e = env && typeof env === 'object' ? env : process.env;
  return e[FLAG] === '1';
}

function validSlug(owner, repo) {
  return typeof owner === 'string' && typeof repo === 'string' && NAME_RE.test(owner) && NAME_RE.test(repo);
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

/**
 * @param {{repository:string, sha?:string, completed_at?:any, result_json?:any, metadata?:any}} row
 * @returns {object|null} the model, or null when the row may not be shown
 */
function modelFromRow(row) {
  const meta = parseJson(row && row.metadata);
  // Public only when the signed webhook said so and it was stored. Unknown is not public.
  if (!meta || meta.repoVisibility !== VISIBILITY.PUBLIC) return null;
  const result = parseJson(row.result_json) || {};
  const modules = Array.isArray(result.modules) ? result.modules : [];
  const trust = result.summary && result.summary.trust;
  const untrusted = Boolean(trust && trust.mode === TRUST.UNTRUSTED);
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
  if (!validSlug(owner, repo) || typeof getSql !== 'function') return { kind: 'not_found' };
  let rows;
  try {
    const sql = getSql();
    const slug = `${owner}/${repo}`;
    rows = await sql`
      SELECT repository, sha, host, completed_at, result_json, metadata
      FROM scan_queue
      WHERE lower(repository) = lower(${slug})
        AND host = ${GRADE_HOST}
        AND status = 'done'
      ORDER BY completed_at DESC NULLS LAST, id DESC
      LIMIT 1
    `;
  } catch {
    return { kind: 'not_found' };
  }
  const model = Array.isArray(rows) && rows[0] ? modelFromRow(rows[0]) : null;
  return model ? { kind: 'page', model } : { kind: 'not_found' };
}

module.exports = { FLAG, GRADE_HOST, gradePagesEnabled, validSlug, modelFromRow, resolveGradePage };
