'use strict';

/**
 * THE serializer every customer-facing scan/module payload passes through (Doctrine #4). A module record leaves
 * the box only as this function builds it:
 *   - a CLOSED list of structured keys (name, status, counts, bands, severity, the redaction markers);
 *   - `details` lines, `skipped`, `crashed` and `notChecked` mapped through the authored mappers
 *     (not-checked-copy.js): an authored sentence or a finding in the customer's own code passes, anything else is
 *     the "could not complete" sentence;
 *   - `findings` rebuilt key by key (rule, severity, message, repo-relative file, line);
 *   - every other key (error, reason, message, hint, cost and token counters, anything added later) is DROPPED.
 * The raw text goes to the operator log through redactForLog. Stored rows pass through it on read, so a row written
 * before this existed is covered too.
 *
 * Pure apart from the log line; no requires beyond the two sibling modules (sync-lib ships them with it).
 */
const { customerDetail, customerReason, isRepoRelativePath } = require('./not-checked-copy');
const { redactForLog } = require('./api-error');

const STATUSES = new Set(['passed', 'failed', 'skipped', 'pending', 'running', 'deferred', 'warning', 'complete']);
const SEVERITIES = new Set(['error', 'warning', 'info', 'critical']);
const NAME = /^[\w.-]{1,100}$/;

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);

/** Log the raw text once, redacted, when the mapped text differs from it. */
function logged(moduleName, key, raw, mapped) {
  if (raw !== mapped) {
    // eslint-disable-next-line no-console
    console.error(`[customer-scan-payload] ${moduleName} ${key} mapped; raw:`, redactForLog(String(raw)));
  }
  return mapped;
}

function bandsOf(b) {
  if (!b || typeof b !== 'object') return undefined;
  const out = {};
  for (const [k, v] of Object.entries(b)) if (/^[a-z]{3,20}$/.test(k) && num(v) !== undefined) out[k] = v;
  return out;
}

function findingOf(f) {
  if (!f || typeof f !== 'object') return null;
  const file = typeof f.file === 'string' && isRepoRelativePath(f.file) ? f.file : null;
  // A finding's message is the rule's own sentence about the customer's code: kept (capped), not mapped.
  const message = typeof f.message === 'string' ? f.message.slice(0, 400) : '';
  return {
    rule: typeof f.rule === 'string' ? f.rule.slice(0, 200) : undefined,
    severity: SEVERITIES.has(f.severity) ? f.severity : 'info',
    message,
    file,
    line: Number.isInteger(f.line) && f.line > 0 ? f.line : null,
  };
}

/**
 * @param {Record<string, unknown>} mod one module record from any emitter
 * @returns {Record<string, unknown>}
 */
function customerModule(mod) {
  const m = mod && typeof mod === 'object' ? mod : {};
  const name = typeof m.name === 'string' && NAME.test(m.name) ? m.name : 'unknown';
  const out = { name };
  if (typeof m.status === 'string' && STATUSES.has(m.status)) out.status = m.status;
  for (const k of ['checks', 'issues', 'duration']) if (num(m[k]) !== undefined) out[k] = m[k];
  const bands = bandsOf(m.bands);
  if (bands) out.bands = bands;
  if (SEVERITIES.has(m.severity)) out.severity = m.severity;
  if (m.redacted === true) out.redacted = true;
  if (typeof m.upgradeHint === 'string') out.upgradeHint = m.upgradeHint.slice(0, 300);
  if (Array.isArray(m.details)) out.details = m.details.slice(0, 200).map((d) => logged(name, 'details', d, customerDetail(d)));
  if (typeof m.skipped === 'string' && m.skipped) out.skipped = logged(name, 'skipped', m.skipped, customerReason(m.skipped, name));
  if (typeof m.crashed === 'string' && m.crashed) out.crashed = logged(name, 'crashed', m.crashed, customerReason(m.crashed, name, 'failed'));
  if (m.notChecked === true) out.notChecked = true;
  else if (typeof m.notChecked === 'string' && m.notChecked) out.notChecked = logged(name, 'notChecked', m.notChecked, customerReason(m.notChecked, name, 'failed'));
  if (Array.isArray(m.findings)) out.findings = m.findings.slice(0, 200).map((f) => findingOf(f)).filter(Boolean);
  return out;
}

/** @param {unknown} list @returns {Array<Record<string, unknown>>} */
function customerModules(list) {
  return Array.isArray(list) ? list.map(customerModule) : [];
}

module.exports = { customerModule, customerModules };
