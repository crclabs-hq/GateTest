'use strict';

/**
 * THE serializer every customer-facing scan/module payload passes through (Doctrine #4). A module record leaves
 * the box only as this function builds it:
 *   - a CLOSED list of structured keys (name, status, counts, bands, severity, the redaction markers);
 *   - `details` lines, `skipped`, `crashed` and `notChecked` mapped through the authored mappers
 *     (not-checked-copy.js): an authored sentence or a finding in the customer's own code passes, anything else is
 *     the "could not complete" sentence;
 *   - `findings` rebuilt key by key (rule, severity, message, repo-relative file, line);
 *   - a `diagnostic` key (raw producer text) is dropped to the operator log; every other key (error, reason, message, hint, cost and token counters, anything added later) is DROPPED.
 * The raw text goes to the operator log through redactForLog. Stored rows pass through it on read, so a row written
 * before this existed is covered too.
 *
 * Pure apart from the log line; no requires beyond the two sibling modules (sync-lib ships them with it).
 */
const { customerDetail, customerReason, isRepoRelativePath, relativiseWorkPaths, leaksInternals, maskTokenUrls } = require('./not-checked-copy');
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

/** The hints redactScanResult writes: an upgrade hint leaves only if it is on this authored list. */
const UPGRADE_HINTS = new Set(["Upgrade to Full Scan to see and fix this module's findings."]);

function findingOf(f, workspaceRoot) {
  if (!f || typeof f !== 'object') return null;
  // A scan work directory in the path is our prefix on the customer's repo-relative path: take it off, keep the finding.
  const rawFile = typeof f.file === 'string' ? relativiseWorkPaths(f.file, workspaceRoot) : '';
  const file = rawFile && isRepoRelativePath(rawFile) ? rawFile : null;
  // A finding's message is the rule's own sentence about the customer's code and passes unchanged: it may name env vars,
  // addresses, localhost, absolute paths and "Error". Only our workspace prefix comes off, token URLs are masked, and a
  // sentence carrying one of OUR internals signatures (box prefixes, Node internal frames, a V8 stack frame) is withheld.
  const rawMessage = typeof f.message === 'string' ? maskTokenUrls(relativiseWorkPaths(f.message, workspaceRoot)).slice(0, 400) : '';
  const message = rawMessage && !leaksInternals(rawMessage) ? rawMessage : 'This finding\'s text could not be shown.';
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
 * @param {string} [workspaceRoot]
 * @returns {Record<string, unknown>}
 */
function customerModule(mod, workspaceRoot) {
  try {
    return buildModule(mod, workspaceRoot);
  } catch (err) {
    // One module's getter or odd value must not take the whole response down: the authored "could not complete" record.
    let name = 'unknown';
    try { name = mod && typeof mod.name === 'string' && NAME.test(mod.name) ? mod.name : 'unknown'; } catch { /* error-ok — an unreadable name is "unknown" */ }
    // eslint-disable-next-line no-console
    console.error(`[customer-scan-payload] ${name} could not be serialized:`, redactForLog(err instanceof Error ? err.message : String(err)));
    const phrase = customerReason('did not complete', name, 'failed');
    return { name, status: 'skipped', checks: 0, issues: 0, skipped: phrase, crashed: phrase };
  }
}

function buildModule(mod, workspaceRoot) {
  const m = mod && typeof mod === 'object' ? mod : {};
  const name = typeof m.name === 'string' && NAME.test(m.name) ? m.name : 'unknown';
  const out = { name };
  if (typeof m.status === 'string' && STATUSES.has(m.status)) out.status = m.status;
  for (const k of ['checks', 'issues', 'duration']) if (num(m[k]) !== undefined) out[k] = m[k];
  const bands = bandsOf(m.bands);
  if (bands) out.bands = bands;
  if (SEVERITIES.has(m.severity)) out.severity = m.severity;
  if (m.redacted === true) out.redacted = true;
  if (typeof m.upgradeHint === 'string' && UPGRADE_HINTS.has(m.upgradeHint)) out.upgradeHint = m.upgradeHint;
  if (Array.isArray(m.details)) out.details = m.details.slice(0, 200).map((d) => { const c = customerDetail(d, workspaceRoot); if (typeof d !== 'string' || leaksInternals(d)) logged(name, 'details', d, c); return c; });
  if (typeof m.skipped === 'string' && m.skipped) out.skipped = logged(name, 'skipped', m.skipped, customerReason(m.skipped, name));
  if (typeof m.crashed === 'string' && m.crashed) out.crashed = logged(name, 'crashed', m.crashed, customerReason(m.crashed, name, 'failed'));
  if (m.notChecked === true) out.notChecked = true;
  else if (typeof m.notChecked === 'string' && m.notChecked) out.notChecked = logged(name, 'notChecked', m.notChecked, customerReason(m.notChecked, name, 'failed'));
  // `diagnostic` is the raw producer text a module keeps beside its authored sentence: it goes to the operator log only.
  if (typeof m.diagnostic === 'string' && m.diagnostic) logged(name, 'diagnostic', m.diagnostic, '');
  if (Array.isArray(m.findings)) out.findings = m.findings.slice(0, 200).map((f) => findingOf(f, workspaceRoot)).filter(Boolean);
  return out;
}

/** @param {unknown} list @param {{ workspaceRoot?: string }} [opts] @returns {Array<Record<string, unknown>>} */
function customerModules(list, opts) {
  const root = opts && typeof opts.workspaceRoot === 'string' ? opts.workspaceRoot : undefined;
  return Array.isArray(list) ? list.map((m) => customerModule(m, root)) : [];
}

module.exports = { customerModule, customerModules };
