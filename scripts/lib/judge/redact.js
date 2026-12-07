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
const { isCredentialShaped } = require('../../../src/core/secret-value-shape');

const LONG_TOKEN_RE = /[A-Za-z0-9+/_=-]{24,}/g;
const LOWER_PATH_RE = /^\/?[a-z][a-z0-9_-]*(?:\/[a-z0-9_-]+)+$/;

function isLikelyPath(tok) {
  if (!tok.includes('/')) return false;
  return LOWER_PATH_RE.test(tok) || !/[0-9+=]/.test(tok);
}

/** Redact one line. @returns {{text:string, count:number}} */
function redactLine(line) {
  const canonical = redactTextWithCount(String(line ?? ''));
  let count = canonical.count;
  const audit = redactAuditEvidence(canonical.text, { salt: 'judge-harness' });
  count += audit.redactionCount;
  const text = audit.text.replace(LONG_TOKEN_RE, (tok) => {
    if (isLikelyPath(tok) || !isCredentialShaped(tok)) return tok;
    count += 1;
    return '[REDACTED:SECRET]';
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
