'use strict';
/**
 * CRA Reporter — writes the EU Cyber Resilience Act evidence pack (`--cra`):
 * a CycloneDX 1.5 SBOM plus an explicit statement of what it does not cover,
 * wrapped in the same provenance + signature as every JSON report, so
 * `gatetest verify-report` verifies it unchanged (Doctrine 4).
 */
const fs = require('fs');
const path = require('path');
const PKG_VERSION = require('../../package.json').version;
const { buildProvenance, signatureFor, packClaimDigests, PACK_KINDS } = require('../core/report-provenance');
const { buildCycloneDx } = require('../core/sbom-cyclonedx');
const { buildCraVulnerabilityHandlingLog } = require('../core/compliance-evidence');
const { writableReportDir } = require('../core/report-paths');

const CRA_CLAIM_FIELDS = PACK_KINDS['cra-evidence'];

const NOT_ASSESSED = Object.freeze([
  'Conformity with the EU Cyber Resilience Act is NOT certified or assessed by this pack; it is supporting evidence only.',
  'Vulnerability-handling process obligations (coordinated disclosure, security updates, reporting duties) are not assessed.',
  'Known-vulnerability data is not included: no offline vulnerability source is used and no network service is called.',
  'Root-level supported lockfiles (npm, yarn, pnpm, bun, poetry, uv, requirements.txt, Cargo, Go, Ruby, Composer) are parsed; unsupported lockfiles are listed under notChecked.',
]);

/** Pure: the pack body (without provenance) for a project root. */
function buildCraPack(projectRoot, { timestamp, vulnerabilityLog } = {}) {
  const sbom = buildCycloneDx(projectRoot, { timestamp, version: PKG_VERSION });
  const vulnerabilityHandlingLog = buildCraVulnerabilityHandlingLog(projectRoot, vulnerabilityLog || {});
  return {
    framework: 'EU Cyber Resilience Act (Regulation (EU) 2024/2847), SBOM and vulnerability-handling evidence',
    sbom: { status: sbom.status, reason: sbom.reason || null, parsedLockfiles: sbom.parsed, document: sbom.bom },
    vulnerabilityHandlingLog,
    notChecked: sbom.notChecked,
    notAssessed: NOT_ASSESSED,
  };
}

class CraReporter {
  constructor(runner, config) {
    this.runner = runner;
    this.config = config;
    this.runner.on('suite:end', (summary) => this._onSuiteEnd(summary));
  }

  _onSuiteEnd(summary) {
    const absDir = writableReportDir(this.config);
    if (!absDir) return;
    const vulnerabilityLog = this.config && typeof this.config.get === 'function' ? this.config.get('cra.vulnerabilityHandlingLog') : undefined;
    const pack = buildCraPack(this.config.projectRoot, { timestamp: summary.timestamp, vulnerabilityLog });
    const provenance = buildProvenance(summary, { projectRoot: this.config.projectRoot });
    const report = {
      gatetest: { version: PKG_VERSION, timestamp: summary.timestamp, gateStatus: summary.gateStatus, kind: 'cra-evidence' },
      ...pack,
      results: summary.results,
      provenance,
    };
    // Every claim-carrying field rides inside the signed provenance; verifyReport checks each.
    provenance.artifacts = { packClaims: packClaimDigests(report, CRA_CLAIM_FIELDS) };
    const signature = signatureFor(provenance);
    report.signature = signature;
    const stamp = String(summary.timestamp || new Date().toISOString()).replace(/[:.]/g, '-');
    const body = JSON.stringify(report, null, 2);
    const jsonPath = path.join(absDir, `gatetest-cra-${stamp}.json`);
    fs.writeFileSync(jsonPath, body);
    fs.writeFileSync(path.join(absDir, 'gatetest-cra-latest.json'), body);
    this.lastPaths = { json: jsonPath };
    if (!this.config._silent) {
      const n = pack.sbom.document ? pack.sbom.document.components.length : 0;
      console.log(`\n  [GateTest] CRA evidence: ${path.relative(this.config.projectRoot, jsonPath)}`);
      console.log(pack.sbom.status === 'generated'
        ? `  CycloneDX SBOM: ${n} components${signature && signature.signature ? ' · signed' : ' · unsigned'}`
        : `  SBOM NOT CHECKED: ${pack.sbom.reason}`);
      for (const u of pack.notChecked) console.log(`  not checked: ${u.file} (${u.ecosystem})`);
    }
  }
}

module.exports = { CraReporter, buildCraPack, NOT_ASSESSED };
