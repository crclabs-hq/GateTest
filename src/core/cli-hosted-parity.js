'use strict';

/**
 * CLI vs. Hosted Finding Identity Parity (GT-F.133 / research B6).
 *
 * Compares finding identities across local CLI and hosted GateTest scans.
 * Findings from HOSTED_UNSAFE_MODULES (CLI-only) and hosted `:not-checked`
 * info notices are recorded explicitly in `notCheckedInHosted` (three-state
 * honesty), while any divergence on shared checks fails parity.
 */

const path = require('node:path');
const { ruleIdentity } = require('./rule-identity');
const { HOSTED_UNSAFE_MODULES } = require('./hosted-mode');
const { repoRelative, toPosix } = require('./repo-path');

const SEVERITY_RANK = Object.freeze({ error: 0, warning: 1, info: 2 });

function severityRank(sev) {
  return Object.prototype.hasOwnProperty.call(SEVERITY_RANK, sev) ? SEVERITY_RANK[sev] : 2;
}

function normalizeFile(rawFile, projectRoot) {
  if (!rawFile || typeof rawFile !== 'string') return '';
  const trimmed = rawFile.trim();
  if (!trimmed) return '';
  if (projectRoot && path.isAbsolute(trimmed)) {
    return repoRelative(projectRoot, trimmed).replace(/^\.\//, '');
  }
  return toPosix(trimmed).replace(/^\.\//, '');
}

function extractRawFile(item) {
  if (!item || typeof item !== 'object') return '';
  if (typeof item.file === 'string' && item.file) return item.file;
  if (typeof item.filePath === 'string' && item.filePath) return item.filePath;
  if (item.details && !Array.isArray(item.details) && typeof item.details.file === 'string') return item.details.file;
  return '';
}

function extractLine(item) {
  if (!item || typeof item !== 'object') return 0;
  const raw = item.line != null ? item.line : (item.details && !Array.isArray(item.details) ? item.details.line : 0);
  const num = Number(raw);
  return Number.isFinite(num) && num > 0 ? Math.trunc(num) : 0;
}

function extractRuleId(item, mod, rawFile, normFile) {
  let candidate = '';
  if (typeof item.ruleId === 'string' && item.ruleId) candidate = item.ruleId;
  else if (typeof item.rule === 'string' && item.rule) candidate = item.rule;
  else if (typeof item.name === 'string' && item.name) candidate = item.name;
  else if (typeof item.id === 'string' && item.id) {
    const prefix = mod ? `${mod}:` : '';
    candidate = prefix && item.id.startsWith(prefix) ? item.id.slice(prefix.length) : item.id;
  }
  let id = ruleIdentity({ name: candidate, file: rawFile });
  if (normFile && normFile !== rawFile) id = ruleIdentity({ name: id, file: normFile });
  return id || 'unknown';
}

function collectRawItems(report) {
  if (!report) return [];
  if (Array.isArray(report)) return report;
  if (Array.isArray(report.findings)) return report.findings;
  if (!Array.isArray(report.results)) return [];
  const items = [];
  for (const modResult of report.results) {
    if (!modResult || typeof modResult !== 'object') continue;
    const mod = modResult.module || modResult.name || 'unknown';
    for (const check of modResult.checks || []) {
      if (!check || check.passed || check.suppressed) continue;
      items.push({ ...check, module: check.module || mod });
    }
  }
  return items;
}

function isHostedNotCheckedNotice(finding) {
  return Boolean(finding && finding.severity === 'info' && !finding.blocking && finding.ruleId.endsWith(':not-checked'));
}

/**
 * Normalize a CLI or hosted report into sorted, unique finding identities:
 * `{ key, ruleId, module, file, line, severity, blocking }`.
 */
function normalizeFindingsForParity(report, options = {}) {
  const { projectRoot, excludeModules } = options || {};
  const excluded = new Set(excludeModules || []);
  const byKey = new Map();

  for (const item of collectRawItems(report)) {
    if (!item || typeof item !== 'object' || item.passed || item.suppressed) continue;
    const mod = String(item.module || 'unknown');
    if (excluded.has(mod)) continue;
    const rawFile = extractRawFile(item);
    const file = normalizeFile(rawFile, projectRoot);
    const line = extractLine(item);
    const ruleId = extractRuleId(item, mod, rawFile, file);
    const sevRaw = String(item.severity || 'error').toLowerCase();
    const severity = Object.prototype.hasOwnProperty.call(SEVERITY_RANK, sevRaw) ? sevRaw : 'info';
    const blocking = Boolean(item.blocking);
    const key = `${mod}|${ruleId}|${file}|${line}`;
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, { key, ruleId, module: mod, file, line, severity, blocking });
    } else {
      existing.blocking = existing.blocking || blocking;
      if (severityRank(severity) < severityRank(existing.severity)) existing.severity = severity;
    }
  }

  return [...byKey.values()].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}

