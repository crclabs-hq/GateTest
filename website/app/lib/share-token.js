/**
 * Signed playground share links.
 *
 * Until 2026-10-04 a shared result was the result JSON itself, base64'd into
 * `/playground?s=` and rendered as-is: anyone could hand-edit it into a
 * gatetest.io page showing "Grade A, 0 issues" for any repository (or an F
 * for someone else's). The result is now signed by the server that ran the
 * scan, and a link is rendered only after the server has verified it.
 *
 * Token: `<base64url(JSON)>.<base64url(HMAC-SHA256)>`. The HMAC key is
 * derived with HKDF from GATETEST_SHARE_SIGNING_KEY, or SESSION_SECRET with a
 * purpose label so the session secret's other uses stay separate. No key on
 * the box: no token, and the page offers no share link rather than an
 * unsigned one.
 */

"use strict";

const crypto = require("crypto");

/** A shared result stays viewable this long after the scan ran (one definition, shared with the page). */
const { SHARE_MAX_AGE_MS } = require("./share-retention");

function shareKey() {
  const material = process.env.GATETEST_SHARE_SIGNING_KEY || process.env.SESSION_SECRET || "";
  if (!material) return null;
  return Buffer.from(crypto.hkdfSync("sha256", material, "gatetest-share", "playground-share-v1", 32));
}

const b64url = (buf) => Buffer.from(buf).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const fromB64url = (s) => Buffer.from(String(s).replace(/-/g, "+").replace(/_/g, "/"), "base64");

/** Sign a result object. Returns the token, or null when no key is configured. */
function signShare(result, key = shareKey()) {
  if (!key) return null;
  const body = b64url(JSON.stringify(result));
  const mac = crypto.createHmac("sha256", key).update(body).digest();
  return `${body}.${b64url(mac)}`;
}

/**
 * Verify a token. Returns { result } when the signature holds and the scan is
 * within SHARE_MAX_AGE_MS, or { error } saying which check failed.
 */
function verifyShare(token, { key = shareKey(), now = Date.now(), maxAgeMs = SHARE_MAX_AGE_MS } = {}) {
  if (!key) return { error: "unsigned" };
  if (typeof token !== "string" || token.length > 200000) return { error: "invalid" };
  const dot = token.lastIndexOf(".");
  if (dot <= 0) return { error: "invalid" };
  const body = token.slice(0, dot);
  const given = fromB64url(token.slice(dot + 1));
  const expected = crypto.createHmac("sha256", key).update(body).digest();
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return { error: "invalid" };
  let result;
  try { result = JSON.parse(fromB64url(body).toString("utf8")); } catch { return { error: "invalid" }; }
  const at = Date.parse(result && result.scannedAt);
  if (!Number.isFinite(at) || now - at > maxAgeMs) return { error: "expired" };
  return { result };
}

module.exports = { signShare, verifyShare, SHARE_MAX_AGE_MS };
