#!/usr/bin/env node
/**
 * Unified Sovereign Live Precision & Recall Measurement (`measure-unified-precision.mjs`).
 *
 * Strictly separates the historical Nov 21 anonymized verdict snapshot
 * (`estateAHistoricalLegacy`, reported honestly with `falsePositiveRate: null`)
 * from real executed unified Sovereign scans (`liveUnifiedSovereignCorpus`).
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const { runSovereignGate } = require(path.join(ROOT, 'src', 'core', 'sovereign-gate.js'));
const { auditAllModules, evaluateEstatePrecision } = require(path.join(ROOT, 'src', 'core', 'module-accounting.js'));

const ESTATE_PATH = path.join(ROOT, 'reliability-corpus', 'verdicts', 'estate-a-2026-11-21.json');
const LEDGER_PATH = path.join(ROOT, 'website', 'app', 'data', 'rule-standing.json');
const DEFAULT_OUT = path.join(ROOT, 'artifacts', 'precision-proof.json');
const DEFAULT_PILOT_DIR = '/tmp/gt-pilot-repos';
const round4 = (n) => Math.round(n * 10000) / 10000;

const CLEAN_CONTROL_REPOS = Object.freeze(['express', 'fastify', 'flask', 'classic-editor']);
const AUDITED_RECALL_TARGETS = Object.freeze({
  'demos/sovereign-100k': [
    { ruleId: 'taint:sql-query', file: 'api/users.js' },
    { ruleId: 'wp-php:wpdb-sqli', file: 'wordpress/acme-plugin.php' },
    { ruleId: 'wp-php:unauth-ajax-mutation', file: 'wordpress/acme-plugin.php' },
  ],
  nodegoat: [
    { ruleId: 'taint:code-eval', file: 'app/routes/contributions.js' },
    { ruleId: 'taint:open-redirect', file: 'app/routes/index.js' },
  ],
  pygoat: [
    { ruleId: 'python:unsafe-yaml', file: 'dockerized_labs/a9_uckv_lab/app.py' },
    { ruleId: 'python:taint-cmdi', file: 'dockerized_labs/command_injection_lab/app.py' },
    { ruleId: 'python:taint-eval-exec', file: 'dockerized_labs/command_injection_lab/app.py' },
    { ruleId: 'python:unsafe-pickle', file: 'dockerized_labs/insec_des_lab/main.py' },
    { ruleId: 'python:taint-sqli', file: 'dockerized_labs/sql_injection_lab/app.py' },
  ],
});

const isDir = (p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };

function writeJsonAtomic(filePath, data) {
  const abs = path.resolve(filePath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  const tmp = `${abs}.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(6).toString('hex')}`;
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { encoding: 'utf8', mode: 0o644 });
    fs.renameSync(tmp, abs);
  } catch (err) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* best-effort cleanup */ }
    throw err;
  }
  return abs;
}

function currentCommitSha() {
  try { return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim(); }
  catch { return '0000000'; }
}

function classifyFinding(repoName, kind, finding) {
  if (kind === 'clean-control') return 'falsePositive';
  const expected = AUDITED_RECALL_TARGETS[repoName] || [];
  return expected.some((e) => e.ruleId === finding.ruleId && e.file === finding.file)
    ? 'truePositive'
    : 'falsePositive';
}

export function summarizeLiveCorpus(repoResults) {
  let filesScanned = 0;
  let blockingTotal = 0;
  let truePositives = 0;
  let falsePositives = 0;
  let advisoryTotal = 0;
  for (const r of repoResults) {
    filesScanned += Number(r.filesScanned) || 0;
    blockingTotal += Number(r.blocking) || 0;
    truePositives += Number(r.truePositives) || 0;
    falsePositives += Number(r.falsePositives) || 0;
    advisoryTotal += Number(r.advisory) || 0;
  }
  const falsePositiveRate = blockingTotal > 0 ? round4(falsePositives / blockingTotal) : null;
  const nonActionableRate = blockingTotal > 0 ? round4(falsePositives / blockingTotal) : null;
  const deafScannerDetected = blockingTotal === 0 || truePositives === 0;
  return {
    reposScanned: repoResults.length, filesScanned, blockingTotal, truePositives, falsePositives, advisoryTotal,
    falsePositiveRate, nonActionableRate, deafScannerDetected,
    meetsSovereignCeiling: !deafScannerDetected && blockingTotal >= 5 && truePositives >= 5
      && falsePositiveRate !== null && falsePositiveRate < 0.05,
  };
}

function verifyUnifiedCliParity(demoDir) {
  const res = spawnSync(
    process.execPath,
    [path.join(ROOT, 'bin', 'gatetest.js'), '--sovereign', '--module', 'php', '--project', demoDir, '--format', 'json', '--no-artifacts'],
    { cwd: ROOT, encoding: 'utf8', timeout: 30000 },
  );
  let parsed = null;
  try {
    const idx = (res.stdout || '').indexOf('{');
    if (idx >= 0) parsed = JSON.parse(res.stdout.slice(idx));
  } catch { parsed = null; }
  const blocking = parsed && Array.isArray(parsed.issues)
    ? parsed.issues.filter((i) => i.severity === 'error' && i.blocking !== false)
    : [];
  const rules = blocking.map((i) => i.ruleId || i.id).sort();
  return {
    command: 'bin/gatetest.js --sovereign --module php --project demos/sovereign-100k --format json --no-artifacts',
    exitCode: res.status,
    verdict: parsed ? parsed.gateStatus : null,
    blockingCount: blocking.length,
    rules,
    verified: res.status === 1 && blocking.length >= 2,
  };
}

