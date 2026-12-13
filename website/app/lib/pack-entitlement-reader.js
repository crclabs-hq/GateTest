'use strict';
/**
 * Canonical hosted paid-pack entitlement reader (GT-S.28 / GT-C.6).
 * Single source of truth for reading active `pack:<id>` entitlements from `account_entitlements`,
 * filtered strictly against canonical `PAID_PACKS` (`src/core/paid-packs.js`, Doctrine #4).
 * Fail-closed (Doctrine #1): invalid sql, invalid scope, or DB error returns `status: 'not_checked'`
 * with `entitlements: []`; never throws and never grants paid packs on error, revocation, or lapse.
 */
const store = require('./account-entitlements-store');
const { SCAN_HOSTS } = require('./scan-history-store');
const { PAID_PACKS, isPaidPack, packEntitlement, packNotCheckedLine } = require('../../../src/core/paid-packs');

const PAID_PACK_IDS = Object.freeze(Object.keys(PAID_PACKS));
const LEGACY_MERJAX_DOMAIN = SCAN_HOSTS[1];
const MERJAX_DOMAIN = 'merjax.com';
const REPO_SEGMENT_RE = /^[a-z0-9][a-z0-9._-]{0,99}$/i;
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

function parseOwnerRepo(repository) {
  if (typeof repository !== 'string') return null;
  const parts = repository.trim().split('/');
  if (parts.length !== 2) return null;
  const [owner, repo] = parts;
  if (!owner || !repo || owner.includes('..') || repo.includes('..') || !REPO_SEGMENT_RE.test(repo)) return null;
  return { owner, repo };
}

/** Derive the canonical org scope (`host/owner`) for a hosted repository scan, or null when invalid. */
function accountScopeForRepo(hostDomain, repository) {
  if (typeof hostDomain !== 'string') return null;
  const parsed = parseOwnerRepo(repository);
  if (!parsed) return null;
  const rawDomain = hostDomain.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/+$/, '');
  if (!rawDomain) return null;
  const domain = rawDomain === LEGACY_MERJAX_DOMAIN ? MERJAX_DOMAIN : rawDomain;
  return store.normalizeAccountScope(`${domain}/${parsed.owner}`);
}

/** Derive all lookup org scopes for a hosted repo (Merjax checks canonical merjax.com + legacy host alias). */
function accountScopesForRepo(hostDomain, repository) {
  const canonical = accountScopeForRepo(hostDomain, repository);
  if (!canonical) return [];
  if (canonical.startsWith(`${MERJAX_DOMAIN}/`)) {
    const legacy = store.normalizeAccountScope(`${LEGACY_MERJAX_DOMAIN}/${canonical.slice(MERJAX_DOMAIN.length + 1)}`);
    return legacy ? [canonical, legacy] : [canonical];
  }
  return [canonical];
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

module.exports = { PAID_PACK_IDS, filterCanonicalPackIds, accountScopeForRepo, accountScopesForRepo, resolveHostedPackEntitlements, checkHostedPackEntitlement };
