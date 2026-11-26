/**
 * JUnit XML Reporter - Outputs results in JUnit XML format.
 * Standard format for CI/CD systems: Jenkins, GitHub Actions, GitLab CI, CircleCI.
 */

const fs = require('fs');
const path = require('path');
const { REPORT_SCHEMA_VERSION } = require('../core/report-schema');
const { writableReportDir, REPORT_FILE_NAMES } = require('../core/report-paths');

class JunitReporter {
  constructor(runner, config) {
    this.runner = runner;
    this.config = config;
    this._attach();
  }

  _attach() {
    this.runner.on('suite:end', (summary) => this._onSuiteEnd(summary));
  }

  _onSuiteEnd(summary) {
    // Move 17: one report-location definition (it hardcoded
    // <project>/.gatetest/reports until 2026-10-15).
    const reportDir = writableReportDir(this.config);
    if (!reportDir) return;
    const xml = this._buildXml(summary);
    const outputPath = path.join(reportDir, REPORT_FILE_NAMES.junit);
    fs.writeFileSync(outputPath, xml);
  }

  _buildXml(summary) {
    const lines = [];
    lines.push('<?xml version="1.0" encoding="UTF-8"?>');

    const totalTests = summary.checks.total;
    const failures = summary.checks.errors;
    const warnings = summary.checks.warnings;
    const duration = (summary.duration / 1000).toFixed(3);

    lines.push(`<testsuites name="GateTest" tests="${totalTests}" failures="${failures}" ` +
      `warnings="${warnings}" time="${duration}" timestamp="${summary.timestamp}" ` +
      `schemaVersion="${REPORT_SCHEMA_VERSION}">`);

    for (const moduleResult of summary.results) {
      const modTests = moduleResult.checks.length;
      const modFailures = moduleResult.errors || 0;
      const modDuration = ((moduleResult.duration || 0) / 1000).toFixed(3);

      lines.push(`  <testsuite name="${this._esc(moduleResult.module)}" tests="${modTests}" ` +
        `failures="${modFailures}" time="${modDuration}">`);

      for (const check of moduleResult.checks) {
        const checkDuration = '0.001';
        lines.push(`    <testcase name="${this._esc(check.name)}" ` +
          `classname="gatetest.${this._esc(moduleResult.module)}" time="${checkDuration}">`);

        if (!check.passed && !check.suppressed && !check.suppressReason) {
          const isNoteOrWarn = check.severity === 'warning' || check.severity === 'info';
          if (!isNoteOrWarn) {
            const message = check.message || check.suggestion || 'Check failed';
            const details = [];
            if (check.file) details.push(`File: ${check.file}:${check.line || ''}`);
            if (check.expected !== undefined) details.push(`Expected: ${check.expected}`);
            if (check.actual !== undefined) details.push(`Actual: ${check.actual}`);
            if (check.suggestion) details.push(`Fix: ${check.suggestion}`);

            lines.push(`      <failure message="${this._esc(message)}" type="${this._esc(check.severity || 'error')}">`);
            lines.push(`${this._esc(details.join('\n'))}`);
            lines.push('      </failure>');
          } else {
            lines.push(`      <system-out>${this._esc(check.message || (check.severity === 'info' ? 'Info' : 'Warning'))}</system-out>`);
          }
        }

        lines.push('    </testcase>');
      }

      lines.push('  </testsuite>');
    }

    // Surface crashed/unloaded modules (notCheckedModules) as explicit JUnit <error> cases.
    const crashed = Array.isArray(summary.notCheckedModules) ? summary.notCheckedModules : [];
    const seenResultMods = new Set((summary.results || []).map((r) => r.module));
    const missingCrashed = crashed.filter((c) => c && c.module && !seenResultMods.has(c.module));
    if (missingCrashed.length > 0) {
      lines.push(`  <testsuite name="gatetest.notCheckedModules" tests="${missingCrashed.length}" errors="${missingCrashed.length}" failures="0" time="0.000">`);
      for (const c of missingCrashed) {
        lines.push(`    <testcase name="${this._esc(c.module)}:not-checked" classname="gatetest.${this._esc(c.module)}" time="0.000">`);
        lines.push(`      <error message="${this._esc(c.error || 'Module crashed or failed to load')}" type="not_checked"/>`);
        lines.push('    </testcase>');
      }
      lines.push('  </testsuite>');
    }

    lines.push('</testsuites>');
    return lines.join('\n');
  }

  _esc(str) {
    if (!str) return '';
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&apos;');
  }
}

module.exports = { JunitReporter };
