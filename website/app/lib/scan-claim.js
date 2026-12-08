'use strict';
/**
 * Saving a free scan to an account: ONE definition (Doctrine #4).
 *
 * Onboarding audit 05-synthesis.md §3 "Sign in" and PR 6: a visitor who ran
 * the free scan presses "Save this scan", signs in, and lands back on the
 * same result with that scan now in their dashboard. Before this, sign-in
 * started an empty account and the result they had just read was lost.
 *
 * Why a compact claim and not the share token itself
 * --------------------------------------------------
 * The share token (lib/share-token.js) carries the whole signed result, often
 * tens of kilobytes. It cannot ride the OAuth round trip: `next` is capped at
 * 512 characters by safeNext(), and a cookie at about 4 KB. So the server
 * verifies the share token once (POST /api/scans/claim), keeps the few fields
 * a scans row needs, signs that compact claim and parks it in an httpOnly
 * cookie. Whichever sign-in finishes next (GitHub, Google, Gluecron, email +
 * password) writes the row for the account it just signed in.
 *
 * The claim is signed with the share-token format (signShare / verifyShare,
 * so the expiry rule is the same 48 hours) but under its own key, derived
 * from SESSION_SECRET with its own label. A claim is therefore never a valid
 * share link, and a share link is never a valid claim.
 *
 * Rows are written with tier 'free' (FREE_TIER). Every reader that means
 * "paid" or "account scan" — the README badge, the public stats — filters it
 * out with `tier <> ${FREE_TIER}`, so a saved free scan never moves a badge
 * or a revenue line. Plain CJS so `node --test` can require it directly.
 */

const crypto = require('crypto');
const { signShare, verifyShare } = require('./share-token');
const { TenantScopeError, normalizeTenantId, withTenantQuery } = require('./tenant-rls');

/** The httpOnly cookie that holds a pending claim between Save and sign-in. */
const CLAIM_COOKIE = 'gatetest_claim';
/** How long a pending claim waits for a sign-in to finish. */
const CLAIM_MAX_AGE_SECONDS = 60 * 60;
/** scans.tier for a saved free scan. Never a paid tier name. */
const FREE_TIER = 'free';
/** The id every scan route mints: `scn_` + 9 random bytes in hex. */
const SCAN_ID_RE = /^scn_[0-9a-f]{18}$/;

function claimKey(secret) {
  if (typeof secret !== 'string' || secret.length === 0) return null;
  return Buffer.from(crypto.hkdfSync('sha256', secret, 'gatetest-claim', 'scan-claim-v1', 32));
}

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const str = (v, max) => (typeof v === 'string' && v.length > 0 ? v.slice(0, max) : null);

/**
 * The compact claim for a verified share result, or null when the result
 * does not carry what a row needs (a scan id, a repository, a scan time).
 */
function claimFromResult(result) {
  if (!result || typeof result !== 'object') return null;
  const scanId = result.scanId;
  const repoUrl = str(result.repo_url, 300);
  if (typeof scanId !== 'string' || !SCAN_ID_RE.test(scanId) || !repoUrl) return null;
  if (!Number.isFinite(Date.parse(result.scannedAt))) return null;
  // A share token's display trim (lib/share-view.js) may have collapsed or dropped module cards;
  // the names the claim records ride separately as `claimModules`, taken from the untrimmed result.
  const modules = Array.isArray(result.claimModules) ? result.claimModules.map((name) => ({ name })) : (Array.isArray(result.modules) ? result.modules : []);
  return {
    kind: 'claim',
    scanId,
    repoUrl,
    scannedAt: result.scannedAt,
    commitSha: str(result.commitSha, 64),
    score: num(result.healthScore),
    grade: str(result.grade, 8),
    blocking: num(result.blockingCount),
    warnings: num(result.warningCount),
    totalIssues: num(result.totalIssues),
    modulesRun: modules.map((m) => (m && typeof m.name === 'string' ? m.name.slice(0, 64) : null)).filter(Boolean).slice(0, 16),
    totalModules: num(result.totalModules),
    durationMs: num(result.coverage && result.coverage.wallMs) ?? num(result.duration),
    summary: str(result.gradeSummary, 300) || str(result.countLabel, 300),
  };
}

