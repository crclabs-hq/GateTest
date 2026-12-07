#!/usr/bin/env node
'use strict';
/**
 * Corpus recall + precision floor ratchet CLI (GT-F.132).
 *
 * Runs GateTest's real language modules over reliability-corpus/language-recall/
 * and pairs them with published floors and real-world precision ceilings from
 * reliability-corpus/{language-recall,nodegoat-planted,real-world}.json.
 *
 * Usage:
 *   node scripts/corpus-recall-check.js
 *   node scripts/corpus-recall-check.js --json
 *   node scripts/corpus-recall-check.js --nodegoat-report <findings.json>
 *   node scripts/corpus-recall-check.js --malware-cases <cases.json> --malware-detections <detections.json>
 *   node scripts/corpus-recall-check.js --strict-all
 */

const fs = require('fs');
const path = require('path');
const { measureLanguageRecall } = require('../src/core/reliability/language-recall');
const {
  loadCorpusRecallSpec,
  collectNodegoatObservations,
  evaluateModuleRecall,
  formatRecallTable,
  formatPrecisionRecallSummary,
} = require('../src/core/corpus-recall');
const {
  verifyArchivedMalwareInertness,
  evaluatePlantedMalwareFloor,
} = require('../src/core/corpus-growth-verifier');

const REAL_WORLD_MANIFEST = path.resolve(__dirname, '..', 'reliability-corpus', 'real-world.json');

function parseNumFlag(name, raw) {
  const n = Number(raw);
  if (!Number.isFinite(n)) throw new Error(`${name} must be a finite number, got ${JSON.stringify(raw)}`);
  return n;
}

function parseArgs(argv) {
  const opts = {
    json: false,
    strictAll: false,
    nodegoatReport: null,
    malwareCases: null,
    malwareDetections: null,
    minMalwareRecall: undefined,
    minMalwareCases: undefined,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--json') opts.json = true;
    else if (arg === '--strict-all') opts.strictAll = true;
    else if (arg === '--nodegoat-report' && argv[i + 1]) { opts.nodegoatReport = argv[++i]; }
    else if (arg.startsWith('--nodegoat-report=')) { opts.nodegoatReport = arg.slice(18); }
    else if (arg === '--malware-cases' && argv[i + 1]) { opts.malwareCases = argv[++i]; }
    else if (arg.startsWith('--malware-cases=')) { opts.malwareCases = arg.slice(16); }
    else if (arg === '--malware-detections' && argv[i + 1]) { opts.malwareDetections = argv[++i]; }
    else if (arg.startsWith('--malware-detections=')) { opts.malwareDetections = arg.slice(21); }
    else if (arg === '--min-malware-recall' && argv[i + 1]) { opts.minMalwareRecall = parseNumFlag('--min-malware-recall', argv[++i]); }
    else if (arg.startsWith('--min-malware-recall=')) { opts.minMalwareRecall = parseNumFlag('--min-malware-recall', arg.slice(21)); }
    else if (arg === '--min-malware-cases' && argv[i + 1]) { opts.minMalwareCases = parseNumFlag('--min-malware-cases', argv[++i]); }
    else if (arg.startsWith('--min-malware-cases=')) { opts.minMalwareCases = parseNumFlag('--min-malware-cases', arg.slice(20)); }
    else throw new Error(`unknown argument: ${arg}`);
  }
  return opts;
}

function loadJsonList(source, keys, label) {
  if (Array.isArray(source)) return source;
  if (typeof source !== 'string') return null;
  const doc = JSON.parse(fs.readFileSync(path.resolve(source), 'utf8'));
  if (Array.isArray(doc)) return doc;
  for (const k of keys) if (doc && Array.isArray(doc[k])) return doc[k];
  throw new Error(`unreadable ${label} format: ${source}`);
}

function loadCorpusEntries(manifestOrEntries) {
  if (Array.isArray(manifestOrEntries)) return manifestOrEntries;
  const target = typeof manifestOrEntries === 'string' ? path.resolve(manifestOrEntries) : REAL_WORLD_MANIFEST;
  const doc = JSON.parse(fs.readFileSync(target, 'utf8'));
  return Array.isArray(doc) ? doc : (doc && Array.isArray(doc.repos) ? doc.repos : null);
}

function loadFindingsReport(reportPath) {
  const abs = path.resolve(reportPath);
  const doc = JSON.parse(fs.readFileSync(abs, 'utf8'));
  if (Array.isArray(doc)) return doc;
  if (doc && Array.isArray(doc.findings)) return doc.findings;
  if (doc && Array.isArray(doc.results)) {
    return doc.results.flatMap((r) => (Array.isArray(r.checks) ? r.checks : []));
  }
  throw new Error(`unreadable findings report format: ${reportPath}`);
}

