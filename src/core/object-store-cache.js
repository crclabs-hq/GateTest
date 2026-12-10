'use strict';

/**
 * Object-store backend for the content-addressed cache (GT-S.25).
 * Plugs createObjectStore into the cache contract: a read is served only after
 * verifyCachedEntryIntegrity; any problem is a miss with an honest status, so the
 * scan runs uncached. Unset config -> NOT CHECKED, never a fake hit.
 */

const {
  deriveTenantHash, parseCacheKey, isCacheableResult, verifyCachedEntryIntegrity,
} = require('./content-addressed-cache');
const { loadObjectStoreConfig, createObjectStore } = require('./object-store');

const miss = (status, code, reason) => ({ ok: false, hit: false, status, code, reason });

function checkTenantKey(tenantId, key) {
  const parsed = parseCacheKey(key);
  if (!parsed) return miss('BLOCKED', 'INVALID_CACHE_KEY', 'key is not a canonical cas/v1 key');
  if (typeof tenantId !== 'string' || !tenantId || parsed.tenantHash !== deriveTenantHash(tenantId)) {
    return miss('BLOCKED', 'CROSS_TENANT_CACHE_VIOLATION', 'key does not belong to tenant');
  }
  return null;
}

/** Returns { configured:false, ...NOT CHECKED } when env is unset, else the backend. */
function createObjectStoreCache(env = process.env, opts = {}) {
  const loaded = loadObjectStoreConfig(env);
  if (!loaded.ok) {
    const nc = miss('NOT CHECKED', loaded.code, loaded.reason);
    return { configured: false, ...nc, get: async () => nc, put: async () => nc };
  }
  const store = createObjectStore(loaded.config, opts);
  return {
    configured: true,
    async get(tenantId, key, verifyOpts = {}) {
      const bad = checkTenantKey(tenantId, key);
      if (bad) return bad;
      const r = await store.get(key);
      if (!r.ok) return miss(r.status, r.code, r.reason);
      if (!r.found) return { ok: true, hit: false, status: 'PASSED', code: 'CACHE_MISS', reason: null };
      let entry;
      try { entry = JSON.parse(r.body.toString('utf8')); } catch { return miss('NOT CHECKED', 'MALFORMED_CACHE_ENTRY', 'object is not JSON'); }
      const v = verifyCachedEntryIntegrity(entry, { ...verifyOpts, expectedTenantId: tenantId, expectedKey: key });
      if (!v.ok) return { ...v, hit: false };
      return { ok: true, hit: true, status: 'PASSED', code: 'OK', entry };
    },
    async put(tenantId, key, entry) {
      const bad = checkTenantKey(tenantId, key);
      if (bad) return bad;
      if (!entry || entry.key !== key) return miss('BLOCKED', 'CACHE_KEY_MISMATCH', 'entry key does not match key');
      const parsed = parseCacheKey(key);
      const cacheable = isCacheableResult(entry, parsed.kind);
      if (!cacheable.ok) return miss('NOT CHECKED', cacheable.code, cacheable.reason);
      const w = await store.put(key, JSON.stringify(entry));
      return w.ok ? { ok: true, status: 'PASSED', code: 'OK', reason: null } : miss(w.status, w.code, w.reason);
    },
  };
}

module.exports = { createObjectStoreCache };
