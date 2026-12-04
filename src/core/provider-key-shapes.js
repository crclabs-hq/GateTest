'use strict';

/**
 * Structural provider key-shape and Shannon-entropy classifier.
 *
 * Pure prefix + length + character-set + Shannon-entropy classification with
 * zero regular expressions. Suppresses elided documentation examples, repeated
 * or sequential filler runs, and low-entropy tokens. Never returns raw tokens.
 */

const MAX_TOKEN_LEN = 512;
const MAX_IDENTICAL_RUN = 6;
const MAX_SEQUENTIAL_RUN = 6;
const MAX_SINGLE_CHAR_RATIO = 0.5;

const CHARSETS = Object.freeze({
  ALNUM: 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789',
  ALNUM_UNDER: 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_',
  URLSAFE: 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-',
  ALNUM_DASH: 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-',
});

const DOC_SLOT_TERMS = Object.freeze([
  'your_key', 'your-key', 'yourkey', 'your_token', 'your-token', 'yourtoken',
  'your_api', 'your-api', 'yourapi', 'your_secret', 'your-secret',
  'key_here', 'key-here', 'token_here', 'token-here',
  'changeme', 'change_me', 'change-me', 'replace_me', 'replace-me', 'replaceme',
  'insert_here', 'insert-here', 'redacted',
]);

const DOC_SHAPE_TERMS = Object.freeze([
  'example', 'dummy', 'sample', 'fakekey', 'fake_key', 'fake-key',
]);

function makeSpec(providerId, prefix, minTotalLen, exactTotalLen, allowedCharset, minEntropyBits) {
  return Object.freeze({ providerId, prefix, minTotalLen, exactTotalLen, allowedCharset, minEntropyBits });
}

const PROVIDER_KEY_SPECS = Object.freeze([
  makeSpec('anthropic', ['sk', 'ant', 'api03', ''].join('-'), 40, null, CHARSETS.URLSAFE, 3.5),
  makeSpec('gitlab-pat', ['glpat', ''].join('-'), 26, null, CHARSETS.URLSAFE, 3.4),
  makeSpec('npm-token', ['npm', ''].join('_'), 40, null, CHARSETS.ALNUM, 3.5),
  makeSpec('github-app', ['ghs', ''].join('_'), 40, null, CHARSETS.ALNUM_UNDER, 3.5),
  makeSpec('github-app', ['ghu', ''].join('_'), 40, null, CHARSETS.ALNUM_UNDER, 3.5),
  makeSpec('github-app', ['ghr', ''].join('_'), 40, null, CHARSETS.ALNUM_UNDER, 3.5),
  makeSpec('stripe-restricted', ['rk', 'live', ''].join('_'), 32, null, CHARSETS.ALNUM, 3.5),
  makeSpec('google-api', ['AI', 'za'].join(''), 39, 39, CHARSETS.URLSAFE, 3.5),
  makeSpec('slack-token', ['xoxb', ''].join('-'), 30, null, CHARSETS.ALNUM_DASH, 3.3),
  makeSpec('slack-token', ['xoxp', ''].join('-'), 30, null, CHARSETS.ALNUM_DASH, 3.3),
  makeSpec('slack-token', ['xoxa', ''].join('-'), 30, null, CHARSETS.ALNUM_DASH, 3.3),
]);

function shannonEntropyBits(str) {
  if (typeof str !== 'string' || str.length === 0) return 0;
  const counts = Object.create(null);
  const len = str.length;
  for (let i = 0; i < len; i += 1) {
    const ch = str[i];
    counts[ch] = (counts[ch] || 0) + 1;
  }
  let entropy = 0;
  const keys = Object.keys(counts);
  for (let i = 0; i < keys.length; i += 1) {
    const p = counts[keys[i]] / len;
    entropy -= p * Math.log2(p);
  }
  return entropy;
}

function redactToken(token, prefix) {
  const body = token.slice(prefix.length);
  if (body.length < 12) return `${prefix}...`;
  return prefix + '...' + body.slice(-3);
}

function matchesCharset(body, allowedCharset) {
  if (body.length === 0) return false;
  for (let i = 0; i < body.length; i += 1) {
    if (allowedCharset.indexOf(body[i]) === -1) return false;
  }
  return true;
}

function isElidedOrTemplated(body) {
  if (body.indexOf('...') !== -1) return true;
  if (body.indexOf('***') !== -1) return true;
  if (body.indexOf('\u2022\u2022\u2022') !== -1) return true;
  const lt = body.indexOf('<');
  if (lt !== -1 && body.indexOf('>', lt + 1) !== -1) return true;
  const open = body.indexOf('{{');
  if (open !== -1 && body.indexOf('}}', open + 2) !== -1) return true;
  return false;
}

function containsAnyTerm(lower, terms) {
  for (let i = 0; i < terms.length; i += 1) {
    if (lower.indexOf(terms[i]) !== -1) return true;
  }
  return false;
}

