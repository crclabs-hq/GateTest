'use strict';

/**
 * ADR-027 Daily Estate Full Scan intake persistence, token auth, and 26h freshness reader (GT-F.240).
 *
 * Uses the already-migrated `estate_scan_runs` table (0030_estate_scan_runs.sql) with
 * `source = 'daily-intake'` and `complete = TRUE`. No inline DDL is ever run here.
 * Three-state honesty: never returns green when the store is unreadable.
 */

const crypto = require('node:crypto');
const {
  ESTATE_FRESH_HOURS,
  ESTATE_FRESHNESS_MAX_AGE_MS,
  MAX_REPORT_BYTES,
  normalizeRepo,
  verifyEstateReportSubmission,
  evaluateEstateFreshness,
  formatSubmitFailure,
} = require('../../../src/core/estate-daily-intake');
const { estateRepos } = require('./estate-repos');

const INTAKE_SOURCE = 'daily-intake';

function safeTokenEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  try {
    return crypto.timingSafeEqual(bufA, bufB);
  } catch {
    return false;
  }
}

function normalizeRepoList(raw) {
  if (typeof raw === 'string') {
    return raw.split(',').map((s) => normalizeRepo(s)).filter(Boolean);
  }
  if (Array.isArray(raw)) {
    return raw.map((s) => normalizeRepo(s)).filter(Boolean);
  }
  return [];
}

function parseTokenEntries(env = process.env) {
  const entries = [];
  let configured = false;
  const rawJson = typeof env.GATETEST_ESTATE_INTAKE_TOKENS === 'string' ? env.GATETEST_ESTATE_INTAKE_TOKENS.trim() : '';
  if (rawJson) {
    configured = true;
    try {
      const parsed = JSON.parse(rawJson);
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (!item || typeof item !== 'object' || typeof item.token !== 'string' || !item.token.trim()) continue;
          const repos = normalizeRepoList(item.repos ?? item.repo);
          entries.push({ token: item.token.trim(), repos, signingKey: typeof item.signingKey === 'string' ? item.signingKey : '' });
        }
      } else if (parsed && typeof parsed === 'object') {
        for (const [token, cfg] of Object.entries(parsed)) {
          if (!token.trim() || !cfg || typeof cfg !== 'object') continue;
          const repos = normalizeRepoList(cfg.repos ?? cfg.repo);
          entries.push({ token: token.trim(), repos, signingKey: typeof cfg.signingKey === 'string' ? cfg.signingKey : '' });
        }
      }
    } catch {
      return { configured: true, malformed: true, entries: [] };
    }
  }
  const singleToken = typeof env.GATETEST_ESTATE_SUBMIT_TOKEN === 'string' ? env.GATETEST_ESTATE_SUBMIT_TOKEN.trim() : '';
  if (singleToken) {
    configured = true;
    const repos = normalizeRepoList(env.GATETEST_ESTATE_SUBMIT_REPO || '');
    const signingKey = typeof env.GATETEST_REPORT_SIGNING_KEY === 'string' ? env.GATETEST_REPORT_SIGNING_KEY : '';
    entries.push({ token: singleToken, repos, signingKey });
  }
  return { configured, malformed: false, entries };
}

function authenticateIntakeToken(bearerToken, env = process.env) {
  const parsed = parseTokenEntries(env);
  if (!parsed.configured || parsed.malformed || parsed.entries.length === 0) {
    return { ok: false, statusCode: 503, code: 'intake_not_configured', reason: 'intake_not_configured' };
  }
  const presented = typeof bearerToken === 'string' ? bearerToken.trim() : '';
  if (!presented) {
    return { ok: false, statusCode: 401, code: 'invalid-key', reason: 'invalid-key' };
  }
  let matched = null;
  for (const entry of parsed.entries) {
    if (safeTokenEqual(presented, entry.token)) matched = entry;
  }
  if (!matched) {
    return { ok: false, statusCode: 401, code: 'invalid-key', reason: 'invalid-key' };
  }
  return { ok: true, repos: matched.repos, signingKey: matched.signingKey };
}

function resolvePlatformBrand(repoSlug) {
  const norm = normalizeRepo(repoSlug);
  const found = estateRepos().find((e) => normalizeRepo(e.repo) === norm);
  if (found && found.brand) return found.brand;
  return norm ? norm.split('/')[0] : 'estate';
}

