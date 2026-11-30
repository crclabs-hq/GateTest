'use strict';
/**
 * Synthetic-value and live-credential judgement shared by secrets.js and security.js. The first
 * block (the three constants and `hasSequentialRun`) moved here unchanged from src/modules/secrets.js
 * (G11: a file over 500 lines must not grow); the rest is the one answer to "is this match a
 * provider-shaped live credential" (a live credential outside a test tree always blocks,
 * rule-standing.js `standingDecision`).
 */
const { liveCredentialKind } = require('./live-credential-format');

const SYNTHETIC_RUN_RE = /(.)\1{5,}|(.{2,4})\2{3,}/;
const KEY_MATERIAL_RE = /[A-Za-z0-9+/=]{48,}/g;
const SEQUENTIAL_RUN = 8;

/** Eight or more characters each one code point after (or before) the last. */
function hasSequentialRun(value, n = SEQUENTIAL_RUN) {
  let up = 1;
  let down = 1;
  for (let i = 1; i < value.length; i += 1) {
    const d = value.charCodeAt(i) - value.charCodeAt(i - 1);
    up = d === 1 ? up + 1 : 1;
    down = d === -1 ? down + 1 : 1;
    if (up >= n || down >= n) return true;
  }
  return false;
}

/** Not a published example and not visibly synthetic (a run of one character, a repeated unit, digits in order). */
function isRealLookingValue(value, published) {
  if (published.has(value)) return false;
  return !SYNTHETIC_RUN_RE.test(value) && !hasSequentialRun(value);
}

/** Key material on the header's own line (after the header) or the next line, whose tail is not a typed run. */
function pemKeyMaterialFollows(lines, i, header) {
  const after = lines[i].slice(lines[i].indexOf(header) + header.length);
  const window = `${after}\n${lines[i + 1] || ''}`;
  return (window.match(KEY_MATERIAL_RE) || []).some((run) => !SYNTHETIC_RUN_RE.test(run.slice(-32)));
}

/**
 * Vendor-shaped and in the provider's live format with its checksum where it has one
 * (live-credential-format.js); a PEM header counts. Never a stand-in value or a test key
 * (`sk_test_` is not a live format). Callers have already asked "could it be live".
 */
function matchIsLiveCredential(type, value, lines, i) {
  return type === 'Private Key' || liveCredentialKind(value, { lines, i }) !== null;
}

/**
 * The `liveCredential` flag security.js puts on a `security:secret` finding outside a test tree.
 * @returns {{liveCredential: true}|{}}
 */
function liveCredentialFlag(isTestFile, patternName, matchedText, published, lines, i) {
  if (isTestFile) return {};
  if (patternName === 'Private Key') return pemKeyMaterialFollows(lines, i, matchedText) ? { liveCredential: true } : {};
  // A name-keyed pattern matches `apiKey = '<value>'`: the format question is about the value alone.
  const value = (/['"]([^'"]+)['"]\s*$/.exec(matchedText) || [null, matchedText])[1];
  const live = isRealLookingValue(value, published) && liveCredentialKind(value, { lines, i }) !== null;
  return live ? { liveCredential: true } : {};
}

module.exports = { isRealLookingValue, pemKeyMaterialFollows, matchIsLiveCredential, liveCredentialFlag };