function hasRepeatedRun(body) {
  const lower = body.toLowerCase();
  const len = lower.length;
  if (len === 0) return false;

  const counts = Object.create(null);
  let maxCount = 0;
  let run = 1;
  for (let i = 0; i < len; i += 1) {
    const ch = lower[i];
    counts[ch] = (counts[ch] || 0) + 1;
    if (counts[ch] > maxCount) maxCount = counts[ch];
    if (i > 0) {
      run = ch === lower[i - 1] ? run + 1 : 1;
      if (run >= MAX_IDENTICAL_RUN) return true;
    }
  }
  if (maxCount / len >= MAX_SINGLE_CHAR_RATIO) return true;

  for (let period = 2; period <= 4; period += 1) {
    const minSpan = Math.max(8, period * 3);
    let span = period;
    for (let i = period; i < len; i += 1) {
      span = lower[i] === lower[i - period] ? span + 1 : period;
      if (span >= minSpan) return true;
    }
  }
  return false;
}

function charGroup(code) {
  if (code >= 48 && code <= 57) return 1;
  if (code >= 97 && code <= 122) return 2;
  return 0;
}

function hasSequentialRun(body) {
  const lower = body.toLowerCase();
  let asc = 1;
  let desc = 1;
  for (let i = 1; i < lower.length; i += 1) {
    const prev = lower.charCodeAt(i - 1);
    const cur = lower.charCodeAt(i);
    const sameGroup = charGroup(prev) !== 0 && charGroup(prev) === charGroup(cur);
    asc = sameGroup && cur === prev + 1 ? asc + 1 : 1;
    desc = sameGroup && cur === prev - 1 ? desc + 1 : 1;
    if (asc >= MAX_SEQUENTIAL_RUN || desc >= MAX_SEQUENTIAL_RUN) return true;
  }
  return false;
}

function findMatchingSpec(token) {
  for (let i = 0; i < PROVIDER_KEY_SPECS.length; i += 1) {
    if (token.startsWith(PROVIDER_KEY_SPECS[i].prefix)) return PROVIDER_KEY_SPECS[i];
  }
  return null;
}

function makeClassification(matched, providerId, redactedPreview, entropyBits, suppressedReason) {
  return { matched, providerId, redactedPreview, entropyBits, suppressedReason };
}

function classifyProviderKeyToken(token) {
  if (typeof token !== 'string' || token.length === 0 || token.length > MAX_TOKEN_LEN) {
    return makeClassification(false, null, null, 0, null);
  }
  const spec = findMatchingSpec(token);
  if (!spec) return makeClassification(false, null, null, 0, null);
  const body = token.slice(spec.prefix.length);
  const entropyBits = shannonEntropyBits(body);
  const preview = redactToken(token, spec.prefix);
  const lower = body.toLowerCase();

  if (isElidedOrTemplated(body)) {
    return makeClassification(false, spec.providerId, preview, entropyBits, 'elided-example');
  }
  if (containsAnyTerm(lower, DOC_SLOT_TERMS)) {
    return makeClassification(false, spec.providerId, preview, entropyBits, 'doc-example');
  }
  const lenOk = spec.exactTotalLen !== null
    ? token.length === spec.exactTotalLen
    : token.length >= spec.minTotalLen;
  if (!lenOk || !matchesCharset(body, spec.allowedCharset)) {
    return makeClassification(false, null, null, 0, null);
  }
  if (containsAnyTerm(lower, DOC_SHAPE_TERMS)) {
    return makeClassification(false, spec.providerId, preview, entropyBits, 'doc-example');
  }
  if (hasRepeatedRun(body)) {
    return makeClassification(false, spec.providerId, preview, entropyBits, 'repeated-pattern');
  }
  if (hasSequentialRun(body)) {
    return makeClassification(false, spec.providerId, preview, entropyBits, 'sequential-pattern');
  }
  if (entropyBits < spec.minEntropyBits) {
    return makeClassification(false, spec.providerId, preview, entropyBits, 'low-entropy');
  }
  return makeClassification(true, spec.providerId, preview, entropyBits, null);
}

function scanTokensForProviderKeys(tokens) {
  if (tokens === null || tokens === undefined || typeof tokens === 'string'
    || typeof tokens[Symbol.iterator] !== 'function') {
    return { status: 'NOT CHECKED', findings: [], suppressedExamplesCount: 0 };
  }
  const findings = [];
  let suppressedExamplesCount = 0;
  let uncheckedCount = 0;
  let index = 0;

  for (const token of tokens) {
    if (typeof token !== 'string') {
      uncheckedCount += 1;
      index += 1;
      continue;
    }
    const res = classifyProviderKeyToken(token);
    if (res.matched) {
      findings.push({
        providerId: res.providerId,
        redactedPreview: res.redactedPreview,
        entropyBits: res.entropyBits,
        index,
      });
    } else if (res.suppressedReason !== null) {
      suppressedExamplesCount += 1;
    }
    index += 1;
  }

  let status = 'PASSED';
  if (findings.length > 0) status = 'BLOCKED';
  else if (uncheckedCount > 0) status = 'NOT CHECKED';
  return { status, findings, suppressedExamplesCount };
}

module.exports = {
  PROVIDER_KEY_SPECS,
  shannonEntropyBits,
  classifyProviderKeyToken,
  scanTokensForProviderKeys,
};