async function recordAcceptedEstateReport(sql, record) {
  if (typeof sql !== 'function') {
    return { ok: false, status: 'not_checked', code: 'intake_store_unavailable', reason: 'intake_store_unavailable' };
  }
  if (!record || !record.repo || !record.commitSha) {
    return { ok: false, status: 'not_checked', code: 'invalid_record', reason: 'invalid_record' };
  }
  const repo = normalizeRepo(record.repo);
  const engineVersion = typeof record.engineVersion === 'string' ? record.engineVersion : '';
  const platform = resolvePlatformBrand(repo);
  const detail = {
    suite: record.suite || 'full',
    gateStatus: record.gateStatus || null,
    engineVersion: engineVersion || null,
    findingsCount: Number(record.findingsCount) || 0,
    blockingCount: Number(record.blockingCount) || 0,
    notCheckedCount: Number(record.notCheckedCount) || 0,
    digest: record.digest || null,
    acceptedAt: record.acceptedAt || new Date().toISOString(),
  };
  try {
    const existing = await sql`
      SELECT id
      FROM estate_scan_runs
      WHERE source = ${INTAKE_SOURCE}
        AND LOWER(repo) = ${repo}
        AND sha = ${record.commitSha}
        AND COALESCE(detail->>'engineVersion', '') = ${engineVersion}
      ORDER BY id DESC
      LIMIT 1
    `;
    if (Array.isArray(existing) && existing.length > 0) {
      return { ok: true, duplicate: true, id: Number(existing[0].id), record };
    }
    const rows = await sql`
      INSERT INTO estate_scan_runs
        (source, platform, repo, sha, state, complete, findings_total, detail, created_at)
      VALUES
        (${INTAKE_SOURCE}, ${platform}, ${repo}, ${record.commitSha}, 'ok', TRUE,
         ${detail.findingsCount}, ${JSON.stringify(detail)}::jsonb, ${detail.acceptedAt}::timestamptz)
      RETURNING id
    `;
    const id = Array.isArray(rows) && rows[0] ? Number(rows[0].id) : null;
    return { ok: true, duplicate: false, id, record };
  } catch (err) {
    console.warn('[estate-intake-store] persist failed:', err && err.message ? err.message : 'db error');
    return { ok: false, status: 'not_checked', code: 'intake_store_unavailable', reason: 'intake_store_unavailable' };
  }
}

function nonNegFinite(v) {
  if (v === null || v === undefined || v === '') return null;
  if (typeof v !== 'number' && (typeof v !== 'string' || !v.trim())) return null;
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

async function readLatestEstateReports(sql) {
  if (typeof sql !== 'function') {
    return { ok: false, reason: 'intake_store_unreadable', latestByRepo: null };
  }
  try {
    const rows = await sql`
      SELECT DISTINCT ON (LOWER(repo))
        id, repo, sha, findings_total, detail, created_at
      FROM estate_scan_runs
      WHERE source = ${INTAKE_SOURCE} AND complete = TRUE
      ORDER BY LOWER(repo), created_at DESC, id DESC
    `;
    const latestByRepo = new Map();
    if (Array.isArray(rows)) {
      for (const r of rows) {
        const norm = normalizeRepo(r.repo);
        if (!norm) continue;
        const detail = r.detail && typeof r.detail === 'object' ? r.detail : {};
        const createdIso = r.created_at instanceof Date ? r.created_at.toISOString() : (typeof r.created_at === 'string' ? r.created_at : null);
        latestByRepo.set(norm, {
          id: Number(r.id),
          repo: norm,
          commitSha: r.sha || null,
          acceptedAt: detail.acceptedAt || createdIso,
          gateStatus: detail.gateStatus || null,
          findingsCount: nonNegFinite(r.findings_total),
          blockingCount: nonNegFinite(detail.blockingCount),
          engineVersion: detail.engineVersion || null,
          digest: detail.digest || null,
        });
      }
    }
    return { ok: true, reason: 'ok', latestByRepo };
  } catch (err) {
    console.warn('[estate-intake-store] freshness read failed:', err && err.message ? err.message : 'db error');
    return { ok: false, reason: 'intake_store_unreadable', latestByRepo: null };
  }
}

/**
 * @param {{ sql?: unknown, expectedRepos?: string[], now?: number | Date | string, maxAgeMs?: number }} [opts]
 */
async function readEstateFreshness({ sql, expectedRepos, now, maxAgeMs = ESTATE_FRESHNESS_MAX_AGE_MS } = {}) {
  const repos = Array.isArray(expectedRepos) ? expectedRepos : estateRepos().map((e) => e.repo);
  const read = await readLatestEstateReports(sql);
  const verdict = evaluateEstateFreshness({
    expectedRepos: repos,
    latestByRepo: read.ok ? read.latestByRepo : null,
    now,
    maxAgeMs,
  });
  const latest = read.ok && read.latestByRepo ? read.latestByRepo : null;
  const platforms = Array.isArray(verdict.platforms)
    ? verdict.platforms.map((p) => { const r = latest && p.acceptedAt !== null ? latest.get(normalizeRepo(p.repo)) : null; return { ...p, blockingCount: r ? r.blockingCount : null, findingsCount: r ? r.findingsCount : null, gateStatus: r ? r.gateStatus : null }; })
    : [];
  return { ...verdict, platforms, freshHours: ESTATE_FRESH_HOURS };
}

module.exports = {
  ESTATE_FRESH_HOURS,
  ESTATE_FRESHNESS_MAX_AGE_MS,
  MAX_REPORT_BYTES,
  authenticateIntakeToken,
  recordAcceptedEstateReport,
  readEstateFreshness,
  verifyEstateReportSubmission,
  evaluateEstateFreshness,
  formatSubmitFailure,
};
