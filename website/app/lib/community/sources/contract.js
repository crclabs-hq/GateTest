"use strict";

/**
 * Community source interface contract (ADR-038 §5.1, GT-C.36).
 * Every source exports `{ name, hosts, fetchSince(query, cursor, opts) }` and
 * returns a strict three-state result (never an empty items array on failure).
 */

const WELL_FORMED_EMPTY = "well-formed-empty";

function okSourceResult(items, extra = {}) {
  if (!Array.isArray(items)) throw new TypeError("okSourceResult: items must be an array");
  return { state: "ok", status: "ok", items, marker: items.length === 0 ? WELL_FORMED_EMPTY : null, ...extra };
}

function notCheckedSourceResult(reason, extra = {}) {
  return { state: "not_checked", status: "not_checked", reason: String(reason || "").trim() || "source check failed", ...extra };
}

function assertAllowedSourceUrl(rawUrl, hosts) {
  let parsed;
  try { parsed = new URL(rawUrl); } catch { return { ok: false, reason: "invalid-url" }; }
  if (parsed.protocol !== "https:") return { ok: false, reason: `unsupported protocol: ${parsed.protocol}` };
  if (parsed.username || parsed.password) return { ok: false, reason: "credentials-in-url-refused" };
  if (parsed.port) return { ok: false, reason: `non-default port refused: ${parsed.port}` };
  const host = parsed.hostname.toLowerCase();
  const allowed = Array.isArray(hosts) ? hosts.map((h) => String(h).toLowerCase()) : [];
  if (!allowed.includes(host)) return { ok: false, reason: `host not allowed: ${host}` };
  return { ok: true, url: parsed };
}

function isCommunitySource(mod) {
  return Boolean(
    mod && typeof mod.name === "string" && mod.name.length > 0
    && Array.isArray(mod.hosts) && mod.hosts.length > 0 && typeof mod.fetchSince === "function"
  );
}

module.exports = { WELL_FORMED_EMPTY, okSourceResult, notCheckedSourceResult, assertAllowedSourceUrl, isCommunitySource };
