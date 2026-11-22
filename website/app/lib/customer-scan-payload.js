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
const { customerDetail, customerReason, stripWorkRoot, leaksInternals, ruleLeaks, isFindingFilePath, RULE_ID } = require('./not-checked-copy');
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

const MAX_LINES = 200;
const HOSTED_TEXT_KEYS = ['title', 'body', 'detail', 'fix', 'category', 'ruleKey', 'verdictSource'];
const MAX_MESSAGE = 4000;
/** The engine's own cap notice: `info: N more finding(s) not shown — ...`. */
const CAP_NOTICE = /^info: (\d{1,6}) more finding\(s\) not shown — re-scan with the CLI for the full list \(gatetest --module [\w-]{1,60} --reporter json\)$/;

/**
 * A finding's rule id: the engine's id as written, unless it is not an id shape or leaks (a box path, a stack-trace
 * line, a runtime-internal name); then the finding keeps its module id as its rule, so it stays useful and attributed.
 */
function customerRule(f, workspaceRoot) {
  const rule = typeof f.rule === 'string' ? stripWorkRoot(f.rule, workspaceRoot) : '';
  if (rule && RULE_ID.test(rule) && !ruleLeaks(rule)) return rule;
  if (typeof f.rule !== 'string') return undefined;
  return typeof f.module === 'string' && NAME.test(f.module) ? f.module : undefined;
}

/**
 * A finding is the customer's content: its message passes unchanged except that the real workspace root comes off and
 * a sentence naming one of OUR two box prefixes is withheld. `file` is kept when it is a relative path (no `..`, no NUL
 * or newline); `rule` only when it has an id shape.
 */
function findingOf(f, workspaceRoot) {
  if (!f || typeof f !== 'object') return null;
  const rawFile = typeof f.file === 'string' ? stripWorkRoot(f.file, workspaceRoot) : '';
  const file = rawFile && isFindingFilePath(rawFile) ? rawFile : null;
  const rawMessage = typeof f.message === 'string' ? stripWorkRoot(f.message, workspaceRoot).slice(0, MAX_MESSAGE) : '';
  const message = rawMessage && !leaksInternals(rawMessage) ? rawMessage : 'This finding\'s text could not be shown.';
  const out = {
    rule: customerRule(f, workspaceRoot),
    severity: SEVERITIES.has(f.severity) ? f.severity : 'info',
    message,
    file,
    line: Number.isInteger(f.line) && f.line > 0 ? f.line : null,
  };
  // A hosted URL-scan finding has no `message` (it has `title` and `body`): do not invent the withheld-text sentence for it.
  if (typeof f.message !== 'string' && typeof f.title === 'string') {
    delete out.message; delete out.file; delete out.line;
    // A hosted URL-scan finding carries its plain-English text instead (text keys capped, box prefixes withheld).
    for (const k of HOSTED_TEXT_KEYS) {
      if (typeof f[k] !== 'string' || !f[k]) continue;
      const t = stripWorkRoot(f[k], workspaceRoot).slice(0, 2000);
      if (!leaksInternals(t)) out[k] = t;
    }
  }
  if (typeof f.module === 'string' && NAME.test(f.module)) out.module = f.module;
  return out;
}

/** A hosted result's own list of findings (top-level `findings`, `topFindings`), through the same per-finding mapper. */
function customerFindings(list, opts) {
  const root = opts && opts.workspaceRoot;
  return Array.isArray(list) ? list.slice(0, MAX_LINES).map((f) => findingOf(f, root)).filter(Boolean) : [];
}

/**
 * The detail lines, capped at 200 with the true count kept: when the list is cut (or already carries the engine's
 * "N more not shown" notice) the LAST line is an authored notice with the existing count plus what was cut.
 */
function detailLines(name, details, workspaceRoot) {
  let list = details.slice();
  let more = 0;
  const last = list[list.length - 1];
  const notice = typeof last === 'string' ? CAP_NOTICE.exec(last) : null;
  if (notice) { more = Number(notice[1]); list = list.slice(0, -1); }
  if (list.length > MAX_LINES - 1 && (list.length > MAX_LINES || notice)) { more += list.length - (MAX_LINES - 1); list = list.slice(0, MAX_LINES - 1); }
  const out = list.map((d) => { const c = customerDetail(d, workspaceRoot); if (typeof d !== 'string' || leaksInternals(d)) logged(name, 'details', d, c); return c; });
  if (more > 0) out.push(`info: ${more} more finding(s) not shown — re-scan with the CLI for the full list (gatetest --module ${name} --reporter json)`);
  return out;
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
  if (Array.isArray(m.details)) out.details = detailLines(name, m.details, workspaceRoot);
  if (typeof m.skipped === 'string' && m.skipped) out.skipped = logged(name, 'skipped', m.skipped, customerReason(m.skipped, name));
  if (typeof m.crashed === 'string' && m.crashed) out.crashed = logged(name, 'crashed', m.crashed, customerReason(m.crashed, name, 'failed'));
  if (m.notChecked === true) out.notChecked = true;
  else if (typeof m.notChecked === 'string' && m.notChecked) out.notChecked = logged(name, 'notChecked', m.notChecked, customerReason(m.notChecked, name, 'failed'));
  // `diagnostic` is the raw producer text a module keeps beside its authored sentence: it goes to the operator log only.
  if (typeof m.diagnostic === 'string' && m.diagnostic) logged(name, 'diagnostic', m.diagnostic, '');
  if (Array.isArray(m.findings)) {
    out.findings = customerFindings(m.findings, { workspaceRoot });
    // The findings list is capped too: say how many were cut, never cut silently.
    if (m.findings.length > MAX_LINES) out.findingsNotShown = m.findings.length - MAX_LINES;
  }
  return out;
}

/** @param {unknown} list @param {{ workspaceRoot?: string }} [opts] @returns {Array<Record<string, unknown>>} */
function customerModules(list, opts) {
  const root = opts && typeof opts.workspaceRoot === 'string' ? opts.workspaceRoot : undefined;
  return Array.isArray(list) ? list.map((m) => customerModule(m, root)) : [];
}

module.exports = { customerModule, customerModules, customerFindings };
