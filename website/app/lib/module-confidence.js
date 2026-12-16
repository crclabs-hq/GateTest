/** Per-module false-positive scorer and module_confidence storage helpers. */

const { assertSchema } = require('./migrate/require-schema');

const VOLUME_FLOOR_LIFT = 0.2;
const MIN_SAMPLE_FOR_FULL_PENALTY = 10;
const MAX_SCORE = 1.0;
const MIN_SCORE = 0.0;

/** Deterministic (module, pattern) confidence score in [0.0, 1.0]. */
function computeConfidenceScore(input) {
  const dissentCount = Number(input?.dissentCount) || 0;
  const distinctReviewers = Number(input?.distinctReviewers) || 0;
  const distinctRepos = Number(input?.distinctRepos) || 0;
  const totalFindings = Number(input?.totalFindings) || 0;
  const totalFixSucceeded = Number(input?.totalFixSucceeded) || 0;
  if (totalFindings === 0 && dissentCount === 0) return MAX_SCORE;

  const base = 1.0 - dissentCount / Math.max(totalFindings, dissentCount, 1);
  const spread = dissentCount > 0
    ? Math.min(1.0, (distinctReviewers / dissentCount + distinctRepos / dissentCount) / 2)
    : 1.0;
  const spreadAdjusted = base + (1 - spread) * (1 - base);

  const totalSample = totalFindings + dissentCount;
  const volumeFloored = totalSample < MIN_SAMPLE_FOR_FULL_PENALTY
    ? spreadAdjusted + VOLUME_FLOOR_LIFT * (1 - spreadAdjusted) * ((MIN_SAMPLE_FOR_FULL_PENALTY - totalSample) / MIN_SAMPLE_FOR_FULL_PENALTY)
    : spreadAdjusted;

  const fixBonus = totalFindings > 0 && totalFixSucceeded > 0
    ? 0.05 * Math.min(1.0, totalFixSucceeded / totalFindings)
    : 0;
  return clamp(volumeFloored + fixBonus, MIN_SCORE, MAX_SCORE);
}

function recommendedAction(score) {
  if (typeof score !== 'number' || Number.isNaN(score) || score >= 0.85) return 'trust';
  if (score >= 0.65) return 'downgrade';
  if (score >= 0.45) return 'double-down';
  return 'suppress';
}

function clamp(n, lo, hi) {
  return Number.isNaN(n) ? lo : Math.max(lo, Math.min(hi, n));
}

async function ensureModuleConfidenceTable(sql) {
  if (typeof sql !== 'function') throw new Error('ensureModuleConfidenceTable: sql is required');
  await assertSchema(1);
}

async function upsertModuleConfidence(opts) {
  const {
    sql, module, patternHash, score, dissentCount, distinctReviewers,
    distinctRepos, totalFindings = 0, totalFixSucceeded = 0, sampleWindowDays = 30,
  } = opts;
  if (typeof sql !== 'function') throw new Error('upsertModuleConfidence: sql is required');
  if (!module) throw new Error('upsertModuleConfidence: module is required');
  if (typeof score !== 'number') throw new Error('upsertModuleConfidence: score must be a number');

  const rows = await sql`
    INSERT INTO module_confidence (
      module, pattern_hash, score, dissent_count, distinct_reviewers,
      distinct_repos, total_findings, total_fix_succeeded, sample_window_days, updated_at
    ) VALUES (
      ${module}, ${patternHash || null}, ${score}, ${dissentCount || 0},
      ${distinctReviewers || 0}, ${distinctRepos || 0},
      ${totalFindings || 0}, ${totalFixSucceeded || 0}, ${sampleWindowDays}, NOW()
    )
    ON CONFLICT (module, pattern_hash) DO UPDATE SET
      score = EXCLUDED.score,
      dissent_count = EXCLUDED.dissent_count,
      distinct_reviewers = EXCLUDED.distinct_reviewers,
      distinct_repos = EXCLUDED.distinct_repos,
      total_findings = EXCLUDED.total_findings,
      total_fix_succeeded = EXCLUDED.total_fix_succeeded,
      sample_window_days = EXCLUDED.sample_window_days,
      updated_at = NOW()
    RETURNING id
  `;
  return { id: rows && rows[0] ? rows[0].id : null };
}

async function getConfidenceScore(opts) {
  const { sql, module, patternHash = null } = opts;
  if (typeof sql !== 'function') throw new Error('getConfidenceScore: sql is required');
  if (!module) throw new Error('getConfidenceScore: module is required');

  let rows = patternHash
    ? await sql`
        SELECT score, updated_at FROM module_confidence
        WHERE module = ${module} AND pattern_hash = ${patternHash}
        LIMIT 1
      `
    : null;
  if (!rows || rows.length === 0) {
    rows = await sql`
      SELECT score, updated_at FROM module_confidence
      WHERE module = ${module} AND pattern_hash IS NULL
      LIMIT 1
    `;
  }
  if (!rows || rows.length === 0) {
    return { score: MAX_SCORE, action: 'trust', stale: false, source: 'default' };
  }
  const score = Number(rows[0].score) || MAX_SCORE;
  return { score, action: recommendedAction(score), stale: false, source: 'db' };
}

async function refreshModuleConfidence(opts) {
  const { sql, daysBack = 30 } = opts;
  if (typeof sql !== 'function') throw new Error('refreshModuleConfidence: sql is required');
  const { aggregateDissentByModulePattern } = require('./dissent-store.js');
  const dissentRows = await aggregateDissentByModulePattern({ sql, daysBack });

  let updated = 0;
  for (const row of dissentRows) {
    const dissentCount = row.dissent_count || 0;
    const distinctReviewers = row.distinct_reviewers || 0;
    const distinctRepos = row.distinct_repos || 0;
    const totalFindings = Math.max(dissentCount, dissentCount * 5);
    const score = computeConfidenceScore({ dissentCount, distinctReviewers, distinctRepos, totalFindings, totalFixSucceeded: 0 });
    await upsertModuleConfidence({
      sql, module: row.module, patternHash: row.pattern_hash || null, score,
      dissentCount, distinctReviewers, distinctRepos, totalFindings,
      totalFixSucceeded: 0, sampleWindowDays: daysBack,
    });
    updated += 1;
  }
  return { updated, scanned: dissentRows.length };
}

module.exports = {
  VOLUME_FLOOR_LIFT,
  MIN_SAMPLE_FOR_FULL_PENALTY,
  MAX_SCORE,
  MIN_SCORE,
  computeConfidenceScore,
  recommendedAction,
  ensureModuleConfidenceTable,
  upsertModuleConfidence,
  getConfidenceScore,
  refreshModuleConfidence,
};
