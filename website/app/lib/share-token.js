/**
 * Signed playground share links.
 *
 * Until 2026-10-04 a shared result was the result JSON itself, base64'd into
 * `/playground?s=` and rendered as-is: anyone could hand-edit it into a
 * gatetest.io page showing "Grade A, 0 issues" for any repository (or an F
 * for someone else's). The result is now signed by the server that ran the
 * scan, and a link is rendered only after the server has verified it.
 *
 * Token: `<body>.<base64url(HMAC-SHA256 of body)>`. A body is either
 * `z<base64url(deflate(JSON))>` (current: the result trimmed to what the shared
 * view renders, lib/share-view.js, then compressed; under 2,000 characters) or
 * the bare `<base64url(JSON)>` of the whole result (links minted before
 * 2026-11-22, which stay valid until their 48 hours run out). A JSON body
 * starts with `e`, so the `z` marker is unambiguous. The HMAC key is
 * derived with HKDF from GATETEST_SHARE_SIGNING_KEY, or SESSION_SECRET with a
 * purpose label so the session secret's other uses stay separate. No key on
 * the box: no token, and the page offers no share link rather than an
 * unsigned one.
 */

"use strict";

const crypto = require("crypto");
const zlib = require("zlib");
const { trimForShare, TRIM_LADDER, SHARE_TOKEN_BUDGET } = require("./share-view");

/** A shared result stays viewable this long after the scan ran (one definition, shared with the page). */
const { SHARE_MAX_AGE_MS } = require("./share-retention");

function shareKey() {
  const material = process.env.GATETEST_SHARE_SIGNING_KEY || process.env.SESSION_SECRET || "";
  if (!material) return null;
  return Buffer.from(crypto.hkdfSync("sha256", material, "gatetest-share", "playground-share-v1", 32));
}

const b64url = (buf) => Buffer.from(buf).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const fromB64url = (s) => Buffer.from(String(s).replace(/-/g, "+").replace(/_/g, "/"), "base64");

const MAX_INFLATED_BYTES = 1024 * 1024;
const MAX_TOKEN_CHARS = 200000;

const encodeBody = (obj) => "z" + b64url(zlib.deflateRawSync(JSON.stringify(obj), { level: 9 }));

/**
 * Sign a result object. The result is trimmed to the shared view and
 * compressed; when it still does not fit SHARE_TOKEN_BUDGET the trim goes
 * further (lib/share-view.js TRIM_LADDER). Returns the token, or null when no
 * key is configured.
 */
function signShare(result, key = shareKey()) {
  if (!key) return null;
  let body = "";
  // The ladder ends in rungs whose size is bounded whatever the result holds, so
  // the loop always finds a fit; the last rung is taken even if it somehow did not.
  for (const rung of TRIM_LADDER) {
    body = encodeBody(trimForShare(result, rung));
    if (body.length + 44 <= SHARE_TOKEN_BUDGET) break;
  }
  const mac = crypto.createHmac("sha256", key).update(body).digest();
  return `${body}.${b64url(mac)}`;
}

/** Decode a verified body: the compressed form, or a legacy bare-JSON one. */
function decodeBody(body) {
  const raw = body.startsWith("z")
    ? zlib.inflateRawSync(fromB64url(body.slice(1)), { maxOutputLength: MAX_INFLATED_BYTES })
    : fromB64url(body);
  return JSON.parse(raw.toString("utf8"));
}

/**
 * Verify a token. Returns { result } when the signature holds and the scan is
 * within SHARE_MAX_AGE_MS, or { error } saying which check failed.
 */
function verifyShare(token, { key = shareKey(), now = Date.now(), maxAgeMs = SHARE_MAX_AGE_MS } = {}) {
  if (!key) return { error: "unsigned" };
  if (typeof token !== "string" || token.length > MAX_TOKEN_CHARS) return { error: "invalid" };
  const dot = token.lastIndexOf(".");
  if (dot <= 0) return { error: "invalid" };
  const body = token.slice(0, dot);
  const given = fromB64url(token.slice(dot + 1));
  const expected = crypto.createHmac("sha256", key).update(body).digest();
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return { error: "invalid" };
  let result;
  try { result = decodeBody(body); } catch { return { error: "invalid" }; }
  const at = Date.parse(result && result.scannedAt);
  if (!Number.isFinite(at) || now - at > maxAgeMs) return { error: "expired" };
  return { result };
}

module.exports = { signShare, verifyShare, SHARE_MAX_AGE_MS, SHARE_TOKEN_BUDGET };
