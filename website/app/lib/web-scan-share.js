'use strict';

/**
 * The /web and /wp scan permalink — ONE definition of the `?s=` share link.
 *
 * Until 2026-11-22 the link was the result JSON, base64'd and unsigned, and
 * the page rendered whatever it decoded: a hand-made payload showed a fake
 * "100/100 A" for any domain on this site (walk of 2026-11-21). The result is
 * now signed by the server that ran the scan with the SAME signer as the
 * playground link (lib/share-token.js, one definition), and the page renders
 * a link only after POST /api/web/share has verified it. A link that is
 * unsigned, edited, expired or minted for another surface (playground, wp)
 * decodes to null here and the page shows the empty form with a plain notice.
 *
 * Server-only: it signs and verifies with the box's key. No key on the box:
 * no token, and no link is offered rather than an unsigned one.
 */

const { withRef } = require('./attribution');
const { signShare, verifyShare } = require('./share-token');
const { SHARE_MAX_AGE_MS } = require('./share-retention');

const SHARE_EXPIRY_MS = SHARE_MAX_AGE_MS;

/**
 * Longest permalink handed out. The site is served by Node, whose default
 * request-line/header ceiling is 16 KB; a longer link would be refused by our
 * own server when opened.
 */
const MAX_REPORT_URL_LENGTH = 12_000;

/** The result as it is signed: stamped with the surface it was minted for. */
function stamp(result, surface) {
  return { ...result, scannedAt: result.scannedAt || new Date().toISOString(), shareSurface: surface };
}

/** Never a token that would make a link our own server refuses: drop the bulk (fix text, per-check names). */
function trimmed(result) {
  const rest = { ...result };
  delete rest.moduleChecks;
  delete rest.reportUrl;
  delete rest.shareToken;
  if (Array.isArray(rest.findings)) rest.findings = rest.findings.map((f) => ({ ...f, body: '' }));
  return rest;
}

/**
 * @param {Record<string, unknown>} result
 * @param {'web'|'wp'} [surface]
 * @returns {string|null} the signed token, or null when the box has no signing key
 */
function encodeShareData(result, surface = 'web') {
  const full = signShare(stamp(result, surface));
  if (full === null || full.length <= MAX_REPORT_URL_LENGTH - 200) return full;
  return signShare(stamp(trimmed(result), surface));
}

/** @returns {Record<string, unknown>|null} the verified result, or null (unsigned, edited, expired, wrong surface) */
function decodeShareData(token, surface = 'web') {
  const verdict = verifyShare(token);
  if (!verdict.result || verdict.result.shareSurface !== surface) return null;
  return verdict.result;
}

/** The reason a link did not verify, for the plain notice: 'expired' or 'invalid'. */
function shareFailure(token, surface = 'web') {
  const verdict = verifyShare(token);
  if (verdict.result) return verdict.result.shareSurface === surface ? null : 'invalid';
  return verdict.error === 'expired' ? 'expired' : 'invalid';
}

/**
 * Absolute, shareable URL for a scan result, or null when nothing can be signed.
 * @param {Record<string, unknown>} result   the response body, before `reportUrl` is added
 * @param {string} origin                    absolute site origin
 * @param {'web'|'wp'} [surface]
 */
function buildReportUrl(result, origin, surface = 'web') {
  const token = encodeShareData(result, surface);
  // The link names its channel (?ref=share, GT-D.1). `s` stays FIRST.
  return token === null ? null : withRef(`${origin}/${surface}?s=${token}`, 'share');
}

/** The result with its signed `reportUrl` (null when the box cannot sign), built last so it encodes everything else. */
function withShareLink(result, origin, surface = 'web') {
  return { ...result, reportUrl: buildReportUrl(result, origin, surface) };
}

module.exports = { withShareLink, SHARE_EXPIRY_MS, MAX_REPORT_URL_LENGTH, encodeShareData, decodeShareData, shareFailure, buildReportUrl };