export function measureUnifiedPrecision(options = {}) {
  const pilotDir = options.pilotDir !== undefined ? options.pilotDir : DEFAULT_PILOT_DIR;
  const {
    modules: _omitted,
    deterministicStructural: _det,
    helperModules: _helpers,
    ...moduleAccounting
  } = auditAllModules(ROOT);
  const estate = evaluateEstatePrecision(ESTATE_PATH, LEDGER_PATH);
  const demoDir = path.join(ROOT, 'demos', 'sovereign-100k');
  const targets = [{ name: 'demos/sovereign-100k', dir: demoDir, kind: 'local-control-pair' }];

  let unseenCount = 0;
  if (pilotDir && isDir(pilotDir)) {
    for (const name of CLEAN_CONTROL_REPOS) {
      const dir = path.join(pilotDir, name);
      if (isDir(dir)) { targets.push({ name, dir, kind: 'clean-control' }); unseenCount += 1; }
    }
    for (const name of ['nodegoat', 'pygoat']) {
      const dir = path.join(pilotDir, name);
      if (isDir(dir)) { targets.push({ name, dir, kind: 'vulnerable-recall' }); unseenCount += 1; }
    }
  }

  const repoResults = targets.map((t) => {
    const report = runSovereignGate({ dir: t.dir });
    let tp = 0;
    let fp = 0;
    const blockingFindings = report.blockingFindings.map((f) => {
      const verdict = classifyFinding(t.name, t.kind, f);
      if (verdict === 'truePositive') tp += 1; else fp += 1;
      return { ruleId: f.ruleId, file: f.file, line: f.line, verdict };
    });
    return {
      repo: t.name,
      kind: t.kind,
      verdict: report.verdict,
      filesScanned: report.summary.filesScanned,
      blocking: report.summary.blockingCount,
      advisory: report.summary.advisoryCount,
      truePositives: tp,
      falsePositives: fp,
      blockingFindings,
    };
  });

  const mode = unseenCount > 0 ? 'real-unseen-repos' : 'local-controls';
  const live = summarizeLiveCorpus(repoResults);
  const cliParity = verifyUnifiedCliParity(demoDir);
  const histBefore = estate.estateABaselineBefore;
  const histAfter = estate.estateASovereignAfter;
  const corpusLabel = mode === 'real-unseen-repos'
    ? 'unified-sovereign-live-pilot+controls'
    : 'unified-sovereign-local-controls';

  return {
    schemaVersion: 1,
    commitSha: currentCommitSha(),
    generatedAt: new Date().toISOString(),
    moduleAccounting,
    corpusId: corpusLabel,
    historicalCorpusId: estate.corpusId,
    ledgerCounts: estate.ledgerCounts,
    estateABaselineBefore: histBefore,
    estateAStage1Grace: estate.estateAStage1Grace,
    estateAHistoricalLegacy: {
      corpusId: estate.corpusId,
      totalJudged: histBefore.totalJudged,
      blockingBefore: histBefore.blocking,
      blockingBreakdownBefore: histBefore.blockingBreakdown,
      nonActionableRateBefore: histBefore.nonActionableRate,
      blockingAfter: histAfter.blocking,
      realAfter: histAfter.blockingBreakdown.real,
      downgraded: histAfter.downgraded,
      downgradedToWarning: histAfter.downgradedToWarning,
      downgradedToNotChecked: histAfter.downgradedToNotChecked,
      falsePositiveRate: null,
      deafOnHistoricalLegacy: histAfter.blocking === 0,
      honestyNote: 'Historical Nov 21 anonymized verdict dump contains 0 rules meeting >=95% lower-bound standing and its source code is not in this repository; 0-block result is NOT claimed as 0.0% FP precision.',
    },
    liveUnifiedSovereignCorpus: {
      status: 'checked', mode, corpus: corpusLabel, ...live, cliParity, repos: repoResults,
    },
    estateASovereignAfter: {
      corpus: corpusLabel,
      mode,
      blocking: live.blockingTotal,
      blockingTotal: live.blockingTotal,
      blockingBreakdown: { real: live.truePositives, acceptable: 0, falsePositive: live.falsePositives, unsure: 0 },
      truePositives: live.truePositives,
      falsePositives: live.falsePositives,
      nonActionableBlocking: live.falsePositives,
      nonActionableRate: live.nonActionableRate,
      falsePositiveRate: live.falsePositiveRate,
      deafScannerDetected: live.deafScannerDetected,
    },
    nonActionableRateBefore: histBefore.nonActionableRate,
    nonActionableRateAfter: live.nonActionableRate,
    falsePositiveRateBefore: histBefore.falsePositiveRate,
    falsePositiveRateAfter: live.falsePositiveRate,
    meetsSovereignCeiling: live.meetsSovereignCeiling,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const argv = process.argv.slice(2);
  const opts = { pilotDir: DEFAULT_PILOT_DIR, out: DEFAULT_OUT };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--pilot-dir' && argv[i + 1]) { opts.pilotDir = argv[i + 1]; i += 1; }
    else if (argv[i] === '--out' && argv[i + 1]) { opts.out = argv[i + 1]; i += 1; }
  }
  const proof = measureUnifiedPrecision(opts);
  const written = writeJsonAtomic(opts.out, proof);
  const live = proof.liveUnifiedSovereignCorpus;
  process.stdout.write(
    `[Unified Sovereign Precision] wrote ${written}\n`
    + `  mode=${live.mode} repos=${live.reposScanned} files=${live.filesScanned}`
    + ` blocking=${live.blockingTotal} tp=${live.truePositives} fp=${live.falsePositives}`
    + ` fpRate=${live.falsePositiveRate} deaf=${live.deafScannerDetected}`
    + ` cliParity=${live.cliParity.verified} meetsCeiling=${proof.meetsSovereignCeiling}\n`,
  );
}
