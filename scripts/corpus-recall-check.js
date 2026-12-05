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

function parseArgs(argv) {
  const opts = { json: false, strictAll: false, nodegoatReport: null };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--json') opts.json = true;
    else if (arg === '--strict-all') opts.strictAll = true;
    else if (arg === '--nodegoat-report' && argv[i + 1]) { opts.nodegoatReport = argv[++i]; }
    else if (arg.startsWith('--nodegoat-report=')) { opts.nodegoatReport = arg.slice(18); }
    else throw new Error(`unknown argument: ${arg}`);
  }
  return opts;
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

  const combinedEvaluation = {
    passed: languageEvaluation.passed && nodegoatEvaluation.passed,
    hasRegressions: languageEvaluation.hasRegressions || nodegoatEvaluation.hasRegressions,
    rows: [...languageEvaluation.rows, ...nodegoatEvaluation.rows],
    failures: [...languageEvaluation.failures, ...nodegoatEvaluation.failures],
    unrunReasons: [...languageEvaluation.unrunReasons, ...nodegoatEvaluation.unrunReasons],
  };

  const failed = languageEvaluation.hasRegressions
    || languageEvaluation.totals.notChecked > 0
    || nodegoatEvaluation.hasRegressions
    || (Boolean(opts.strictAll) && nodegoatEvaluation.totals.notChecked > 0);

  return {
    ok: !failed,
    languageEvaluation,
    nodegoatEvaluation,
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
  }
  for (const msg of result.combinedEvaluation.failures) {
    process.stderr.write(`FAIL ${msg}\n`);
  }
  if (!opts.nodegoatReport && !opts.json) {
    process.stderr.write('NOTE nodegoat modules are NOT CHECKED (pass --nodegoat-report <json> to evaluate live NodeGoat findings)\n');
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
