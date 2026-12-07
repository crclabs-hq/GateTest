'use strict';

/**
 * GT-D.13: Azure DevOps Pull Request Status reporter.
 * Writes a three-state-honest Azure DevOps PR status JSON payload using
 * src/core/ci-adapter-reports.js and writableReportDir.
 */

const fs = require('fs');
const path = require('path');
const { formatAzureDevOpsPrStatus, fromRunnerSummary } = require('../core/ci-adapter-reports');
const { writableReportDir, REPORT_FILE_NAMES } = require('../core/report-paths');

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

module.exports = { AzureDevOpsReporter, buildAzureDevOpsPrStatus };
