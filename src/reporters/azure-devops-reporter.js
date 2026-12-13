'use strict';

/**
 * GT-D.13: Azure DevOps Pull Request Status & Azure Pipelines logging command
 * reporter. Emits three-state-honest PR status payloads and VSO-escaped
 * ##vso[...] logging commands using src/core/ci-adapter-reports.js.
 */

const fs = require('fs');
const path = require('path');
const {
  formatAzureDevOpsPrStatus,
  fromRunnerSummary,
  normalizeScanSummary,
  redactSecrets,
} = require('../core/ci-adapter-reports');
const { redactText } = require('../core/redact');
const { writableReportDir, REPORT_FILE_NAMES } = require('../core/report-paths');

const VALID_COMPLETE_RESULTS = new Set(['Succeeded', 'SucceededWithIssues', 'Failed']);
const DEFAULT_MAX_VSO_ISSUES = 200;
const VSO_SEVERITY_RANK = { CRITICAL: 0, HIGH: 1, MEDIUM: 2, LOW: 3 };

function redactLinePreservingBreaks(value) {
  const raw = String(value == null ? '' : value);
  if (!raw) return '';
  const multiLineRedacted = redactText(raw);
  return multiLineRedacted
    .split(/(\r\n|\r|\n)/)
    .map((part) => (part === '\r\n' || part === '\r' || part === '\n' ? part : redactSecrets(part)))
    .join('');
}

function escapeVsoData(value) {
  return String(value == null ? '' : value)
    .replace(/\0/g, '')
    .replace(/%/g, '%AZP25')
    .replace(/\r/g, '%0D')
    .replace(/\n/g, '%0A')
    .replace(/\]/g, '%5D');
}

function escapeVsoProperty(value) {
  return escapeVsoData(value).replace(/;/g, '%3B');
}

function escapeVsoMessage(value) {
  return escapeVsoData(redactLinePreservingBreaks(value));
}

function findingSeverityBucket(item) {
  const raw = String(item && item.severity || '').trim().toLowerCase();
  if (raw === 'critical' || raw === 'blocker' || raw === 'fatal') return 'CRITICAL';
  if (raw === 'high' || raw === 'error') return 'HIGH';
  if (raw === 'medium' || raw === 'moderate' || raw === 'major' || raw === 'warning' || raw === 'warn') return 'MEDIUM';
  if (raw === 'low' || raw === 'minor' || raw === 'info' || raw === 'note') return 'LOW';
  return item && item.blocking === true ? 'HIGH' : 'LOW';
}

function isBlockingItem(item) {
  if (typeof item.blocking === 'boolean') return item.blocking;
  const sev = findingSeverityBucket(item);
  return sev === 'CRITICAL' || sev === 'HIGH';
}

function sortFindingsForVso(rawFindings) {
  if (!Array.isArray(rawFindings)) return [];
  return rawFindings
    .filter((item) => item && typeof item === 'object' && !Array.isArray(item))
    .slice()
    .sort((a, b) => {
      const blockDiff = Number(isBlockingItem(b)) - Number(isBlockingItem(a));
      if (blockDiff !== 0) return blockDiff;
      const sevDiff = VSO_SEVERITY_RANK[findingSeverityBucket(a)] - VSO_SEVERITY_RANK[findingSeverityBucket(b)];
      if (sevDiff !== 0) return sevDiff;
      const fileA = String(a.file || a.filePath || a.path || '');
      const fileB = String(b.file || b.filePath || b.path || '');
      if (fileA !== fileB) return fileA.localeCompare(fileB);
      const lineDiff = (Number(a.line || a.startLine) || 1) - (Number(b.line || b.startLine) || 1);
      if (lineDiff !== 0) return lineDiff;
      const ruleA = String(a.ruleId || a.rule || a.module || '');
      const ruleB = String(b.ruleId || b.rule || b.module || '');
      if (ruleA !== ruleB) return ruleA.localeCompare(ruleB);
      return String(a.message || '').localeCompare(String(b.message || ''));
    });
}

