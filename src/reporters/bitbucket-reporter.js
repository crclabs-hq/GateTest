'use strict';

/**
 * GT-D.13: Bitbucket Code Insights reporter.
 * Writes a three-state-honest Bitbucket Code Insights report + annotations
 * JSON document using src/core/ci-adapter-reports.js and writableReportDir.
 */

const fs = require('fs');
const path = require('path');
const { formatBitbucketCodeInsights, fromRunnerSummary } = require('../core/ci-adapter-reports');
const { writableReportDir, REPORT_FILE_NAMES } = require('../core/report-paths');

function buildBitbucketCodeInsights(summary, options = {}) {
  const scanSummary = fromRunnerSummary(summary, options);
  return formatBitbucketCodeInsights(scanSummary, options);
}

class BitbucketReporter {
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
    const payload = buildBitbucketCodeInsights(summary, this.options);
    const outPath = path.join(dir, REPORT_FILE_NAMES.bitbucketCodeInsights);
    fs.writeFileSync(outPath, JSON.stringify(payload, null, 2));
    this.lastPath = outPath;
    this.lastReport = payload;
  }
}

module.exports = { BitbucketReporter, buildBitbucketCodeInsights };
