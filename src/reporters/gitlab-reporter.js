'use strict';
/**
 * GitLab reporters: Code Quality JSON (Code Climate subset) and the SAST
 * report (gl-sast-report.json, schema 15.x). GitLab's own Code Quality CI
 * template is deprecated (17.3, removal 19.0), so the CI/CD Catalog component
 * (templates/gatetest.yml) declares these files under `artifacts: reports:`
 * and the merge request widget shows the findings.
 *
 * One definition, imported (Doctrine 4): which findings ride and how severity
 * is read follows the SARIF reporter (errors and warnings, not info, not
 * suppressed; an error the gate does not block on drops a level); a finding's
 * identity is the baseline fingerprint (module::name-without-line::file);
 * "security-class" is the SARIF reporter's MODULE_SECURITY_META (modules
 * tagged `security`), the same table that gives GitHub its security-severity.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const PKG = require('../../package.json');
const { siteUrl } = require('../core/site-url');
const { fingerprint } = require('../core/baseline');
const { isBlockingFinding } = require('../core/confidence');
const { writableReportDir, REPORT_FILE_NAMES } = require('../core/report-paths');
const { MODULE_SECURITY_META, bandedSecuritySeverity } = require('./sarif-reporter');

const SAST_SCHEMA_VERSION = '15.1.4';

function sha(s) { return crypto.createHash('sha256').update(s).digest('hex'); }

function isSecurityModule(moduleName) {
  const meta = MODULE_SECURITY_META[moduleName];
  return Boolean(meta && meta.securitySeverity && Array.isArray(meta.tags) && meta.tags.includes('security'));
}

/**
 * The failed, unsuppressed, non-info checks with their effective level and a
 * per-identity occurrence number (so two findings of one rule in one file keep
 * distinct fingerprints that survive a line moving).
 */
function collect(summary, projectRoot) {
  const threshold = summary && summary.confidenceThreshold;
  const modelVerdictsBlock = Boolean(summary && summary.modelVerdictsBlock === true);
  const seen = new Map();
  const out = [];
  for (const r of (summary && summary.results) || []) {
    for (const c of r.checks || []) {
      if (!c || c.passed || c.suppressed || c.suppressReason || c.severity === 'info') continue;
      const blocking = c.severity === 'error' && !c.overriddenBy && isBlockingFinding(c, threshold, modelVerdictsBlock);
      const file = String(c.file || c.filePath || '').replace(/\\/g, '/');
      const base = fingerprint(r.module, c.name, file, projectRoot);
      const n = (seen.get(base) || 0) + 1;
      seen.set(base, n);
      out.push({
        module: r.module,
        check: c,
        blocking,
        level: blocking ? 'error' : 'warning',
        file: file || null,
        line: file ? (parseInt(c.line, 10) || 1) : 1,
        fingerprint: sha(`${base}#${n}`),
      });
    }
  }
  return out;
}

/** GitLab Code Quality report: an array (empty when clean). */
function buildCodeQuality(summary, opts = {}) {
  const root = opts.projectRoot || process.cwd();
  return collect(summary, root).map((f) => ({
    description: f.check.message || f.check.suggestion || f.check.name,
    check_name: `gatetest/${f.module}`,
    fingerprint: f.fingerprint,
    severity: f.blocking ? 'critical' : (f.check.severity === 'error' ? 'major' : 'minor'),
    location: { path: f.file || 'package.json', lines: { begin: f.line } },
  }));
}

function sastSeverity(score) {
  const n = Number(score);
  if (n >= 9) return 'Critical';
  if (n >= 7) return 'High';
  if (n >= 4) return 'Medium';
  return 'Low';
}

function gitlabTime(ms) { return new Date(ms).toISOString().replace(/\.\d+Z$/, ''); }

/** GitLab SAST report (schema 15.x): security-class findings only. */
function buildSast(summary, opts = {}) {
  const root = opts.projectRoot || process.cwd();
  const end = opts.endTime || Date.now();
  const dur = Number(summary && summary.duration) || 0;
  const analyzer = { id: 'gatetest', name: 'GateTest', vendor: { name: 'GateTest' }, version: PKG.version, url: siteUrl() };
  const vulnerabilities = collect(summary, root)
    .filter((f) => isSecurityModule(f.module))
    .map((f) => {
      const meta = MODULE_SECURITY_META[f.module];
      const identifiers = [{ type: 'gatetest_rule', name: `gatetest/${f.module}`, value: f.module }];
      if (meta.cwe) {
        const num = meta.cwe.replace('CWE-', '');
        identifiers.unshift({ type: 'cwe', name: meta.cwe, value: num, url: `https://cwe.mitre.org/data/definitions/${num}.html` });
      }
      return {
        id: f.fingerprint,
        name: f.check.name,
        description: f.check.message || f.check.suggestion || f.check.name,
        severity: sastSeverity(bandedSecuritySeverity(meta.securitySeverity, f.level)),
        ...(f.check.suggestion ? { solution: f.check.suggestion } : {}),
        location: { file: f.file || 'package.json', start_line: f.line },
        identifiers,
      };
    });
  const scanIncomplete = Boolean(
    summary && (
      (Array.isArray(summary.notCheckedModules) && summary.notCheckedModules.length > 0) ||
      summary.nothingChecked === true ||
      summary.interrupted ||
      summary.gateStatus === 'NOT_CHECKED' ||
      summary.gateStatus === 'PARTIAL' ||
      summary.budgetLimited === true
    ),
  );
  return {
    version: SAST_SCHEMA_VERSION,
    vulnerabilities,
    scan: {
      analyzer,
      scanner: analyzer,
      type: 'sast',
      start_time: gitlabTime(end - dur),
      end_time: gitlabTime(end),
      status: scanIncomplete ? 'failure' : 'success',
    },
  };
}

class GitlabReporter {
  constructor(runner, config) {
    this.runner = runner;
    this.config = config;
    runner.on('suite:end', (summary) => this._onSuiteEnd(summary));
  }

  _onSuiteEnd(summary) {
    const dir = writableReportDir(this.config);
    if (!dir) return;
    const opts = { projectRoot: this.config.projectRoot };
    fs.writeFileSync(path.join(dir, REPORT_FILE_NAMES.gitlabCodeQuality), JSON.stringify(buildCodeQuality(summary, opts), null, 2));
    fs.writeFileSync(path.join(dir, REPORT_FILE_NAMES.gitlabSast), JSON.stringify(buildSast(summary, opts), null, 2));
  }
}

module.exports = { GitlabReporter, buildCodeQuality, buildSast, isSecurityModule, SAST_SCHEMA_VERSION };