function formatAzureDevOpsLogIssue(finding) {
  const item = finding && typeof finding === 'object' ? finding : {};
  const sev = findingSeverityBucket(item);
  const isError = item.blocking === true || sev === 'CRITICAL' || sev === 'HIGH';
  const type = isError ? 'error' : 'warning';
  const props = [`type=${type}`];
  const rawFile = item.file || item.filePath || item.path || '';
  const file = String(rawFile).replace(/\\/g, '/').replace(/^\.\//, '');
  if (file && file.trim() && file.trim() !== 'unknown') {
    props.push(`sourcepath=${escapeVsoProperty(file)}`);
    const rawLine = Number(item.line || item.startLine);
    const line = Number.isFinite(rawLine) && rawLine >= 1 ? Math.trunc(rawLine) : 1;
    props.push(`linenumber=${line}`);
  }
  const ruleId = String(item.ruleId || item.rule || item.module || '').trim();
  if (ruleId) props.push(`code=${escapeVsoProperty(ruleId)}`);
  const msgSource = item.message || item.description || item.title || ruleId || 'GateTest finding';
  return `##vso[task.logissue ${props.join(';')};]${escapeVsoMessage(msgSource)}`;
}

function formatAzureDevOpsArtifactUpload(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const filePath = String(opts.filePath || '').trim();
  if (!filePath) throw new Error('formatAzureDevOpsArtifactUpload requires a non-empty filePath');
  const containerFolder = String(opts.containerFolder || 'gatetest').trim() || 'gatetest';
  const artifactName = String(opts.artifactName || 'CodeAnalysisLogs').trim() || 'CodeAnalysisLogs';
  return `##vso[artifact.upload containerfolder=${escapeVsoProperty(containerFolder)};artifactname=${escapeVsoProperty(artifactName)};]${escapeVsoData(filePath)}`;
}

function formatAzureDevOpsComplete(result, message = '') {
  const normalized = VALID_COMPLETE_RESULTS.has(result) ? result : 'Failed';
  return `##vso[task.complete result=${normalized};]${escapeVsoMessage(message)}`;
}

function formatAzureDevOpsLoggingCommands(summary, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const failOnBlocking = opts.failOnBlocking !== false;
  const failOnNotChecked = opts.failOnNotChecked !== false;
  const rawMax = opts.maxIssues == null ? DEFAULT_MAX_VSO_ISSUES : Number(opts.maxIssues);
  const maxIssues = Number.isFinite(rawMax) ? Math.max(0, Math.min(1000, Math.trunc(rawMax))) : DEFAULT_MAX_VSO_ISSUES;
  const scanSummary = fromRunnerSummary(summary, opts);
  const norm = normalizeScanSummary(scanSummary);
  const prStatus = formatAzureDevOpsPrStatus(norm, opts);
  const rawFindings = scanSummary && Array.isArray(scanSummary.findings) ? scanSummary.findings : norm.findings;
  const sortedFindings = sortFindingsForVso(rawFindings);
  const commands = [];

  const shown = sortedFindings.slice(0, maxIssues);
  for (const finding of shown) {
    commands.push(formatAzureDevOpsLogIssue(finding));
  }

  if (norm.gateStatus === 'NOT CHECKED') {
    commands.push(formatAzureDevOpsLogIssue({
      severity: failOnNotChecked ? 'HIGH' : 'MEDIUM',
      blocking: failOnNotChecked,
      ruleId: 'gatetest:not-checked',
      message: prStatus.description,
    }));
  }

  if (typeof opts.sarifPath === 'string' && opts.sarifPath.trim()) {
    commands.push(formatAzureDevOpsArtifactUpload({
      artifactName: opts.artifactName || 'CodeAnalysisLogs',
      containerFolder: opts.containerFolder || 'gatetest',
      filePath: opts.sarifPath,
    }));
  }

  let result = 'Failed';
  let exitCode = 2;
  if (norm.gateStatus === 'PASSED') {
    result = 'Succeeded';
    exitCode = 0;
  } else if (norm.gateStatus === 'BLOCKED') {
    result = failOnBlocking ? 'Failed' : 'SucceededWithIssues';
    exitCode = failOnBlocking ? 1 : 0;
  } else {
    result = failOnNotChecked ? 'Failed' : 'SucceededWithIssues';
    exitCode = failOnNotChecked ? 2 : 0;
  }

  commands.push(formatAzureDevOpsComplete(result, prStatus.description));

  return {
    gateStatus: norm.gateStatus,
    result,
    exitCode,
    commands,
    prStatus,
    truncatedIssues: Math.max(0, sortedFindings.length - shown.length),
  };
}

function buildAzureDevOpsPrStatus(summary, options = {}) {
  const scanSummary = fromRunnerSummary(summary, options);
  return formatAzureDevOpsPrStatus(scanSummary, options);
}

class AzureDevOpsReporter {
  constructor(runner, config, options = {}) {
    this.runner = runner;
    this.config = config;
    this.options = options && typeof options === 'object' ? options : {};
    this.lastPath = null;
    this.lastReport = null;
    runner.on('suite:end', (summary) => this._onSuiteEnd(summary));
  }

  _onSuiteEnd(summary) {
    const dir = writableReportDir(this.config);
    if (!dir) return;
    const payload = buildAzureDevOpsPrStatus(summary, this.options);
    const outPath = path.join(dir, REPORT_FILE_NAMES.azureDevOpsPrStatus);
    fs.writeFileSync(outPath, JSON.stringify(payload, null, 2));
    this.lastPath = outPath;
    this.lastReport = payload;
  }
}

module.exports = {
  AzureDevOpsReporter,
  buildAzureDevOpsPrStatus,
  escapeVsoProperty,
  escapeVsoMessage,
  formatAzureDevOpsLogIssue,
  formatAzureDevOpsArtifactUpload,
  formatAzureDevOpsComplete,
  formatAzureDevOpsLoggingCommands,
};
