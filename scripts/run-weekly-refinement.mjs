#!/usr/bin/env node
/**
 * GateTest Weekly Deterministic AST/CFG Refinement Diff & Merge Gate Runner.
 *
 * Compares a baseline golden-corpus scorecard (`--before`) against a post-change
 * scorecard (`--after`, or computed live via `--offline-replay`) and enforces the
 * fail-closed anti-overfitting merge gate:
 *   - 0 crashes across all golden CVEs
 *   - 0 REGRESSION_NOISE across train & holdout
 *   - 0 STALE_FP on holdout and no STALE_FP increase on train
 *   - 0 holdout TRUE_CATCH regressions (aggregate or per-CVE)
 *   - Net train TRUE_CATCH improvement >= --min-train-delta (default 1)
 *
 * Holdout blindness: individual holdout records are NEVER emitted in diff output;
 * only aggregate holdout counts and regression booleans are reported.
 * Rule standing: read-only recommendations only; never mutates rule-standing.json.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runOfflineReplay } from './cve-diff-harvester.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const DEFAULT_BEFORE = path.join(REPO_ROOT, 'artifacts', 'cve-harvest-scorecard.json');
const DEFAULT_OUT = path.join(REPO_ROOT, 'artifacts', 'weekly-refinement-diff.json');
const DEFAULT_CORPUS = path.join(REPO_ROOT, 'reliability-corpus', 'golden');

function readRegularJsonSafe(filePath) {
  const abs = path.resolve(filePath);
  const fd = fs.openSync(abs, 'r');
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) throw new Error(`Not a regular file: ${abs}`);
    return JSON.parse(fs.readFileSync(fd, 'utf8'));
  } finally {
    fs.closeSync(fd);
  }
}

function writeFileAtomic(filePath, content, mode = 0o644) {
  const abs = path.resolve(filePath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  const tmp = `${abs}.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(6).toString('hex')}`;
  try {
    fs.writeFileSync(tmp, content, { encoding: 'utf8', mode });
    fs.chmodSync(tmp, mode);
    fs.renameSync(tmp, abs);
  } catch (err) {
    try { fs.rmSync(tmp, { force: true }); } catch (cleanupErr) { err.cleanupError = cleanupErr.message; }
    throw err;
  }
  return abs;
}

function formatCompactScorecard(scorecard) {
  const lines = [
    '{',
    `  "schemaVersion": ${JSON.stringify(scorecard.schemaVersion)},`,
    `  "mode": ${JSON.stringify(scorecard.mode)},`,
    `  "generatedAt": ${JSON.stringify(scorecard.generatedAt)},`,
    `  "totals": ${JSON.stringify(scorecard.totals)},`,
    `  "train": ${JSON.stringify(scorecard.train)},`,
    `  "holdout": ${JSON.stringify(scorecard.holdout)},`,
    `  "byEcosystem": ${JSON.stringify(scorecard.byEcosystem)},`,
    `  "crashCount": ${JSON.stringify(scorecard.crashCount)},`,
    `  "p95ParseMs": ${JSON.stringify(scorecard.p95ParseMs)},`,
    `  "recommendedStandingChanges": ${JSON.stringify(scorecard.recommendedStandingChanges)},`,
    '  "records": [',
    ...scorecard.records.map((r, i) => `    ${JSON.stringify(r)}${i + 1 < scorecard.records.length ? ',' : ''}`),
    '  ]',
    '}',
  ];
  return `${lines.join('\n')}\n`;
}

function bucketOf(obj, key) {
  const b = (obj && obj[key]) || {};
  return {
    total: Number(b.total) || 0,
    TRUE_CATCH: Number(b.TRUE_CATCH) || 0,
    BLIND_SPOT: Number(b.BLIND_SPOT) || 0,
    STALE_FP: Number(b.STALE_FP) || 0,
    REGRESSION_NOISE: Number(b.REGRESSION_NOISE) || 0,
    SKIPPED_UNAVAILABLE: Number(b.SKIPPED_UNAVAILABLE) || 0,
  };
}

export function evaluateRefinementDiff(before, after, options = {}) {
  const minTrainDelta = Number.isFinite(Number(options.minTrainDelta)) ? Number(options.minTrainDelta) : 1;
  const bTotals = bucketOf(before, 'totals');
  const aTotals = bucketOf(after, 'totals');
  const bTrain = bucketOf(before, 'train');
  const aTrain = bucketOf(after, 'train');
  const bHoldout = bucketOf(before, 'holdout');
  const aHoldout = bucketOf(after, 'holdout');

  const beforeRecords = Array.isArray(before && before.records) ? before.records : [];
  const afterRecords = Array.isArray(after && after.records) ? after.records : [];
  const beforeMap = new Map(beforeRecords.map((r) => [r.cveId, r]));

  const trainTransitions = [];
  const newTrueCatchByRule = new Map();
  let holdoutTrueCatchRegressions = 0;

  for (const rec of afterRecords) {
    const prev = beforeMap.get(rec.cveId);
    if (rec.split === 'holdout') {
      if (prev && prev.classification === 'TRUE_CATCH' && rec.classification !== 'TRUE_CATCH') {
        holdoutTrueCatchRegressions += 1;
      }
      continue;
    }
    if (!prev || prev.classification !== rec.classification) {
      trainTransitions.push({
        cveId: rec.cveId,
        ecosystem: rec.ecosystem,
        package: rec.package,
        cwe: rec.cwe,
        before: prev ? prev.classification : null,
        after: rec.classification,
        vulnerableRules: (rec.vulnerable && rec.vulnerable.rules) || [],
        patchedRules: (rec.patched && rec.patched.rules) || [],
      });
      if (rec.classification === 'TRUE_CATCH' && (!prev || prev.classification !== 'TRUE_CATCH')) {
        for (const ruleId of (rec.vulnerable && rec.vulnerable.rules) || []) {
          newTrueCatchByRule.set(ruleId, (newTrueCatchByRule.get(ruleId) || 0) + 1);
        }
      }
    }
  }

  const trainTrueCatchDelta = aTrain.TRUE_CATCH - bTrain.TRUE_CATCH;
  const holdoutTrueCatchDelta = aHoldout.TRUE_CATCH - bHoldout.TRUE_CATCH;
  const totalTrueCatchDelta = aTotals.TRUE_CATCH - bTotals.TRUE_CATCH;
  const afterCrashes = Number(after && after.crashCount) || 0;

  const failures = [];
  if (afterCrashes > 0) failures.push(`after scorecard recorded ${afterCrashes} prover crash(es)`);
  if (aTotals.REGRESSION_NOISE > 0) failures.push(`REGRESSION_NOISE must be 0, got ${aTotals.REGRESSION_NOISE}`);
  if (aHoldout.STALE_FP > 0) failures.push(`holdout STALE_FP must be 0, got ${aHoldout.STALE_FP}`);
  if (aTrain.STALE_FP > bTrain.STALE_FP) failures.push(`train STALE_FP regressed (${bTrain.STALE_FP} -> ${aTrain.STALE_FP})`);
  if (holdoutTrueCatchRegressions > 0 || holdoutTrueCatchDelta < 0) {
    failures.push(`holdout TRUE_CATCH regressed (perRecord=${holdoutTrueCatchRegressions}, delta=${holdoutTrueCatchDelta})`);
  }
  if (trainTrueCatchDelta < minTrainDelta) {
    failures.push(`train TRUE_CATCH delta (${trainTrueCatchDelta}) is below required minimum (+${minTrainDelta})`);
  }

  const standingPromotionRecommendations = failures.length === 0
    ? [...newTrueCatchByRule.entries()].sort((x, y) => x[0].localeCompare(y[0])).map(([ruleId, gainedTrainCatches]) => ({
      ruleId,
      gainedTrainCatches,
      action: 'CANDIDATE_FOR_CALIBRATION_REVIEW',
      note: 'Read-only recommendation; website/app/data/rule-standing.json is never auto-mutated.',
    }))
    : [];

  return {
    schemaVersion: '1.0.0',
    generatedAt: new Date().toISOString(),
    gate: {
      passed: failures.length === 0,
      minTrainDelta,
      failures,
    },
    before: {
      totals: bTotals,
      train: bTrain,
      holdout: bHoldout,
      crashCount: Number(before && before.crashCount) || 0,
      p95ParseMs: Number(before && before.p95ParseMs) || 0,
    },
    after: {
      totals: aTotals,
      train: aTrain,
      holdout: aHoldout,
      byEcosystem: (after && after.byEcosystem) || {},
      crashCount: afterCrashes,
      p95ParseMs: Number(after && after.p95ParseMs) || 0,
    },
    deltas: {
      totalTrueCatch: totalTrueCatchDelta,
      trainTrueCatch: trainTrueCatchDelta,
      holdoutTrueCatch: holdoutTrueCatchDelta,
      holdoutTrueCatchRegressions,
      staleFp: aTotals.STALE_FP - bTotals.STALE_FP,
      regressionNoise: aTotals.REGRESSION_NOISE - bTotals.REGRESSION_NOISE,
    },
    trainTransitions,
    standingPromotionRecommendations,
  };
}

function parseCliArgs(argv) {
  const opts = {
    before: DEFAULT_BEFORE,
    after: null,
    corpusDir: DEFAULT_CORPUS,
    out: DEFAULT_OUT,
    updateScorecard: null,
    minTrainDelta: 1,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--before' && argv[i + 1]) opts.before = path.resolve(argv[++i]);
    else if (a.startsWith('--before=')) opts.before = path.resolve(a.slice(9));
    else if (a === '--after' && argv[i + 1]) opts.after = path.resolve(argv[++i]);
    else if (a.startsWith('--after=')) opts.after = path.resolve(a.slice(8));
    else if (a === '--corpus-dir' && argv[i + 1]) opts.corpusDir = path.resolve(argv[++i]);
    else if (a.startsWith('--corpus-dir=')) opts.corpusDir = path.resolve(a.slice(13));
    else if (a === '--out' && argv[i + 1]) opts.out = path.resolve(argv[++i]);
    else if (a.startsWith('--out=')) opts.out = path.resolve(a.slice(6));
    else if (a === '--update-scorecard' && argv[i + 1]) opts.updateScorecard = path.resolve(argv[++i]);
    else if (a.startsWith('--update-scorecard=')) opts.updateScorecard = path.resolve(a.slice(19));
    else if (a === '--min-train-delta' && argv[i + 1]) opts.minTrainDelta = Number(argv[++i]);
    else if (a.startsWith('--min-train-delta=')) opts.minTrainDelta = Number(a.slice(18));
    else throw new Error(`Unknown CLI argument: ${a}`);
  }
  return opts;
}

function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  const before = readRegularJsonSafe(opts.before);
  const after = opts.after ? readRegularJsonSafe(opts.after) : runOfflineReplay(opts.corpusDir);
  const diff = evaluateRefinementDiff(before, after, { minTrainDelta: opts.minTrainDelta });

  writeFileAtomic(opts.out, `${JSON.stringify(diff, null, 2)}\n`, 0o644);
  if (diff.gate.passed && opts.updateScorecard) {
    writeFileAtomic(opts.updateScorecard, formatCompactScorecard(after), 0o644);
  }

  const tag = diff.gate.passed ? 'PASS' : 'BLOCKED';
  process.stdout.write(
    `[weekly-refinement] ${tag} train=${diff.before.train.TRUE_CATCH}->${diff.after.train.TRUE_CATCH} (${diff.deltas.trainTrueCatch >= 0 ? '+' : ''}${diff.deltas.trainTrueCatch}) holdout=${diff.before.holdout.TRUE_CATCH}->${diff.after.holdout.TRUE_CATCH} staleFp=${diff.after.totals.STALE_FP} noise=${diff.after.totals.REGRESSION_NOISE} crashes=${diff.after.crashCount}\n`,
  );
  if (!diff.gate.passed) {
    for (const reason of diff.gate.failures) process.stderr.write(`  - ${reason}\n`);
    process.exit(1);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  main();
}
