'use strict';

/**
 * THE serializer every customer-facing scan/module payload passes through (Doctrine #4): a CLOSED list of structured keys;
 * `details`, `skipped`, `crashed` and `notChecked` mapped through the authored mappers (not-checked-copy.js); `findings`
 * rebuilt key by key (rule, severity, message, repo-relative file, line); every other key (error, reason, message, hint,
 * `diagnostic`, anything added later) dropped, its raw text going to the operator log through redactForLog. Stored rows pass
 * through it on read. Pure apart from the log line.
 */
const { customerDetail, kindOf, customerReason, customerNotChecked, customerCoverageReason, customerRootCause, stripWorkRoot, leaksInternals, customerRuleId, isFindingFilePath } = require('./not-checked-copy');
const { redactForLog } = require('./api-error');
const { customerHostedVerdict, formatHostedVerdict } = require('./hosted-verdict-adapter');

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
    rule: typeof f.rule === 'string' ? customerRuleId(stripWorkRoot(f.rule, workspaceRoot), f.module) : undefined,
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
  if (typeof m.skipped === 'string' && m.skipped) out.skipped = logged(name, 'skipped', m.skipped, customerReason(m.skipped, name, undefined, m.skipReason));
  if (typeof m.crashed === 'string' && m.crashed) out.crashed = logged(name, 'crashed', m.crashed, customerReason(m.crashed, name, 'failed'));
  if (m.notChecked === true) out.notChecked = true;
  else if (typeof m.notChecked === 'string' && m.notChecked) out.notChecked = logged(name, 'notChecked', m.notChecked, customerNotChecked(m));
  if (kindOf(m.skipReason) === m.skipReason) out.skipReason = m.skipReason;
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

/** A whole result for the Merjax callback `details`: findings and counts as they are, every free-text cause as its customer sentence. */
function customerDetails(result) {
  const out = { ...result };
  if (Array.isArray(result.modules)) out.modules = result.modules.map((m) => (m && typeof m === 'object' ? moduleCauses(m) : m));
  if (result.error) out.error = customerReason(String(result.error), undefined, 'failed');
  if (result.notCheckedReason) out.notCheckedReason = customerReason(String(result.notCheckedReason));
  if (result.rootCause) out.rootCause = typeof result.rootCause === 'object' ? customerRootCause(result.rootCause) : customerReason(String(result.rootCause), undefined, 'failed');
  if (result.coverageReason) out.coverageReason = customerCoverageReason(result.coverageReason);
  if (result.hostedVerdict && typeof result.hostedVerdict === 'object') out.hostedVerdict = customerHostedVerdict(result.hostedVerdict);
  if (result.engineMeta && typeof result.engineMeta === 'object' && result.engineMeta.error) out.engineMeta = { ...result.engineMeta, error: customerReason(String(result.engineMeta.error), undefined, 'failed') };
  return out;
}

function moduleCauses(m) {
  const out = { ...m };
  if (typeof m.skipped === 'string') out.skipped = customerReason(m.skipped, m.name, undefined, m.skipReason);
  if (typeof m.notChecked === 'string') out.notChecked = customerNotChecked(m);
  if (typeof m.reason === 'string') out.reason = customerReason(m.reason, m.name, undefined, m.skipReason); else if (m.reason !== undefined) delete out.reason;
  for (const k of ['crashed', 'error']) if (typeof m[k] === 'string') out[k] = customerReason(m[k], m.name, 'failed');
  if (m.skipReason !== undefined && kindOf(m.skipReason) !== m.skipReason) out.skipReason = kindOf(m.skipReason);
  delete out.diagnostic; delete out.notCheckedReasons; delete out.notCheckedKinds;
  return out;
}

module.exports = { customerDetails, customerModule, customerModules, customerFindings, customerHostedVerdict, formatHostedVerdict };