/** Sign a claim for the cookie. Null when there is no secret to sign with. */
function signClaim(claim, secret) {
  const key = claimKey(secret);
  return key && claim ? signShare(claim, key) : null;
}

/** `{ claim }` when the cookie value is a claim this server signed and is in date, else `{ error }`. */
function readClaim(token, secret, { now = Date.now() } = {}) {
  const key = claimKey(secret);
  if (!key) return { error: 'unsigned' };
  if (typeof token !== 'string' || token.length === 0 || token.length > 4096) return { error: 'invalid' };
  const verdict = verifyShare(token, { key, now });
  if (verdict.error) return { error: verdict.error };
  const c = verdict.result;
  if (!c || c.kind !== 'claim' || !SCAN_ID_RE.test(c.scanId)) return { error: 'invalid' };
  return { claim: c };
}

/** The row id: one row per (scan, account), so two people can each save a shared link. */
function claimRowId(scanId, email) {
  const who = crypto.createHash('sha256').update(String(email).trim().toLowerCase()).digest('hex').slice(0, 12);
  return `claim_${scanId}_${who}`;
}

/** Normalize and validate the claim owner email via canonical tenant-rls rules. */
function normalizeClaimOwner(email) {
  try {
    const owner = normalizeTenantId(email);
    return owner.includes('@') ? owner : '';
  } catch (err) {
    if (err instanceof TenantScopeError) return '';
    throw err;
  }
}

/**
 * The store, over a Neon-style tagged-template `sql`. Both calls answer a
 * three-way verdict and never throw: a database failure is `db_unavailable`,
 * never "not saved" and never "saved". Every query executes inside a
 * per-transaction tenant RLS scope (`withTenantQuery`), never session-scoped.
 */
function createClaimStore(sql) {
  async function save(claim, email) {
    const owner = normalizeClaimOwner(email);
    if (!owner) return { ok: false, reason: 'no_email' };
    const id = claimRowId(claim.scanId, owner);
    const results = JSON.stringify({ source: 'claim', ...claim });
    try {
      await withTenantQuery(
        sql,
        owner,
        (tx) => tx`INSERT INTO scans (id, session_id, customer_email, repo_url, tier, status, completed_at, results, summary, score, modules_run, duration_ms)
          VALUES (${id}, ${`claim_${claim.scanId}`}, ${owner}, ${claim.repoUrl}, ${FREE_TIER}, 'completed', ${claim.scannedAt}, ${results}::jsonb, ${claim.summary}, ${claim.score}, ${claim.modulesRun}, ${claim.durationMs})
          ON CONFLICT (id) DO NOTHING`,
      );
      return { ok: true, id };
    } catch {
      return { ok: false, reason: 'db_unavailable' };
    }
  }

  /** 'saved' | 'not_saved' | 'cannot_tell' for this scan and account. */
  async function state(scanId, email) {
    const owner = normalizeClaimOwner(email);
    if (!SCAN_ID_RE.test(String(scanId)) || !owner) return 'not_saved';
    try {
      const rows = await withTenantQuery(
        sql,
        owner,
        (tx) => tx`SELECT id FROM scans WHERE id = ${claimRowId(scanId, owner)} AND LOWER(customer_email) = ${owner} LIMIT 1`,
      );
      return Array.isArray(rows) && rows.length > 0 ? 'saved' : 'not_saved';
    } catch {
      return 'cannot_tell';
    }
  }

  return { save, state };
}

module.exports = {
  CLAIM_COOKIE,
  CLAIM_MAX_AGE_SECONDS,
  FREE_TIER,
  SCAN_ID_RE,
  claimFromResult,
  signClaim,
  readClaim,
  claimRowId,
  createClaimStore,
};
