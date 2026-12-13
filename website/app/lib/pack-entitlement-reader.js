'use strict';
/**
 * Canonical hosted paid-pack entitlement reader (GT-S.28 / GT-C.6).
 * Single source of truth for reading active `pack:<id>` entitlements from `account_entitlements`,
 * filtered strictly against canonical `PAID_PACKS` (`src/core/paid-packs.js`, Doctrine #4).
 * Fail-closed (Doctrine #1): invalid sql, invalid scope, or DB error returns `status: 'not_checked'`
 * with `entitlements: []`; never throws and never grants paid packs on error, revocation, or lapse.
 */
const store = require('./account-entitlements-store');
const { PAID_PACKS, isPaidPack, packEntitlement, packNotCheckedLine } = require('../../../src/core/paid-packs');

const PAID_PACK_IDS = Object.freeze(Object.keys(PAID_PACKS));
const REASON_UNAVAILABLE = 'not checked: entitlement store unavailable';
const REASON_BAD_SCOPE = 'not checked: account scope missing or invalid';
const REASON_UNENTITLED = 'not checked: account does not hold an active entitlement for this pack';
const REASON_UNKNOWN = 'not checked: unknown audit pack';

/** Keep only canonical PAID_PACKS ids, deduplicated and sorted. */
function filterCanonicalPackIds(packIds) {
  if (!packIds || typeof packIds[Symbol.iterator] !== 'function') return [];
  return [...new Set([...packIds].filter((id) => isPaidPack(id)))].sort();
}

const normalizeScopes = (input) => [...new Set((Array.isArray(input) ? input : [input]).map((c) => store.normalizeAccountScope(c)).filter(Boolean))];

/** Derive the canonical org scope (`host/owner`) for a hosted repository scan, or null. */
function accountScopeForRepo(hostDomain, repository) {
  if (typeof hostDomain !== 'string' || typeof repository !== 'string' || !repository.includes('/')) return null;
  const owner = repository.split('/')[0];
  return owner ? store.normalizeAccountScope(`${hostDomain}/${owner}`) : null;
}

/** Resolve active canonical paid-pack entitlements for one or more account scopes (never throws). */
async function resolveHostedPackEntitlements(sql, accountScopes, { log = console } = {}) {
  const scopes = normalizeScopes(accountScopes);
  if (typeof sql !== 'function') return { status: 'not_checked', entitlements: [], packIds: [], scopes, reason: REASON_UNAVAILABLE };
  if (scopes.length === 0) return { status: 'not_checked', entitlements: [], packIds: [], scopes: [], reason: REASON_BAD_SCOPE };
  try {
    const lists = await Promise.all(scopes.map((s) => store.listActivePacks(sql, s)));
    const packIds = filterCanonicalPackIds(lists.flat());
    return { status: 'ok', entitlements: packIds.map((id) => packEntitlement(id)), packIds, scopes, reason: null };
  } catch (err) {
    if (log && typeof log.error === 'function') log.error('[pack-entitlement-reader] read failed', { error: err instanceof Error ? err.message : 'unknown' });
    return { status: 'not_checked', entitlements: [], packIds: [], scopes, reason: REASON_UNAVAILABLE };
  }
}

/** Check whether an account scope is entitled to run one specific paid pack on a hosted path. */
async function checkHostedPackEntitlement(sql, accountScopes, packId, opts) {
  if (!isPaidPack(packId)) {
    return { status: 'not_checked', entitled: false, packId: typeof packId === 'string' ? packId : '', entitlement: null, reason: REASON_UNKNOWN, message: null };
  }
  const entitlement = packEntitlement(packId);
  const resolved = await resolveHostedPackEntitlements(sql, accountScopes, opts);
  if (resolved.status !== 'ok') {
    return { status: 'not_checked', entitled: false, packId, entitlement, reason: resolved.reason, message: packNotCheckedLine(packId, resolved.reason) };
  }
  if (resolved.packIds.includes(packId)) return { status: 'entitled', entitled: true, packId, entitlement, reason: null, message: null };
  return { status: 'not_checked', entitled: false, packId, entitlement, reason: REASON_UNENTITLED, message: packNotCheckedLine(packId, REASON_UNENTITLED) };
}

module.exports = { PAID_PACK_IDS, filterCanonicalPackIds, accountScopeForRepo, resolveHostedPackEntitlements, checkHostedPackEntitlement };
