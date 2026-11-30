'use strict';
/**
 * Does this line hold a live-format credential? The one answer behind the
 * `liveFormatCredential` stamp (rule-standing.js `standingDecision`): the
 * secrets module's vendor-shaped patterns, judged by its own `_couldBeLive`
 * (not a published example, not synthetic, key material behind a PEM header).
 *
 * Two detectors ask it: secrets.js for a tracked dotenv file, and security.js
 * for a line `security:secret` reports. In a suite that holds both modules
 * secrets.js cedes such a line (`_linesSecurityReports`), so without the stamp
 * on the security finding `const stripeKey = '<live key>'` blocked nothing.
 */

let shared = null;

/** @param {{from?: number, to?: number}} [span] only a match overlapping these columns counts (the text the caller reported) */
function lineHoldsLiveFormat(lines, i, span = {}) {
  const from = span.from || 0;
  const to = span.to === undefined ? lines[i].length : span.to;
  const Secrets = require('../modules/secrets'); // loaded on first use: secrets.js imports this file
  if (!shared) shared = new Secrets();
  return shared.patterns.some((p) => Secrets.VENDOR_SHAPED_TYPES.has(p.type)
    && [...lines[i].matchAll(p.regex)].some((m) => m.index < to && m.index + m[0].length > from && shared._couldBeLive(p, m[0], lines, i)));
}

/** The check metadata for a finding on `lines[i]`: stamped outside a test tree only. */
function liveFormatStamp(isTest, lines, i, span) {
  return !isTest && lineHoldsLiveFormat(lines, i, span) ? { liveFormatCredential: true } : {};
}

module.exports = { lineHoldsLiveFormat, liveFormatStamp };
