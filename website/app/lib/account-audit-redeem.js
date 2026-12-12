'use strict';
/**
 * Spend one audit credit and queue the scan (GT-C.8). The account is the signed session's; the credit is
 * spent first by one conditional UPDATE (account-audit-credits-store.js), then the scan is enqueued through
 * the existing scan queue (the /api/v1/scans shape: host 'api', metadata.url, metadata.suite). The queue
 * event id derives from the credit id, so a retry can never queue a second scan for one credit. If the scan
 * cannot be queued the credit is given back; if the queue answers duplicate the scan exists and the credit stays spent. Only audits that run on a repository URL are redeemable here.
 * Returns { status, body }; never throws.
 */
const crypto = require('node:crypto');
const credits = require('./account-audit-credits-store');
const { normalizeAccountScope } = require('./account-entitlements-store');
const { API_ERROR_COPY } = require('./api-error');
const { parseHostedRepoUrl } = require('./repo-url');

function loadCatalog() { return require('./product-catalog.ts'); }
const out = (status, body) => ({ status, body });
const refuse = (status, code) => out(status, { error: API_ERROR_COPY[code], code });
const { REPO_AUDIT_TIERS, CREDIT_SOURCE } = require('./audit-credit-tier');

/** @param {{ sku: unknown, target: unknown, account: unknown, sql: Function, enqueue: Function, catalog?: object, log?: Pick<Console,'error'> }} a */
async function redeemAuditCredit({ sku, target, account, sql, enqueue, catalog = loadCatalog(), log = console }) {
  const scope = normalizeAccountScope(typeof account === 'string' ? account : '');
  if (!scope) return refuse(401, 'sign_in_required');
  const s = catalog.ALL_SKUS.find((x) => x.id === sku);
  if (!s || s.kind !== 'audit') return refuse(400, 'cart_item_invalid');
  if (!REPO_AUDIT_TIERS.includes(s.checkoutTier)) return refuse(400, 'cart_sold_separately');
  const repo = parseHostedRepoUrl(target);
  if (!repo) return refuse(400, 'audit_target_invalid');
  const url = typeof target === 'string' ? target.trim() : '';
  let credit = null;
  // The credit goes back before the refusal says it is kept; if it cannot be restored the answer says so instead.
  const giveBack = async (status, code) => (await refundLogged(credits, sql, scope, credit.id, log) ? refuse(status, code) : refuse(500, 'audit_credit_refund_failed'));
  try {
    credit = await credits.spendCredit(sql, scope, s.id, 'credit-');
    if (!credit) return refuse(409, 'audit_no_credit');
    const scanId = `scn_${crypto.randomBytes(8).toString('hex')}`;
    const enq = await enqueue({
      eventId: credit.eventId, repository: `${repo.owner}/${repo.repo}`,
      sha: crypto.createHash('sha1').update(url).digest('hex'), host: 'api', triggeredBy: `account:${scope}`.slice(0, 120),
      metadata: { url, suite: s.checkoutTier, tier: s.checkoutTier, scanId, creditId: credit.id, account: scope, paid: true, source: CREDIT_SOURCE }, sql,
    });
    if (enq && enq.quota && enq.quota.allowed === false) return giveBack(429, 'audit_queue_busy');
    // This credit's own event id already exists: an earlier attempt committed its scan (then failed to answer), so the
    // credit is spent for real. Keep it spent and say so; giving it back would loop on the same credit forever.
    if (enq && enq.duplicate === true) return refuse(409, 'audit_already_queued');
    // A falsy or empty result means NO scan was queued for this target: never report queued.
    if (!enq || enq.notChecked || !enq.id) return giveBack(502, 'audit_queue_failed');
    return out(200, { queued: true, scanId, audit: s.id, spent: 1 });
  } catch (err) {
    log.error('[audit-redeem] failed', { error: err instanceof Error ? err.message : 'unknown' });
    // The enqueue may have committed before it threw: if this credit's scan row exists the credit is spent for real.
    if (credit && await sql`SELECT 1 FROM scan_queue WHERE event_id = ${credit.eventId}`.then((r) => r.length > 0, () => false)) return refuse(409, 'audit_already_queued');
    return credit ? giveBack(502, 'audit_queue_failed') : refuse(502, 'audit_queue_failed');
  }
}

/** Give a spent credit back and say so when that fails: a thrown error and a `false` (no spent row matched) are both logged (KI 266). */
async function refundLogged(credits, sql, scope, creditId, log) {
  let refunded = false;
  try { refunded = (await credits.refundCredit(sql, scope, creditId)) === true; } catch { /* error-ok: logged below; support reads the credit row */ refunded = false; }
  if (!refunded) log.error('[audit-redeem] refund failed', { creditId });
  return refunded;
}

module.exports = { redeemAuditCredit, refundLogged };
