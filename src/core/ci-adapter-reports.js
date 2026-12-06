'use strict';

/**
 * GT-D.13: Vendor-neutral, three-state-honest CI/SCM report adapters for
 * Bitbucket Code Insights, Azure DevOps PR Status, and pre-commit hooks.
 * PASSED is emitted ONLY when gateStatus === 'PASSED', blockingCount === 0,
 * unparsedFiles === 0, and notCheckedCount === 0.
 */

const crypto = require('crypto');
const { isBlockingFinding } = require('./confidence');

const MAX_BB_ANNOTATIONS = 1000;
const DEFAULT_BB_ANNOTATIONS = 100;
const MAX_BB_TEXT = 450;
const MAX_AZ_DESC = 256;
const MAX_PC_LINES = 50;
const MAX_PC_MSG = 180;

const SEVERITY_RANK = { CRITICAL: 0, HIGH: 1, MEDIUM: 2, LOW: 3 };
const BB_ANNOTATION_TYPE = { CRITICAL: 'VULNERABILITY', HIGH: 'VULNERABILITY', MEDIUM: 'BUG', LOW: 'CODE_SMELL' };

function redactSecrets(input) {
  let text = String(input == null ? '' : input).replace(/[\r\n\t]+/g, ' ').trim();
  if (!text) return '';
  text = text.replace(/-----BEGIN [A-Z0-9 ]{3,32}-----[\s\S]*?-----END [A-Z0-9 ]{3,32}-----/g, '[REDACTED_PEM]');
  text = text.replace(/([a-z][a-z0-9+.-]*:\/\/)([^/\s:@]+):([^/\s@]+)@/gi, '$1[REDACTED]@');
  text = text.replace(/\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 [REDACTED]');
  text = text.replace(
    /\b(password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|auth[_-]?token|client[_-]?secret)\s*([:=])\s*(['"]?)[^\s'",;)}\]]{4,}\3/gi,
    '$1$2[REDACTED]',
  );
  return text.replace(
    /\b(?:gh[pousr]_[A-Za-z0-9]{16,}|glpat-[A-Za-z0-9_-]{10,}|npm_[A-Za-z0-9]{20,}|xox[abprs]-[A-Za-z0-9-]{10,}|AIza[A-Za-z0-9_-]{20,}|hf_[A-Za-z0-9]{20,}|(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{10,}|sk-[A-Za-z0-9_-]{16,}|AKIA[0-9A-Z]{16})\b/g,
    '[REDACTED]',
  );
}

function truncateText(text, maxLen) {
  const clean = String(text || '').trim();
  if (clean.length <= maxLen) return clean;
  return maxLen <= 3 ? clean.slice(0, maxLen) : `${clean.slice(0, maxLen - 3).trimEnd()}...`;
}

function sanitizeUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return null;
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    parsed.username = '';
    parsed.password = '';
    return parsed.toString();
  } catch (_err) {
    return null;
  }
}

function parseCount(value) {
  if (value == null) return { valid: true, count: null };
  if (Array.isArray(value)) return { valid: true, count: value.length };
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0 && Math.floor(value) === value) {
    return { valid: true, count: value };
  }
  return { valid: false, count: 0 };
}

function normalizeSeverity(finding) {
  const raw = String(finding && finding.severity || '').trim().toLowerCase();
  if (raw === 'critical' || raw === 'blocker' || raw === 'fatal') return 'CRITICAL';
  if (raw === 'high' || raw === 'error') return 'HIGH';
  if (raw === 'medium' || raw === 'moderate' || raw === 'major' || raw === 'warning' || raw === 'warn') return 'MEDIUM';
  if (raw === 'low' || raw === 'minor' || raw === 'info' || raw === 'note') return 'LOW';
  return finding && finding.blocking ? 'HIGH' : 'LOW';
}

function normalizeFindings(rawFindings) {
  if (!Array.isArray(rawFindings)) return [];
  const items = [];
  for (const f of rawFindings) {
    if (!f || typeof f !== 'object') continue;
    const severity = normalizeSeverity(f);
    const file = String(f.file || f.filePath || f.path || '').trim().replace(/\\/g, '/').replace(/^\.\//, '') || 'unknown';
    const rawLine = Number(f.line || f.startLine);
    const line = Number.isFinite(rawLine) && rawLine >= 1 ? Math.trunc(rawLine) : 1;
    const ruleId = String(f.ruleId || f.rule || f.module || f.name || 'gatetest').trim();
    const message = redactSecrets(f.message || f.description || f.title || f.name || ruleId) || ruleId;
    const blocking = typeof f.blocking === 'boolean' ? f.blocking : (severity === 'CRITICAL' || severity === 'HIGH');
    items.push({ severity, file, line, ruleId, message, blocking });
  }
  return items.sort((a, b) => (
    SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity]
    || a.file.localeCompare(b.file) || a.line - b.line
    || a.ruleId.localeCompare(b.ruleId) || a.message.localeCompare(b.message)
  ));
}

function normalizeScanSummary(scanSummary) {
  if (!scanSummary || typeof scanSummary !== 'object' || Array.isArray(scanSummary)) {
    return {
      gateStatus: 'NOT CHECKED', blockingCount: 0, warningCount: 0, notCheckedCount: 1,
      unparsedFiles: 0, findings: [], reportUrl: null, reason: 'Missing or invalid scan summary',
    };
  }
  const findings = normalizeFindings(scanSummary.findings);
  const blockP = parseCount(scanSummary.blockingCount);
  const warnP = parseCount(scanSummary.warningCount);
  const ncP = parseCount(scanSummary.notCheckedCount);
  const unpP = parseCount(scanSummary.unparsedFiles);
  const invalidMetrics = !blockP.valid || !warnP.valid || !ncP.valid || !unpP.valid;
  const blockingCount = blockP.count !== null ? blockP.count : findings.filter((f) => f.blocking).length;
  const warningCount = warnP.count !== null ? warnP.count : findings.filter((f) => !f.blocking).length;
  const notCheckedCount = ncP.count !== null ? ncP.count : 0;
  const unparsedFiles = unpP.count !== null ? unpP.count : 0;
  const rawStatus = String(scanSummary.gateStatus || '').trim().toUpperCase().replace(/_/g, ' ');

  let gateStatus = 'NOT CHECKED';
  let reason = '';
  if (rawStatus === 'BLOCKED' || rawStatus === 'FAILED' || blockingCount > 0) {
    gateStatus = 'BLOCKED';
  } else if (invalidMetrics || rawStatus !== 'PASSED' || unparsedFiles > 0 || notCheckedCount > 0) {
    if (invalidMetrics) reason = 'invalid count fields in scan summary';
    else if (rawStatus && rawStatus !== 'PASSED' && rawStatus !== 'NOT CHECKED') reason = `unrecognized gateStatus "${rawStatus}"`;
  } else {
    gateStatus = 'PASSED';
  }
  return {
    gateStatus, blockingCount, warningCount, notCheckedCount, unparsedFiles,
    findings, reportUrl: sanitizeUrl(scanSummary.reportUrl), reason,
  };
}

function buildStatusDetails(norm) {
  if (norm.gateStatus === 'PASSED') {
    return `GateTest PASSED: 0 blocking findings, ${norm.warningCount} warning(s), 0 unparsed files.`;
  }
  if (norm.gateStatus === 'BLOCKED') {
    const extra = norm.unparsedFiles > 0 || norm.notCheckedCount > 0
      ? `, ${norm.unparsedFiles} unparsed file(s), ${norm.notCheckedCount} not checked` : '';
    return `GateTest BLOCKED: ${norm.blockingCount} blocking finding(s), ${norm.warningCount} warning(s)${extra}.`;
  }
  const parts = [];
  if (norm.unparsedFiles > 0) parts.push(`${norm.unparsedFiles} unparsed file(s)`);
  if (norm.notCheckedCount > 0) parts.push(`${norm.notCheckedCount} check(s) not checked`);
  if (norm.reason) parts.push(norm.reason);
  return `GateTest NOT CHECKED: scan incomplete (${parts.length ? parts.join(', ') : 'incomplete scan'}).`;
}

function annotationId(reportId, finding, index) {
  const key = `${finding.file}|${finding.line}|${finding.ruleId}|${finding.severity}|${index}`;
  return `${reportId}-${crypto.createHash('sha256').update(key).digest('hex').slice(0, 12)}`;
}

function formatBitbucketCodeInsights(scanSummary, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const reportId = String(opts.reportId || 'gatetest-gate').trim() || 'gatetest-gate';
  const rawMax = opts.maxAnnotations == null ? DEFAULT_BB_ANNOTATIONS : Number(opts.maxAnnotations);
  const maxAnnotations = Number.isFinite(rawMax)
    ? Math.max(0, Math.min(MAX_BB_ANNOTATIONS, Math.trunc(rawMax))) : DEFAULT_BB_ANNOTATIONS;
  const norm = normalizeScanSummary(scanSummary);
  const result = norm.gateStatus === 'PASSED' ? 'PASSED' : (norm.gateStatus === 'BLOCKED' ? 'FAILED' : 'PENDING');
  const report = {
    external_id: reportId,
    title: 'GateTest Security & Quality Gate',
    details: truncateText(redactSecrets(buildStatusDetails(norm)), MAX_BB_TEXT),
    report_type: 'SECURITY',
    reporter: 'GateTest',
    result,
    ...(norm.reportUrl ? { link: norm.reportUrl } : {}),
    data: [
      { title: 'Gate Status', type: 'TEXT', value: norm.gateStatus },
      { title: 'Blocking Findings', type: 'NUMBER', value: norm.blockingCount },
      { title: 'Warnings', type: 'NUMBER', value: norm.warningCount },
      { title: 'Not Checked', type: 'NUMBER', value: norm.notCheckedCount },
      { title: 'Unparsed Files', type: 'NUMBER', value: norm.unparsedFiles },
    ],
  };
  const annotations = norm.findings.slice(0, maxAnnotations).map((f, idx) => ({
    external_id: annotationId(reportId, f, idx),
    annotation_type: BB_ANNOTATION_TYPE[f.severity],
    summary: truncateText(`[${f.ruleId}] ${f.message}`, MAX_BB_TEXT),
    severity: f.severity,
    path: f.file,
    line: f.line,
    ...(norm.reportUrl ? { link: norm.reportUrl } : {}),
  }));
  return {
    reportId, gateStatus: norm.gateStatus, result, report, annotations,
    truncatedAnnotations: Math.max(0, norm.findings.length - annotations.length),
  };
}

function formatAzureDevOpsPrStatus(scanSummary, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const contextName = String(opts.contextName || 'gatetest').trim() || 'gatetest';
  const contextGenre = String(opts.contextGenre || 'security-gate').trim() || 'security-gate';
  const norm = normalizeScanSummary(scanSummary);
  const state = norm.gateStatus === 'PASSED' ? 'succeeded' : (norm.gateStatus === 'BLOCKED' ? 'failed' : 'error');
  return {
    state,
    description: truncateText(redactSecrets(buildStatusDetails(norm)), MAX_AZ_DESC),
    context: { name: contextName, genre: contextGenre },
    ...(norm.reportUrl ? { targetUrl: norm.reportUrl } : {}),
    gateStatus: norm.gateStatus,
    counts: {
      blocking: norm.blockingCount, warnings: norm.warningCount,
      notChecked: norm.notCheckedCount, unparsedFiles: norm.unparsedFiles,
    },
  };
}

function formatPreCommitHookVerdict(scanSummary, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const failOnNotChecked = opts.failOnNotChecked !== false;
  const norm = normalizeScanSummary(scanSummary);
  const exitCode = norm.gateStatus === 'BLOCKED' ? 1
    : (norm.gateStatus === 'NOT CHECKED' ? (failOnNotChecked ? 2 : 0) : 0);
  const lines = [buildStatusDetails(norm)];
  if (norm.gateStatus === 'NOT CHECKED' && !failOnNotChecked) {
    lines.push('Advisory mode (failOnNotChecked=false): NOT CHECKED scan allowed with exitCode 0.');
  }
  const shown = norm.findings.slice(0, MAX_PC_LINES);
  for (const f of shown) {
    lines.push(`[${f.severity}] ${f.file}:${f.line} (${f.ruleId}): ${truncateText(f.message, MAX_PC_MSG)}`);
  }
  if (norm.findings.length > shown.length) lines.push(`... and ${norm.findings.length - shown.length} more finding(s).`);
  if (norm.reportUrl) lines.push(`Report: ${norm.reportUrl}`);
  return {
    gateStatus: norm.gateStatus, exitCode, shouldBlock: exitCode !== 0, failOnNotChecked,
    counts: {
      blocking: norm.blockingCount, warnings: norm.warningCount,
      notChecked: norm.notCheckedCount, unparsedFiles: norm.unparsedFiles,
    },
    lines, summary: lines.join('\n'),
  };
}

function fromRunnerSummary(summary, options = {}) {
  if (!summary || typeof summary !== 'object' || Array.isArray(summary)) return null;
  const opts = options && typeof options === 'object' ? options : {};
  const reportUrl = opts.reportUrl !== undefined ? opts.reportUrl : summary.reportUrl;
  if (!Array.isArray(summary.results)) {
    return reportUrl !== undefined ? { ...summary, reportUrl } : summary;
  }
  const meta = summary.summary && typeof summary.summary === 'object' ? summary.summary : summary;
  const threshold = meta.confidenceThreshold;
  const modelVerdictsBlock = meta.modelVerdictsBlock === true;
  const findings = [];
  let notCheckedChecks = 0;
  let unparsedChecks = 0;
  for (const modResult of summary.results) {
    const modName = modResult && modResult.module ? String(modResult.module) : 'gatetest';
    for (const c of (modResult && Array.isArray(modResult.checks) ? modResult.checks : [])) {
      if (!c || typeof c !== 'object') continue;
      if (c.notChecked === true) { notCheckedChecks += 1; continue; }
      if (c.unparsed === true || (!c.passed && /unparsed|parse-error|parser_unavailable/i.test(String(c.name || '')))) {
        unparsedChecks += 1;
      }
      if (c.passed || c.suppressed || c.suppressReason || c.severity === 'info') continue;
      const blocking = c.severity === 'error' && !c.overriddenBy && isBlockingFinding(c, threshold, modelVerdictsBlock);
      const rawName = String(c.name || modName);
      const ruleId = rawName.startsWith(`${modName}:`) ? rawName : `${modName}:${rawName}`;
      findings.push({
        ruleId,
        severity: blocking ? 'high' : (c.severity === 'warning' ? 'medium' : 'low'),
        file: c.file || c.filePath || '',
        line: c.line || 1,
        message: c.message || c.suggestion || rawName,
        blocking,
      });
    }
  }
  const blockingFromFindings = findings.filter((f) => f.blocking).length;
  const blockingFromChecks = meta.checks && typeof meta.checks.blockingErrors === 'number' ? meta.checks.blockingErrors : 0;
  const blockingCount = Math.max(blockingFromFindings, blockingFromChecks);
  const warningCount = findings.filter((f) => !f.blocking).length;
  const listLen = (v) => (Array.isArray(v) ? v.length : 0);
  const notCheckedCount = listLen(summary.notCheckedModules) + listLen(meta.skippedNotChecked)
    + listLen(meta.notChecked) + notCheckedChecks
    + (meta.nothingChecked === true || Boolean(meta.interrupted) || meta.budgetLimited === true ? 1 : 0);
  const explicitUnparsed = Array.isArray(meta.unparsedFiles)
    ? meta.unparsedFiles.length
    : (typeof meta.unparsedFiles === 'number' && Number.isFinite(meta.unparsedFiles) ? meta.unparsedFiles : 0);
  const unparsedFiles = explicitUnparsed + unparsedChecks;
  const rawGate = String(summary.gateStatus || (summary.gatetest && summary.gatetest.gateStatus) || '').trim().toUpperCase();
  const gateStatus = rawGate === 'PARTIAL' ? 'NOT CHECKED' : rawGate;
  return {
    gateStatus,
    blockingCount,
    warningCount,
    notCheckedCount,
    unparsedFiles,
    findings,
    ...(reportUrl ? { reportUrl } : {}),
  };
}

module.exports = {
  formatBitbucketCodeInsights,
  formatAzureDevOpsPrStatus,
  formatPreCommitHookVerdict,
  fromRunnerSummary,
  normalizeScanSummary,
  redactSecrets,
};
