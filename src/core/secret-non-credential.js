'use strict';
/**
 * Values an identifier-keyed secret rule must not report: a regex fragment, and a validator's
 * sentence written into an error container. Judged on the value and its container, never a path.
 * Nothing here ever applies to a live-format provider credential (Craig 2026-11-30: it always
 * blocks): `carriesLiveCredential` is checked first by the caller.
 * Split out of src/core/secret-value-shape.js (G11: a file over 500 lines must not grow).
 */

// A sentence a validator shows a person (`Password is required.`), not a credential: three to ten plain
// words, capitalised, ended by sentence punctuation, with a message verb. A passphrase has no full stop,
// and a key-shaped run (letters mixed with digits or base64) or a hyphenated word-run vetoes it.
const MESSAGE_VERB_RE = /\b(?:is|are|must|cannot|can't|does|do|not|required|invalid|incorrect|expired|at least|at most|match|matches)\b/i;
// The container a validator writes into (`errors.password =`, `errors['password'] =`, `errors: { password:`).
const ERROR_CONTAINER_RE = /(?:^|[^\w$])[A-Za-z_$]*[Ee]rrors?\s*(?:\.\s*|\[\s*['"`]?|[:=]\s*\{[^{}]*)$/;
function isValidationMessage(value) {
  const v = String(value).trim().replace(/["'`]+$/, '');
  const words = v.split(/\s+/).filter(Boolean);
  if (words.length < 3 || words.length > 10 || !/^[A-Z]/.test(v) || !/[.!?]$/.test(v)) return false;
  if (!words.every((w) => /^[A-Za-z0-9,.;:!?()']+$/.test(w))) return false;
  if ((v.match(/[A-Za-z0-9+/=_-]{12,}/g) || []).some((r) => /[A-Za-z]/.test(r) && /[0-9+/=]/.test(r))) return false;
  return MESSAGE_VERB_RE.test(v);
}

// A regular-expression fragment captured as a value (`(?<=token:")(.*)(?=")`): a lookaround, a
// capture of `.*`, or a class escape with a quantifier. Real credentials carry none of these.
const REGEX_FRAGMENT_RE = /\(\?(?:<?[=!]|:)|\(\.\*\??\)|\\[dwsbDWSB](?:[*+?]|\{\d)|\[\^?[^\]\s]+\][*+?{]/;
const isRegexFragment = (value) => REGEX_FRAGMENT_RE.test(String(value));

/**
 * Does an identifier-keyed match (`password = "..."`, `token:"..."`) hold a value that is
 * demonstrably not a credential: a regex fragment, or a validator's sentence written into an
 * error container (`errors.password = "Password is required."`)? Judged on the value and the
 * text before the match. A sentence alone in a credential slot stays judged (it may be a passphrase).
 * @param {string} matchText the regex match, identifier through value
 * @param {string} [before] the line text before the match
 * @returns {boolean}
 */
function holdsNonCredentialText(matchText, before = '') {
  const q = /['"`]([\s\S]*)$/.exec(String(matchText));
  if (!q) return false;
  if (isRegexFragment(q[1])) return true;
  return isValidationMessage(q[1]) && ERROR_CONTAINER_RE.test(String(before));
}

/**
 * Does `text` hold a live-format provider credential (any vendor-shaped pattern of the secrets
 * module), also with regex or sentence syntax wrapped around it? Lookaround and group syntax is
 * dropped before the check so `sk_live_(?=...)` is still seen. The pattern table and the
 * vendor-shaped type set are the secrets module's own: no second list.
 * @param {{regex: RegExp, type: string}[]} patterns
 * @param {Set<string>} vendorTypes
 * @param {string} text
 * @returns {boolean}
 */
function carriesLiveCredential(patterns, vendorTypes, text) {
  const flat = String(text).replace(/\(\?[=!:]|\(\?<[=!]|[()]/g, '');
  const hits = (re, t) => { re.lastIndex = 0; const hit = re.test(t); re.lastIndex = 0; return hit; };
  return patterns.some((p) => vendorTypes.has(p.type) && [text, flat].some((t) => hits(p.regex, t)));
}

module.exports = { holdsNonCredentialText, isValidationMessage, carriesLiveCredential };