/**
 * Compare finding identities between a local CLI report and a hosted report.
 * Findings from `hostedUnsafeModules` or hosted `:not-checked` info notices
 * are recorded in `notCheckedInHosted`; any divergence on shared checks fails.
 */
function compareCliAndHosted(cliReport, hostedReport, options = {}) {
  const { projectRoot, hostedUnsafeModules = HOSTED_UNSAFE_MODULES } = options || {};
  const unsafeSet = new Set(hostedUnsafeModules || HOSTED_UNSAFE_MODULES);
  const cliFindings = normalizeFindingsForParity(cliReport, { projectRoot });
  const hostedFindings = normalizeFindingsForParity(hostedReport, { projectRoot });

  const cliByKey = new Map(cliFindings.map((f) => [f.key, f]));
  const hostedByKey = new Map(hostedFindings.map((f) => [f.key, f]));
  const hostedNotCheckedPrefixes = hostedFindings
    .filter((f) => !cliByKey.has(f.key) && isHostedNotCheckedNotice(f))
    .map((f) => ({ module: f.module, prefix: f.ruleId.slice(0, -':not-checked'.length) }));

  const matched = [];
  const onlyInCli = [];
  const onlyInHosted = [];
  const notCheckedInHosted = [];

  for (const finding of cliFindings) {
    const coveredByNotice = hostedNotCheckedPrefixes.find(
      (p) => p.module === finding.module && (finding.ruleId === p.prefix || finding.ruleId.startsWith(`${p.prefix}:`)),
    );
    if (hostedByKey.has(finding.key)) {
      matched.push(finding);
    } else if (unsafeSet.has(finding.module)) {
      notCheckedInHosted.push({
        ...finding,
        status: 'NOT CHECKED',
        reason: `module '${finding.module}' is in HOSTED_UNSAFE_MODULES and never executes in hosted scans`,
      });
    } else if (coveredByNotice) {
      notCheckedInHosted.push({
        ...finding,
        status: 'NOT CHECKED',
        reason: `sub-check '${coveredByNotice.prefix}' was reported as NOT CHECKED in hosted scan`,
      });
    } else {
      onlyInCli.push(finding);
    }
  }

  for (const finding of hostedFindings) {
    if (cliByKey.has(finding.key)) continue;
    if (isHostedNotCheckedNotice(finding)) {
      notCheckedInHosted.push({
        ...finding,
        status: 'NOT CHECKED',
        reason: 'hosted scan reported this sub-check as NOT CHECKED',
      });
    } else {
      onlyInHosted.push(finding);
    }
  }

  return { matched, onlyInCli, onlyInHosted, notCheckedInHosted, passed: onlyInCli.length === 0 && onlyInHosted.length === 0 };
}

module.exports = { normalizeFindingsForParity, compareCliAndHosted, HOSTED_UNSAFE_MODULES };
