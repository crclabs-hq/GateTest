'use strict';

/**
 * Sovereign SARIF 2.1.0 Exporter (`sovereign-sarif.js`).
 *
 * Converts a `runSovereignGate()` report into a strict, deterministic
 * SARIF 2.1.0 document with exact file URIs, 1-based line numbers, rule
 * metadata, and policy-aware severity levels (`error` / `warning` / `note`).
 */

const PKG_VERSION = require('../../package.json').version;

const SARIF_SCHEMA = 'https://json.schemastore.org/sarif-2.1.0.json';
const SARIF_VERSION = '2.1.0';
const TOOL_NAME = 'GateTest Sovereign';
const TOOL_INFO_URI = 'https://gatetest.io';

function normalizeArtifactUri(filePath) {
  return String(filePath || '')
    .replace(/\\/g, '/')
    .replace(/^\.\/+/, '')
    .replace(/^\/+/, '');
}

function toPositiveLine(line) {
  const num = Number(line);
  if (!Number.isFinite(num) || num < 1) return 1;
  return Math.floor(num);
}

function mapFindingLevel(finding) {
  const effect = finding && finding.decision && finding.decision.effect;
  if (effect === 'block' || (finding && finding.standing === 'blocking')) return 'error';
  if (effect === 'warn' || (finding && finding.severity === 'warning')) return 'warning';
  return 'note';
}

function buildRuleDescriptor(finding, level) {
  const ruleId = String(finding.ruleId || finding.rule || 'unknown');
  const prover = finding.prover || 'sovereign-prover';
  const descriptor = {
    id: ruleId,
    shortDescription: {
      text: `GateTest Sovereign ${prover} rule ${ruleId}`,
    },
    defaultConfiguration: {
      level,
    },
    properties: {
      prover,
    },
  };
  if (finding.suggestion) {
    descriptor.help = { text: String(finding.suggestion) };
  }
  return descriptor;
}

function buildSarifResult(finding) {
  const ruleId = String(finding.ruleId || finding.rule || 'unknown');
  const level = mapFindingLevel(finding);
  const uri = normalizeArtifactUri(finding.file || '');
  const startLine = toPositiveLine(finding.line);
  const decision = finding.decision || {};

  const result = {
    ruleId,
    level,
    message: {
      text: String(finding.message || `Policy finding for ${ruleId}`),
    },
    locations: [
      {
        physicalLocation: {
          artifactLocation: { uri },
          region: { startLine },
        },
      },
    ],
    properties: {
      prover: finding.prover || null,
      detailRule: finding.detailRule || null,
      policyEffect: decision.effect || null,
      policyBasis: decision.basis || null,
      precisionLowerBound: typeof decision.lowerBound === 'number' ? decision.lowerBound : null,
    },
  };

  return result;
}

/**
 * Build a SARIF 2.1.0 log object from a `runSovereignGate()` report.
 * @param {object} gateReport
 * @returns {object}
 */
function buildSovereignSarif(gateReport) {
  const report = gateReport && typeof gateReport === 'object' ? gateReport : {};
  const findings = Array.isArray(report.findings) ? report.findings : [];
  const notChecked = Array.isArray(report.notChecked) ? report.notChecked : [];
  // Roll-ups are derived, advisory and have no file: they are run-level data, never a result with a location.
  const rollups = (Array.isArray(report.rollups) ? report.rollups : []).filter((r) => r && typeof r === 'object').map((r) => ({
    ruleId: String(r.ruleId || r.rule || 'unknown'), level: 'note', message: String(r.message || ''),
    derivedFrom: r.derivedFrom || null,
  }));

  const rulesById = new Map();
  const results = [];

  for (const finding of findings) {
    if (!finding || typeof finding !== 'object') continue;
    const ruleId = String(finding.ruleId || finding.rule || 'unknown');
    const level = mapFindingLevel(finding);
    if (!rulesById.has(ruleId)) {
      rulesById.set(ruleId, buildRuleDescriptor(finding, level));
    } else if (level === 'error') {
      rulesById.get(ruleId).defaultConfiguration.level = 'error';
    }
    results.push(buildSarifResult(finding));
  }

  const rules = [...rulesById.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([, descriptor]) => descriptor);

  return {
    $schema: SARIF_SCHEMA,
    version: SARIF_VERSION,
    runs: [
      {
        tool: {
          driver: {
            name: TOOL_NAME,
            version: PKG_VERSION,
            informationUri: TOOL_INFO_URI,
            rules,
          },
        },
        results,
        properties: {
          verdict: report.verdict || 'NOT_CHECKED',
          notCheckedCount: notChecked.length,
          ...(rollups.length > 0 ? { rollups } : {}),
        },
      },
    ],
  };
}

module.exports = {
  SARIF_SCHEMA,
  SARIF_VERSION,
  TOOL_NAME,
  buildSovereignSarif,
};
