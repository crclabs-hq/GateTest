#!/usr/bin/env node
/**
 * Sovereign AST/CFG Prover Calibration CLI (`scripts/calibrate-sovereign-provers.mjs`).
 *
 * Usage:
 *   node scripts/calibrate-sovereign-provers.mjs --out artifacts/sovereign-calibration-proof.json
 *   node scripts/calibrate-sovereign-provers.mjs --real-corpus /path/to/repo --out artifacts/sovereign-calibration-proof.json
 */

import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { calibrateSovereignProvers } = require('../src/core/sovereign-calibration.js');

function parseCli(argv) {
  const opts = { out: null, realCorpusDir: null };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--out' && argv[i + 1]) opts.out = argv[++i];
    else if (arg === '--real-corpus' && argv[i + 1]) opts.realCorpusDir = argv[++i];
  }
  return opts;
}

function readCommitSha() {
  try {
    return execSync('git rev-parse HEAD', { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return 'unknown';
  }
}

function main() {
  const opts = parseCli(process.argv.slice(2));
  const started = Date.now();
  const result = calibrateSovereignProvers({ realCorpusDir: opts.realCorpusDir });
  const durationMs = Date.now() - started;

  const proof = {
    schemaVersion: result.schemaVersion,
    commitSha: readCommitSha(),
    generatedAt: new Date().toISOString(),
    durationMs,
    honestyNotice: result.honestyNotice,
    thresholds: result.thresholds,
    provenReadyCount: result.provenReadyCount,
    totalRulesCalibrated: result.totalRulesCalibrated,
    syntheticControlSuite: result.syntheticControlSuite,
    externalRealCorpus: result.externalRealCorpus,
  };

  if (opts.out) {
    const outPath = path.resolve(opts.out);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, `${JSON.stringify(proof, null, 2)}\n`, 'utf8');
  }

  const suite = proof.syntheticControlSuite;
  console.log(
    `Sovereign AST/CFG Prover Calibration: ${proof.provenReadyCount}/${proof.totalRulesCalibrated} rules meet >=${proof.thresholds.provenBound} Wilson LB `
    + `(tp=${suite.totals.tp}, fp=${suite.totals.fp}, tn=${suite.totals.tn}, fn=${suite.totals.fn}, ${durationMs}ms)`,
  );
  for (const r of suite.rules) {
    console.log(
      `  ${r.meetsSovereign95Bound ? '[PASS]' : '[FAIL]'} ${r.ruleId.padEnd(36)} `
      + `tp=${r.tp} fp=${r.fp} tn=${r.tn} fn=${r.fn} prec=${r.precision} rec=${r.recall} lb=${r.wilsonLowerBound}`,
    );
  }
  if (proof.externalRealCorpus.status === 'checked') {
    const rc = proof.externalRealCorpus;
    console.log(`External real corpus (${rc.directory}): ${rc.filesScanned} files, ${rc.totalFindings} findings, ${rc.crashes} crashes`);
  }
  if (opts.out) console.log(`Wrote ${opts.out}`);
}

main();
