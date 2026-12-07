'use strict';
/**
 * Packet redactor for the judging harness (ADR-034 section 9 / ADR-030 GT-S.17):
 * every line that leaves the machine passes through here first. Line count is
 * strictly preserved (the packet quotes lines by number), so each line is
 * redacted on its own.
 *
 * Delegates all provider tokens, PEM headers/footers, JWTs, Bearer/Basic auth
 * headers, and URL credentials to the single canonical redactor
 * (`src/core/redact.js`), then applies `src/core/audit-evidence-redactor.js`
 * for PII/evidence scrubbing (emails, private IPs, host paths, query secrets)
 * and `isCredentialShaped` from `src/core/secret-value-shape.js` for unprefixed
 * high-entropy credentials.
 */
const { redactTextWithCount } = require('../../../src/core/redact');
const { redactText: redactAuditEvidence } = require('../../../src/core/audit-evidence-redactor');
const { isCredentialShaped, shannonEntropy, isNameWord } = require('../../../src/core/secret-value-shape');

const LONG_TOKEN_RE = /[A-Za-z0-9+/_=-]{24,}/g;
const PURE_BASE64_SLASH_RE = /^[A-Za-z0-9+]+(?:\/[A-Za-z0-9+]+)+={0,2}$/;
const HEX_SECRET_RE = /^[0-9a-fA-F]{32,}$/;

function isHexSecret(seg) {
  return HEX_SECRET_RE.test(seg) && /[a-fA-F]/.test(seg) && /[0-9]/.test(seg) && shannonEntropy(seg) >= 3.0;
}

function isPronounceableWord(part) {
  return (part.length >= 3 && /[aeiouy]/i.test(part) && !/[^aeiouy]{5}/i.test(part)) || isNameWord(part);
}

function isCleanIdentifierWord(word, inCompound) {
  if (!word) return false;
  if (/^\d{1,8}$/.test(word)) return true;
  if (inCompound && /^[a-z]\d{1,2}[a-z]$/i.test(word)) return true;
  if (/^[a-z]{1,10}\d{1,6}[a-z]?$/i.test(word)) {
    if (!inCompound && /\d[a-z]$/i.test(word)) return false;
    const letters = word.replace(/\d+[a-z]?$/i, '');
    return letters.length <= 4 ? /^[a-z]+$|^[A-Z]+$|^[A-Z][a-z]+$/.test(letters) : isNameWord(letters);
  }
  if (/^[a-z]{1,24}$/.test(word)) return true;
  if (/^[A-Z]{1,16}$/.test(word)) return isNameWord(word) || word.length <= 6;
  if (/^[A-Za-z]{2,40}$/.test(word)) {
    const parts = word.match(/[A-Z]?[a-z]+|[A-Z]+(?=[A-Z][a-z]|$)/g);
    if (!parts || parts.join('') !== word) return false;
    if (parts.length >= 4 && parts.every((p) => p.length <= 2)) return false;
    if (parts.every(isPronounceableWord)) return true;
    const badParts = parts.filter((p) => !isPronounceableWord(p));
    const goodChars = parts.filter(isPronounceableWord).reduce((sum, p) => sum + p.length, 0);
    return badParts.length === 1 && badParts[0].length <= 4 && goodChars * 4 >= word.length * 3 && word.length / parts.length >= 4;
  }
  return false;
}

function isCleanPathSegment(seg) {
  if (!seg) return true;
  if (/[+=]/.test(seg)) return false;
  const hasDelim = /[-_]/.test(seg);
  if (!hasDelim && (isCredentialShaped(seg) || isHexSecret(seg))) return false;
  const parts = seg.split(/[-_]+/).filter(Boolean);
  if (parts.length === 0) return false;
  return parts.every((p) => isCleanIdentifierWord(p, hasDelim && parts.length >= 2));
}

function isSuspiciousMixedCaseSegment(seg) {
  if (seg.length < 10 || /[-_]/.test(seg)) return false;
  if (!/[a-z]/.test(seg) || !/[A-Z]/.test(seg)) return false;
  if (shannonEntropy(seg) < 3.2) return false;
  return !isCleanPathSegment(seg);
}

/**
 * Redact a `LONG_TOKEN_RE` match without wholesale-exempting `/`-containing paths:
 * pure Base64/AWS-style blobs are redacted as one unit, while path/URL matches are
 * inspected segment-by-segment so embedded hex, alphanumeric, or mixed-case secrets
 * are always scrubbed while ordinary file and route paths stay quiet.
 */
function redactLongToken(tok, precededByDot) {
  if (!tok.includes('/')) {
    return (isCredentialShaped(tok) || isHexSecret(tok))
      ? { out: '[REDACTED:SECRET]', count: 1 }
      : { out: tok, count: 0 };
  }
  const segs = tok.split('/');
  const nonEmpty = segs.filter(Boolean);
  const nonPathCount = nonEmpty.filter((s) => !isCleanPathSegment(s)).length;

  if (!precededByDot && PURE_BASE64_SLASH_RE.test(tok) && isCredentialShaped(tok)) {
    if (/[+=]/.test(tok) || (nonPathCount >= 2 && nonPathCount * 2 >= nonEmpty.length)) {
      return { out: '[REDACTED:SECRET]', count: 1 };
    }
  }

  let count = 0;
  const outSegs = segs.map((seg) => {
    if (!seg) return seg;
    if ((isCredentialShaped(seg) || isHexSecret(seg)) && !isCleanPathSegment(seg)) {
      count += 1;
      return '[REDACTED:SECRET]';
    }
    if (isSuspiciousMixedCaseSegment(seg)) {
      count += 1;
      return '[REDACTED:SECRET]';
    }
    return seg;
  });
  return count > 0 ? { out: outSegs.join('/'), count } : { out: tok, count: 0 };
}

/** Redact one line. @returns {{text:string, count:number}} */
function redactLine(line) {
  const canonical = redactTextWithCount(String(line ?? ''));
  let count = canonical.count;
  const audit = redactAuditEvidence(canonical.text, { salt: 'judge-harness' });
  count += audit.redactionCount;
  const text = audit.text.replace(LONG_TOKEN_RE, (tok, offset, full) => {
    const res = redactLongToken(tok, offset > 0 && full[offset - 1] === '.');
    count += res.count;
    return res.out;
  });
  return { text, count };
}

/** Redact a block of text line by line. @returns {{text:string, count:number}} */
function redactBlock(text) {
  let count = 0;
  const lines = String(text ?? '').split('\n').map((l) => {
    const r = redactLine(l);
    count += r.count;
    return r.text;
  });
  return { text: lines.join('\n'), count };
}

module.exports = { redactLine, redactBlock };
