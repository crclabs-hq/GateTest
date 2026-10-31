'use strict';
/**
 * EAA Reporter — writes the European Accessibility Act evidence pack (`--eaa`):
 * the accessibility module's findings mapped to WCAG 2.1 AA criteria, a DRAFT
 * accessibility statement and an explicit "does not cover" list, under the
 * same provenance + signature as every JSON report, so `gatetest verify-report`
 * verifies it unchanged (Doctrine 4).
 */
const fs = require('fs');
const path = require('path');
const PKG_VERSION = require('../../package.json').version;
const { buildProvenance, signatureFor, packClaimDigests, PACK_KINDS } = require('../core/report-provenance');
const { buildEaaEvidence, buildStatementDraft, NOT_ASSESSED } = require('../core/eaa-evidence');
const { resolveReportDir } = require('../core/report-paths');

const EAA_CLAIM_FIELDS = PACK_KINDS['eaa-evidence'];

/** Pure: the pack body (without provenance) for a run's results. */
function buildEaaPack(results) {
  const accessibility = buildEaaEvidence(results);
  const notChecked = accessibility.status === 'checked' ? accessibility.limitations : [accessibility.reason, ...accessibility.limitations];
  return {
    framework: 'European Accessibility Act (Directive (EU) 2019/882), WCAG 2.1 AA evidence per EN 301 549',
    accessibility,
    statement: buildStatementDraft(accessibility),
    notChecked,
    notAssessed: NOT_ASSESSED,
  };
}

class EaaReporter {
  constructor(runner, config) {
    this.runner = runner;
    this.config = config;
    this.runner.on('suite:end', (summary) => this._onSuiteEnd(summary));
  }

  _onSuiteEnd(summary) {
    const absDir = resolveReportDir(this.config);
    fs.mkdirSync(absDir, { recursive: true });
    const pack = buildEaaPack(summary.results);
    const provenance = buildProvenance(summary, { projectRoot: this.config.projectRoot });
    const report = {
      gatetest: { version: PKG_VERSION, timestamp: summary.timestamp, gateStatus: summary.gateStatus, kind: 'eaa-evidence' },
      ...pack,
      results: summary.results,
      provenance,
    };
    provenance.artifacts = { packClaims: packClaimDigests(report, EAA_CLAIM_FIELDS) };
    const signature = signatureFor(provenance);
    report.signature = signature;
    const stamp = String(summary.timestamp || new Date().toISOString()).replace(/[:.]/g, '-');
    const body = JSON.stringify(report, null, 2);
    const jsonPath = path.join(absDir, `gatetest-eaa-${stamp}.json`);
    fs.writeFileSync(jsonPath, body);
    fs.writeFileSync(path.join(absDir, 'gatetest-eaa-latest.json'), body);
    this.lastPaths = { json: jsonPath };
    if (!this.config._silent) {
      const a = pack.accessibility;
      console.log(`\n  [GateTest] EAA evidence: ${path.relative(this.config.projectRoot, jsonPath)}`);
      console.log(a.status === 'checked'
        ? `  ${a.findings.length} finding(s) mapped to WCAG 2.1 criteria, ${a.criteria.length} A/AA criteria checked${signature.signature ? ' · signed' : ' · unsigned'} · accessibility statement is a DRAFT`
        : `  ACCESSIBILITY NOT CHECKED: ${a.reason}`);
    }
  }
}

module.exports = { EaaReporter, buildEaaPack };
