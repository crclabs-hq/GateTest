'use strict';
/**
 * Packet redactor for the judging harness (ADR-034 section 9): every line that
 * leaves the machine passes through here first. Line count is preserved (the
 * packet quotes lines by number), so each line is redacted on its own.
 * Reuses the audit redactor (e-mail, bearer, URL credentials, private IPs, host
 * paths) and the credential-shape test the secrets scanner uses; adds the
 * well-known provider token prefixes and PEM header lines.
 */
const { redactText } = require('../../../src/core/audit-evidence-redactor');
const { isCredentialShaped } = require('../../../src/core/secret-value-shape');

const TOKEN_PREFIX_RE = /\b(?:sk-ant-[A-Za-z0-9_-]{8,}|sk-[A-Za-z0-9]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[abprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,}|glpat-[A-Za-z0-9_-]{15,}|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,})/g;
const PEM_LINE_RE = /-----(?:BEGIN|END) [A-Z0-9 -]{0,40}PRIVATE\s+KEY-----/g;
const LONG_TOKEN_RE = /[A-Za-z0-9+/_=-]{24,}/g;

/** Redact one line. @returns {{text:string, count:number}} */
function redactLine(line) {
  let count = 0;
  const hit = () => { count += 1; return '[REDACTED:SECRET]'; };
  let out = String(line ?? '').replace(PEM_LINE_RE, hit).replace(TOKEN_PREFIX_RE, hit);
  out = out.replace(LONG_TOKEN_RE, (tok) => (isCredentialShaped(tok) ? hit() : tok));
  const r = redactText(out, { salt: 'judge-harness' });
  return { text: r.text, count: count + r.redactionCount };
}

/** Redact a block of text line by line. */
function redactBlock(text) {
  let count = 0;
  const lines = String(text ?? '').split('\n').map((l) => { const r = redactLine(l); count += r.count; return r.text; });
  return { text: lines.join('\n'), count };
}

module.exports = { redactLine, redactBlock };
