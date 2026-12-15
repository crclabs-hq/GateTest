'use strict';
/**
 * Server-side loader for the account catalog (GT-C.8): active entitlements from account_entitlements
 * (tenant-scoped by the signed session's account) plus the catalog view. A database failure is
 * state 'error' (the cart is off), never an empty list that reads as "you own nothing".
 */
const store = require('./account-entitlements-store');
const { filterCanonicalPackIds } = require('./pack-entitlement-reader');
const creditStore = require('./account-audit-credits-store');
const { buildCatalogView } = require('./account-catalog-view');
const { salesPaused } = require('./sales-pause');
const { SUPPORT_EMAIL } = require('./site-url');

async function loadAccountCatalog(login, { sql, log = console } = {}) {
  const base = { salesPaused: salesPaused(), supportEmail: SUPPORT_EMAIL };
  try {
    const db = sql || require('./db').getDb();
    const activePacks = filterCanonicalPackIds(await store.listActivePacks(db, login || ''));
    const subs = await store.listActiveSubscriptions(db, login || '');
    const cat = require('./product-catalog.ts');
    const credits = (await creditStore.listCredits(db, login || '')).map((c) => ({ ...c, name: (cat.ALL_SKUS.find((x) => x.id === c.sku) || { name: c.sku }).name }));
    return { ...base, state: 'ok', credits, hasSubscription: subs.length > 0, groups: buildCatalogView({ activePacks }) };
  } catch (err) {
    log.error('[account-catalog] load failed', { error: err instanceof Error ? err.message : 'unknown' });
    return { ...base, state: 'error', credits: [], hasSubscription: false, groups: [] };
  }
}

module.exports = { loadAccountCatalog };