function runCorpusRecallCheck(opts = {}) {
  const spec = loadCorpusRecallSpec();
  const measured = measureLanguageRecall();
  const langObs = {};
  for (const l of measured) {
    langObs[l.language] = {
      module: l.language,
      detected: l.caught,
      planted: l.expected,
      falsePositives: l.falsePositives,
    };
  }
  const languageEvaluation = evaluateModuleRecall(spec.languageFloors, langObs);

  let nodegoatObs = {};
  if (opts.nodegoatReport) {
    const findings = loadFindingsReport(opts.nodegoatReport);
    nodegoatObs = collectNodegoatObservations(spec.plantedVulns, findings);
  }
  const nodegoatEvaluation = evaluateModuleRecall(spec.nodegoatFloors, nodegoatObs);

  const corpusEntries = loadCorpusEntries(opts.corpusEntries);
  const malwareInertness = verifyArchivedMalwareInertness(corpusEntries);
  const malwareCases = loadJsonList(opts.malwareCases, ['cases', 'vulns', 'plantedCases'], 'malware cases');
  const malwareDetections = loadJsonList(opts.malwareDetections, ['detections', 'findings'], 'malware detections');
  const malwareRequested = Boolean(opts.malwareCases || opts.malwareDetections);
  const plantedMalwareFloor = evaluatePlantedMalwareFloor(malwareDetections, malwareCases, {
    ...(opts.minMalwareRecall !== undefined ? { minRecall: opts.minMalwareRecall } : {}),
    ...(opts.minMalwareCases !== undefined ? { minCases: opts.minMalwareCases } : {}),
  });

  const extraFailures = [
    ...malwareInertness.violations.map((v) => `archived-malware-inert: ${v}`),
    ...(plantedMalwareFloor.status === 'BLOCKED' ? plantedMalwareFloor.violations.map((v) => `planted-malware: ${v}`) : []),
  ];

  const combinedEvaluation = {
    passed: languageEvaluation.passed && nodegoatEvaluation.passed && malwareInertness.ok && plantedMalwareFloor.status === 'PASSED',
    hasRegressions: languageEvaluation.hasRegressions || nodegoatEvaluation.hasRegressions || !malwareInertness.ok || plantedMalwareFloor.status === 'BLOCKED',
    rows: [...languageEvaluation.rows, ...nodegoatEvaluation.rows],
    failures: [...languageEvaluation.failures, ...nodegoatEvaluation.failures, ...extraFailures],
    unrunReasons: [
      ...languageEvaluation.unrunReasons,
      ...nodegoatEvaluation.unrunReasons,
      ...(plantedMalwareFloor.status === 'NOT CHECKED' ? plantedMalwareFloor.violations : []),
    ],
  };

  const failed = languageEvaluation.hasRegressions
    || languageEvaluation.totals.notChecked > 0
    || nodegoatEvaluation.hasRegressions
    || !malwareInertness.ok
    || plantedMalwareFloor.status === 'BLOCKED'
    || ((Boolean(opts.strictAll) || malwareRequested) && plantedMalwareFloor.status === 'NOT CHECKED')
    || (Boolean(opts.strictAll) && nodegoatEvaluation.totals.notChecked > 0);

  return {
    ok: !failed,
    languageEvaluation,
    nodegoatEvaluation,
    malwareInertness,
    plantedMalwareFloor,
    combinedEvaluation,
    realWorldSummary: spec.realWorldSummary,
  };
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const result = runCorpusRecallCheck(opts);
  if (opts.json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else {
    process.stdout.write(`${formatRecallTable(result.languageEvaluation)}\n\n`);
    process.stdout.write(`${formatPrecisionRecallSummary(result.combinedEvaluation, result.realWorldSummary)}\n`);
    const pm = result.plantedMalwareFloor;
    if (pm.status === 'PASSED') {
      process.stdout.write(`Planted malware floor: PASSED (${pm.detectedCount}/${pm.totalCases}, ${(pm.recall * 100).toFixed(1)}% >= ${(pm.minRecall * 100).toFixed(1)}%)\n`);
    }
  }
  for (const msg of result.combinedEvaluation.failures) {
    process.stderr.write(`FAIL ${msg}\n`);
  }
  if (!opts.nodegoatReport && !opts.json) {
    process.stderr.write('NOTE nodegoat modules are NOT CHECKED (pass --nodegoat-report <json> to evaluate live NodeGoat findings)\n');
  }
  if (result.plantedMalwareFloor.status === 'NOT CHECKED' && !opts.json) {
    process.stderr.write('NOTE planted malware floor is NOT CHECKED (pass --malware-cases <json> --malware-detections <json>)\n');
  }
  return result.ok ? 0 : 1;
}

if (require.main === module) {
  try {
    process.exitCode = main();
  } catch (err) {
    process.stderr.write(`corpus-recall-check: ${err.message}\n`);
    process.exitCode = 2;
  }
}

module.exports = { parseArgs, runCorpusRecallCheck };
