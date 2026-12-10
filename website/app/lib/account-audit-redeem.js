'use strict';
/**
 * Spend one audit credit and queue the scan (GT-C.8). The account is the signed session's; the credit is
 * spent first by one conditional UPDATE (account-audit-credits-store.js), then the scan is enqueued through
 * the existing scan queue (the /api/v1/scans shape: host 'api', metadata.url, metadata.suite). The queue
 * event id derives from the credit id, so a retry can never queue a second scan for one credit. If the scan
 * cannot be queued the credit is given back. Only audits that run on a repository URL are redeemable here.
 * Returns { status, body }; never throws.
 */
const crypto = require('node:crypto');
const credits = require('./account-audit-credits-store');
const { normalizeAccountScope } = require('./account-entitlements-store');
const { parseHostedRepoUrl } = require('./repo-url');

function loadCatalog() { return require('./product-catalog.ts'); }
const out = (status, body) => ({ status, body });
const { REPO_AUDIT_TIERS, CREDIT_SOURCE } = require('./audit-credit-tier');

/** @param {{ sku: unknown, target: unknown, account: unknown, sql: Function, enqueue: Function, catalog?: object, log?: Pick<Console,'error'> }} a */
async function redeemAuditCredit({ sku, target, account, sql, enqueue, catalog = loadCatalog(), log = console }) {
  const scope = normalizeAccountScope(typeof account === 'string' ? account : '');
  if (!scope) return out(401, { error: 'Sign in to run an audit.' });
  const s = catalog.ALL_SKUS.find((x) => x.id === sku);
  if (!s || s.kind !== 'audit') return out(400, { error: 'Unknown audit.' });
  if (!REPO_AUDIT_TIERS.includes(s.checkoutTier)) return out(400, { error: `${s.name} is a live-site audit sold separately and cannot be started from a credit.` });
  const repo = parseHostedRepoUrl(target);
  if (!repo) return out(400, { error: 'Enter the repository URL to audit.' });
  const url = typeof target === 'string' ? target.trim() : '';
  let credit = null;
  try {
    credit = await credits.spendCredit(sql, scope, s.id, 'credit-');
    if (!credit) return out(409, { error: `No unspent ${s.name} credit on this account.` });
    const scanId = `scn_${crypto.randomBytes(8).toString('hex')}`;
    const enq = await enqueue({
      eventId: credit.eventId, repository: `${repo.owner}/${repo.repo}`,
      sha: crypto.createHash('sha1').update(url).digest('hex'), host: 'api', triggeredBy: `account:${scope}`.slice(0, 120),
      metadata: { url, suite: s.checkoutTier, tier: s.checkoutTier, scanId, creditId: credit.id, account: scope, paid: true, source: CREDIT_SOURCE }, sql,
    });
    if (enq && enq.quota && enq.quota.allowed === false) {
      await credits.refundCredit(sql, scope, credit.id);
      return out(429, { error: 'Too many scans queued right now. Your credit is kept: try again shortly.' });
    }
    return out(200, { queued: true, scanId, audit: s.id, spent: 1 });
  } catch (err) {
    log.error('[audit-redeem] failed', { error: err instanceof Error ? err.message : 'unknown' });
    if (credit) { try { await credits.refundCredit(sql, scope, credit.id); } catch { /* error-ok: logged below; support reads the credit row */ log.error('[audit-redeem] refund failed', { creditId: credit.id }); } }
    return out(502, { error: 'The audit could not be queued. Your credit is kept: please try again.' });
  }
}

module.exports = { redeemAuditCredit };
