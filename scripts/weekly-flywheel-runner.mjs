#!/usr/bin/env node
/**
 * GateTest Deterministic Offline Weekly Flywheel Orchestrator & Auto-Standing Ratchet.
 *
 * Three-stage Weekly Continuous Flywheel:
 *   1. Monday (`harvest`)     — Offline replay / harvest scorecard via `scripts/cve-diff-harvester.mjs --offline-replay`.
 *   2. Wednesday (`refine`)   — Train-only failure clusters capped at top N (default 3) + fail-closed diff via `scripts/run-weekly-refinement.mjs`.
 *   3. Merge-Gate (`grade`)   — Strict 95% precision / 5% FP rule-standing ratchet (read-only proposals).
 *
 * Enforces four-state honesty (`PASSED` | `BLOCKED` | `ADVISORY` | `NOT CHECKED`),
 * holdout blindness, symlink-safe atomic I/O (`O_NOFOLLOW` + `fstatSync`), and zero egress by default.
 */

import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const HARVESTER_SCRIPT = path.join(REPO_ROOT, 'scripts', 'cve-diff-harvester.mjs');
const REFINEMENT_SCRIPT = path.join(REPO_ROOT, 'scripts', 'run-weekly-refinement.mjs');
const DEFAULT_BEFORE_PATH = path.join(REPO_ROOT, 'artifacts', 'cve-harvest-scorecard.json');

export const VALID_STAGES = Object.freeze(['all', 'harvest', 'refine', 'grade']);
export const FOUR_STATES = Object.freeze(['PASSED', 'BLOCKED', 'ADVISORY', 'NOT CHECKED']);
export const DEFAULT_MIN_PRECISION = 0.95;
export const DEFAULT_MAX_FP_RATE = 0.05;
export const DEFAULT_MIN_JUDGED_SAMPLES = 20;
export const DEFAULT_MAX_CLUSTERS = 3;
export const MAX_REPORT_BYTES = 16 * 1024 * 1024;

const round6 = (n) => Number(Number(n).toFixed(6));
const codepointCompare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

export function readRegularFileSafe(filePath, maxBytes = MAX_REPORT_BYTES) {
  const abs = path.resolve(filePath);
  const fd = fs.openSync(abs, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) throw new Error(`Refusing non-regular file: ${abs}`);
    if (st.size > maxBytes) throw new Error(`File exceeds byte cap (${st.size} > ${maxBytes}): ${abs}`);
    return fs.readFileSync(fd, 'utf8');
  } finally {
    fs.closeSync(fd);
  }
}

function assertTargetNotSymlinkOrSpecial(absPath) {
  let fd;
  try {
    fd = fs.openSync(absPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  } catch (err) {
    if (err && err.code === 'ENOENT') return;
    if (err && (err.code === 'ELOOP' || err.code === 'EMLINK')) {
      const symErr = new Error(`Refusing to write through symlink (O_NOFOLLOW): ${absPath}`);
      symErr.code = 'ELOOP';
      throw symErr;
    }
    throw err;
  }
  try {
    if (!fs.fstatSync(fd).isFile()) throw new Error(`Refusing to overwrite non-regular file: ${absPath}`);
  } finally {
    fs.closeSync(fd);
  }
}

export function writeFileAtomicSafe(filePath, content, mode = 0o644) {
  const abs = path.resolve(filePath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  assertTargetNotSymlinkOrSpecial(abs);
  const tmp = `${abs}.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(6).toString('hex')}`;
  const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW || 0);
  try {
    const fd = fs.openSync(tmp, flags, mode);
    try {
      fs.writeFileSync(fd, content, 'utf8');
      fs.fchmodSync(fd, mode);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    assertTargetNotSymlinkOrSpecial(abs);
    fs.renameSync(tmp, abs);
  } catch (err) {
    try { fs.rmSync(tmp, { force: true }); } catch (cleanupErr) { err.cleanupError = cleanupErr.message; }
    throw err;
  }
  return abs;
}

export function deriveMarkdownPath(jsonPath) {
  const abs = path.resolve(jsonPath);
  return /\.json$/i.test(abs) ? abs.replace(/\.json$/i, '.md') : `${abs}.md`;
}

function normalizeRuleMetric(entry) {
  const ruleId = String((entry && (entry.ruleId || entry.rule || entry.id)) || '').trim();
  if (!ruleId) throw new Error('Each rule metric entry requires a non-empty ruleId');
  const currentStanding = String(entry.currentStanding ?? entry.standing ?? 'advisory').trim().toLowerCase() === 'proven' ? 'proven' : 'advisory';
  const tp = Number.isFinite(Number(entry.tp)) ? Number(entry.tp) : null;
  const fp = Number.isFinite(Number(entry.fp)) ? Number(entry.fp) : null;
  const judgedRaw = entry.judged ?? entry.n ?? (tp !== null && fp !== null ? tp + fp : 0);
  const judged = Number.isFinite(Number(judgedRaw)) ? Math.max(0, Math.trunc(Number(judgedRaw))) : 0;
  const precision = (entry.precision != null && Number.isFinite(Number(entry.precision)))
    ? round6(Number(entry.precision)) : (tp !== null && judged > 0 ? round6(tp / judged) : null);
  const fpRate = (entry.fpRate != null && Number.isFinite(Number(entry.fpRate)))
    ? round6(Number(entry.fpRate))
    : (fp !== null && judged > 0 ? round6(fp / judged) : (precision !== null ? round6(Math.max(0, 1 - precision)) : null));
  return { ruleId, currentStanding, judged, precision, fpRate };
}

export function evaluateRuleStandingTransitions(ruleMetrics, opts = {}) {
  const minPrecision = Number.isFinite(Number(opts.minPrecision)) ? Number(opts.minPrecision) : DEFAULT_MIN_PRECISION;
  const maxFpRate = Number.isFinite(Number(opts.maxFpRate)) ? Number(opts.maxFpRate) : round6(Math.max(0, 1 - minPrecision));
  const minJudgedSamples = Number.isFinite(Number(opts.minJudgedSamples))
    ? Math.max(1, Math.trunc(Number(opts.minJudgedSamples))) : DEFAULT_MIN_JUDGED_SAMPLES;
  const list = (Array.isArray(ruleMetrics) ? ruleMetrics.map(normalizeRuleMetric) : [])
    .sort((a, b) => codepointCompare(a.ruleId, b.ruleId));
  const counts = { total: list.length, promoteToProven: 0, keepProven: 0, demoteToAdvisory: 0, keepAdvisory: 0, insufficientSample: 0 };
  const makeRow = (m, action, nextStanding, verificationState, mandatoryDemotion, reason) => ({
    ...m, action, nextStanding, verificationState, mandatoryDemotion, reason,
  });
  const transitions = list.map((m) => {
    const breached = (m.precision !== null && m.precision < minPrecision) || (m.fpRate !== null && m.fpRate > maxFpRate);
    if (m.currentStanding === 'proven' && breached) {
      counts.demoteToAdvisory += 1;
      return makeRow(m, 'DEMOTE_TO_ADVISORY', 'advisory', 'BLOCKED', true, `Proven rule breached ceiling (precision=${m.precision}, fpRate=${m.fpRate}; required >=${minPrecision} / <=${maxFpRate})`);
    }
    if (m.judged < minJudgedSamples || m.precision === null || m.fpRate === null) {
      counts.insufficientSample += 1;
      return makeRow(m, 'INSUFFICIENT_SAMPLE', 'advisory', 'NOT CHECKED', false, `Insufficient judged samples (${m.judged} < ${minJudgedSamples}); cannot promote to blocking`);
    }
    if (m.precision >= minPrecision && m.fpRate <= maxFpRate) {
      const keep = m.currentStanding === 'proven';
      if (keep) counts.keepProven += 1; else counts.promoteToProven += 1;
      return makeRow(m, keep ? 'KEEP_PROVEN' : 'PROMOTE_TO_PROVEN', 'proven', 'PASSED', false, `${keep ? 'Meets proven ceiling' : 'Eligible for promotion to proven'} (precision=${m.precision}, fpRate=${m.fpRate}, judged=${m.judged})`);
    }
    counts.keepAdvisory += 1;
    return makeRow(m, 'KEEP_ADVISORY', 'advisory', 'ADVISORY', false, `Below proven ceiling (precision=${m.precision}, fpRate=${m.fpRate}); remains advisory`);
  });
  const verdict = counts.total === 0 ? 'NOT CHECKED'
    : counts.demoteToAdvisory > 0 ? 'BLOCKED'
      : (counts.promoteToProven > 0 || counts.keepProven > 0) ? 'PASSED'
        : counts.keepAdvisory > 0 ? 'ADVISORY' : 'NOT CHECKED';
  return {
    thresholds: { minPrecision, maxFpRate, minJudgedSamples }, readOnly: true, verdict, counts,
    mandatoryDemotions: transitions.filter((t) => t.action === 'DEMOTE_TO_ADVISORY'),
    promotions: transitions.filter((t) => t.action === 'PROMOTE_TO_PROVEN'), transitions,
  };
}

export function capRefinementClusters(clusters, maxClusters = DEFAULT_MAX_CLUSTERS) {
  if (!Number.isInteger(maxClusters) || maxClusters < 0) {
    throw new RangeError(`maxClusters must be a non-negative integer, got: ${maxClusters}`);
  }
  if (!Array.isArray(clusters) || clusters.length === 0 || maxClusters === 0) return [];
  return clusters
    .map((c) => {
      const clusterId = String((c && (c.clusterId || c.id || c.cwe || c.ruleId)) || '').trim();
      if (!clusterId) throw new Error('Each failure cluster requires a non-empty clusterId');
      const rawFreq = c.frequency ?? c.count ?? 0;
      const frequency = Number.isFinite(Number(rawFreq)) ? Math.max(0, Number(rawFreq)) : 0;
      return { ...c, clusterId, frequency };
    })
    .sort((a, b) => (b.frequency !== a.frequency ? b.frequency - a.frequency : codepointCompare(a.clusterId, b.clusterId)))
    .slice(0, maxClusters);
}

function deriveTrainClusters(scorecard) {
  const records = Array.isArray(scorecard && scorecard.records) ? scorecard.records : [];
  const counts = new Map();
  for (const r of records) {
    if (!r || r.split === 'holdout') continue;
    if (r.classification !== 'BLIND_SPOT' && r.classification !== 'STALE_FP') continue;
    const clusterId = `${r.ecosystem || 'unknown'}:${r.cwe || 'unknown'}:${r.classification}`;
    const prev = counts.get(clusterId) || {
      clusterId, ecosystem: r.ecosystem || 'unknown', cwe: r.cwe || 'unknown',
      classification: r.classification, frequency: 0, sampleIds: [],
    };
    prev.frequency += 1;
    if (r.cveId && prev.sampleIds.length < 5) prev.sampleIds.push(r.cveId);
    counts.set(clusterId, prev);
  }
  return [...counts.values()];
}

function summarizeHarvestScorecard(scorecard, mode) {
  if (!scorecard || typeof scorecard !== 'object') {
    return { status: 'NOT CHECKED', executed: false, mode, reason: 'No harvest scorecard produced' };
  }
  if (scorecard.status && FOUR_STATES.includes(scorecard.status) && !scorecard.totals) return { ...scorecard, mode };
  const t = scorecard.totals || {};
  const pairCount = Number.isInteger(t.total) && t.total >= 0 ? t.total : 0;
  const skipped = Number(t.SKIPPED_UNAVAILABLE) || 0;
  const crashes = Number(scorecard.crashCount) || 0;
  const noise = Number(t.REGRESSION_NOISE) || 0;
  const staleFp = Number(t.STALE_FP) || 0;

  let status = 'PASSED';
  let reason = `Replayed ${pairCount} pairs (TRUE_CATCH=${Number(t.TRUE_CATCH) || 0}, crashes=${crashes})`;
  if (crashes > 0 || noise > 0) {
    status = 'BLOCKED';
    reason = `Harvest gate failed (crashes=${crashes}, REGRESSION_NOISE=${noise})`;
  } else if (pairCount === 0 || pairCount === skipped) {
    status = 'NOT CHECKED';
    reason = 'No analyzable corpus pairs available';
  } else if (staleFp > 0) {
    status = 'ADVISORY';
    reason = `Replay completed with ${staleFp} STALE_FP finding(s)`;
  }

  return {
    status, executed: true, mode: scorecard.mode || mode, reason, crashCount: crashes, p95ParseMs: Number(scorecard.p95ParseMs) || 0,
    totals: { total: pairCount, TRUE_CATCH: Number(t.TRUE_CATCH) || 0, BLIND_SPOT: Number(t.BLIND_SPOT) || 0, STALE_FP: staleFp, REGRESSION_NOISE: noise, SKIPPED_UNAVAILABLE: skipped },
    train: scorecard.train || null,
    holdoutSummary: scorecard.holdout ? { total: Number(scorecard.holdout.total) || 0, TRUE_CATCH: Number(scorecard.holdout.TRUE_CATCH) || 0 } : null,
  };
}

function defaultHarvestRunner({ offline, corpusDir, execFile }) {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-flywheel-harvest-'));
  const outPath = path.join(scratch, 'scorecard.json');
  try {
    const args = [HARVESTER_SCRIPT, ...(offline ? ['--offline-replay'] : []), ...(corpusDir ? ['--corpus-dir', path.resolve(corpusDir)] : []), '--out', outPath];
    execFile(process.execPath, args, { cwd: REPO_ROOT, encoding: 'utf8', timeout: 60000, stdio: ['ignore', 'pipe', 'pipe'] });
    return JSON.parse(readRegularFileSafe(outPath));
  } catch (err) {
    try { return JSON.parse(readRegularFileSafe(outPath)); } catch {
      return { status: 'NOT CHECKED', executed: false, reason: `Harvester unavailable: ${err && err.message ? err.message : String(err)}` };
    }
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

function defaultRefineRunner({ beforePath, afterPath, corpusDir, minTrainDelta, execFile }) {
  try { readRegularFileSafe(beforePath); } catch {
    return { status: 'NOT CHECKED', executed: false, reason: 'Baseline scorecard unavailable for refinement diff' };
  }
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-flywheel-refine-'));
  const diffOut = path.join(scratch, 'diff.json');
  try {
    const args = [
      REFINEMENT_SCRIPT, '--before', path.resolve(beforePath), '--out', diffOut, '--min-train-delta', String(minTrainDelta),
      ...(afterPath ? ['--after', path.resolve(afterPath)] : []),
      ...(corpusDir ? ['--corpus-dir', path.resolve(corpusDir)] : []),
    ];
    try {
      execFile(process.execPath, args, { cwd: REPO_ROOT, encoding: 'utf8', timeout: 60000, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch { /* non-zero exit expected when refinement merge gate blocks */ }
    const diff = JSON.parse(readRegularFileSafe(diffOut));
    const passed = Boolean(diff && diff.gate && diff.gate.passed);
    return {
      status: passed ? 'PASSED' : 'BLOCKED', executed: true, gate: diff.gate, deltas: diff.deltas || null,
      reason: passed ? 'Refinement diff satisfied anti-overfitting merge gate' : `Merge gate blocked: ${((diff.gate && diff.gate.failures) || []).join('; ')}`,
    };
  } catch (err) {
    return { status: 'NOT CHECKED', executed: false, reason: `Refinement runner unavailable: ${err && err.message ? err.message : String(err)}` };
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

export function computeOverallVerdict(statuses) {
  if (!Array.isArray(statuses) || statuses.length === 0) return 'NOT CHECKED';
  if (statuses.includes('BLOCKED')) return 'BLOCKED';
  if (statuses.includes('NOT CHECKED')) return 'NOT CHECKED';
  if (statuses.includes('ADVISORY')) return 'ADVISORY';
  return statuses.every((s) => s === 'PASSED') ? 'PASSED' : 'NOT CHECKED';
}

export function renderFlywheelMarkdown(report) {
  const { harvest, refine, grade } = report.stages;
  const lines = [
    '# GateTest Weekly Continuous Flywheel Report', '',
    `- **Verdict:** \`${report.verdict}\` | **Stage Scope:** \`${report.stage}\` | **Mode:** \`${report.offline ? 'offline-replay' : 'online'}\``,
    `- **Schema Version:** \`${report.schemaVersion}\` | **Generated At:** \`${report.generatedAt}\``, '',
    '## Stage Summary', '',
    '| Stage | Schedule | Status | Notes |', '| --- | --- | --- | --- |',
    `| harvest | Monday | \`${harvest.status}\` | ${harvest.reason || ''} |`,
    `| refine | Wednesday | \`${refine.status}\` | ${refine.reason || ''} |`,
    `| grade | Merge-Gate | \`${grade.status}\` | ${grade.reason || ''} |`, '',
    `## Top Failure Clusters (Cap: ${refine.maxClusters})`, '',
  ];
  const clusters = refine.selectedClusters || [];
  if (clusters.length === 0) lines.push('_No train-only failure clusters selected._');
  else {
    lines.push('| Rank | Cluster ID | Frequency |', '| --- | --- | ---: |', ...clusters.map((c, i) => `| ${i + 1} | \`${c.clusterId}\` | ${c.frequency} |`));
    if (refine.deferredCount > 0) lines.push('', `_Deferred ${refine.deferredCount} lower-frequency cluster(s) to prevent overfitting._`);
  }
  lines.push('', '## Rule-Standing Ratchet Transitions', '');
  const standing = grade.standing;
  if (!standing || !Array.isArray(standing.transitions) || standing.transitions.length === 0) {
    lines.push('_Not checked: no judged rule metrics evaluated._');
  } else {
    lines.push(
      '| Rule ID | Current | Judged | Precision | FP Rate | Action | Next | State |',
      '| --- | --- | ---: | ---: | ---: | --- | --- | --- |',
      ...standing.transitions.map((t) => `| \`${t.ruleId}\` | ${t.currentStanding} | ${t.judged} | ${t.precision === null ? 'n/a' : t.precision.toFixed(4)} | ${t.fpRate === null ? 'n/a' : t.fpRate.toFixed(4)} | \`${t.action}\` | ${t.nextStanding} | \`${t.verificationState}\` |`),
    );
  }
  lines.push('', '---', '_Deterministic zero-egress flywheel report. Holdout blindness preserved; standing transitions are read-only proposals._', '');
  return lines.join('\n');
}

export function runWeeklyFlywheel(opts = {}) {
  const stage = String(opts.stage || 'all').trim().toLowerCase();
  if (!VALID_STAGES.includes(stage)) throw new Error(`Invalid stage "${stage}"; expected one of: ${VALID_STAGES.join(', ')}`);
  const offline = opts.offline !== false;
  const maxClusters = opts.maxClusters !== undefined ? opts.maxClusters : DEFAULT_MAX_CLUSTERS;
  const minPrecision = opts.minPrecision !== undefined ? opts.minPrecision : DEFAULT_MIN_PRECISION;
  const maxFpRate = opts.maxFpRate !== undefined ? opts.maxFpRate : round6(Math.max(0, 1 - minPrecision));
  const minJudgedSamples = opts.minJudgedSamples !== undefined ? opts.minJudgedSamples : DEFAULT_MIN_JUDGED_SAMPLES;
  const minTrainDelta = Number.isFinite(Number(opts.minTrainDelta)) ? Number(opts.minTrainDelta) : 1;
  const beforePath = opts.beforePath ? path.resolve(opts.beforePath) : DEFAULT_BEFORE_PATH;
  const afterPath = opts.afterPath ? path.resolve(opts.afterPath) : null;
  const corpusDir = opts.corpusDir ? path.resolve(opts.corpusDir) : null;
  const runners = opts.runners || {};
  const execFile = typeof opts.execFile === 'function' ? opts.execFile : execFileSync;

  const runHarvest = stage === 'all' || stage === 'harvest';
  const runRefine = stage === 'all' || stage === 'refine';
  const runGrade = stage === 'all' || stage === 'grade';

  let rawHarvest = null;
  const harvestStage = !runHarvest
    ? { status: 'NOT CHECKED', executed: false, mode: offline ? 'offline-replay' : 'live-harvest', reason: `Skipped by --stage=${stage}` }
    : summarizeHarvestScorecard(
      (rawHarvest = typeof runners.harvest === 'function' ? runners.harvest({ offline, corpusDir }) : defaultHarvestRunner({ offline, corpusDir, execFile })),
      offline ? 'offline-replay' : 'live-harvest',
    );

  let refineStage;
  if (!runRefine) {
    refineStage = { status: 'NOT CHECKED', executed: false, maxClusters, totalCandidateClusters: 0, selectedClusters: [], deferredCount: 0, reason: `Skipped by --stage=${stage}` };
  } else {
    const candidateClusters = Array.isArray(opts.clusters) ? opts.clusters : deriveTrainClusters(rawHarvest);
    const selectedClusters = capRefinementClusters(candidateClusters, maxClusters);
    const res = typeof runners.refine === 'function'
      ? runners.refine({ selectedClusters, maxClusters, beforePath, afterPath, corpusDir, minTrainDelta, harvest: harvestStage })
      : defaultRefineRunner({ beforePath, afterPath, corpusDir, minTrainDelta, execFile });
    const status = res && FOUR_STATES.includes(res.status)
      ? res.status
      : (res && res.gate && typeof res.gate.passed === 'boolean' ? (res.gate.passed ? 'PASSED' : 'BLOCKED') : 'NOT CHECKED');
    refineStage = {
      status, executed: Boolean(res && res.executed !== false && status !== 'NOT CHECKED'),
      maxClusters, totalCandidateClusters: candidateClusters.length, selectedClusters,
      deferredCount: Math.max(0, candidateClusters.length - selectedClusters.length),
      gate: (res && res.gate) || null, deltas: (res && res.deltas) || null,
      reason: (res && res.reason) || (status === 'PASSED' ? 'Refinement gate passed' : 'Refinement stage did not complete'),
    };
  }

  let gradeStage;
  if (!runGrade) {
    gradeStage = { status: 'NOT CHECKED', executed: false, standing: null, reason: `Skipped by --stage=${stage}` };
  } else {
    let resolvedMetrics = Array.isArray(opts.ruleMetrics) ? opts.ruleMetrics : null;
    let override = null;
    if (typeof runners.grade === 'function') {
      const custom = runners.grade({ harvest: harvestStage, refine: refineStage, ruleMetrics: resolvedMetrics, minPrecision, maxFpRate, minJudgedSamples });
      if (custom && Array.isArray(custom.ruleMetrics)) resolvedMetrics = custom.ruleMetrics;
      else override = custom;
    } else if (!resolvedMetrics && opts.metricsPath) {
      try {
        const parsed = JSON.parse(readRegularFileSafe(opts.metricsPath));
        resolvedMetrics = Array.isArray(parsed) ? parsed : (parsed.ruleMetrics || parsed.rules || null);
      } catch (err) {
        override = { status: 'NOT CHECKED', standing: null, reason: `Metrics unavailable: ${err.message}` };
      }
    }
    if (override) {
      const status = FOUR_STATES.includes(override.status) ? override.status : (FOUR_STATES.includes(override.verdict) ? override.verdict : 'NOT CHECKED');
      gradeStage = { status, executed: status !== 'NOT CHECKED', standing: override.transitions ? override : (override.standing || null), reason: override.reason || `Rule standing ratchet verdict: ${status}` };
    } else if (resolvedMetrics) {
      const standing = evaluateRuleStandingTransitions(resolvedMetrics, { minPrecision, maxFpRate, minJudgedSamples });
      const reason = standing.counts.demoteToAdvisory > 0
        ? `Mandatory demotion triggered for ${standing.counts.demoteToAdvisory} proven rule(s)`
        : `Evaluated ${standing.counts.total} rule(s): promote=${standing.counts.promoteToProven}, keepProven=${standing.counts.keepProven}, advisory=${standing.counts.keepAdvisory}, insufficient=${standing.counts.insufficientSample}`;
      gradeStage = { status: standing.verdict, executed: standing.counts.total > 0, standing, reason };
    } else {
      gradeStage = { status: 'NOT CHECKED', executed: false, standing: null, reason: 'No judged rule metrics supplied for standing evaluation' };
    }
  }

  const requested = [...(runHarvest ? [harvestStage.status] : []), ...(runRefine ? [refineStage.status] : []), ...(runGrade ? [gradeStage.status] : [])];
  const report = {
    schemaVersion: '1.0.0', generatedAt: opts.generatedAt || new Date().toISOString(), stage, offline,
    verdict: computeOverallVerdict(requested), stages: { harvest: harvestStage, refine: refineStage, grade: gradeStage }, artifacts: null,
  };

  if (opts.out) {
    const jsonPath = path.resolve(opts.out);
    const markdownPath = opts.mdOut ? path.resolve(opts.mdOut) : deriveMarkdownPath(jsonPath);
    writeFileAtomicSafe(jsonPath, `${JSON.stringify(report, null, 2)}\n`, 0o644);
    writeFileAtomicSafe(markdownPath, renderFlywheelMarkdown(report), 0o644);
    report.artifacts = { jsonPath, markdownPath };
  }
  return report;
}

const VALUE_FLAGS = {
  '--stage': ['stage', String], '--out': ['out', path.resolve], '--md-out': ['mdOut', path.resolve],
  '--before': ['beforePath', path.resolve], '--after': ['afterPath', path.resolve],
  '--corpus-dir': ['corpusDir', path.resolve], '--metrics': ['metricsPath', path.resolve],
  '--max-clusters': ['maxClusters', Number], '--min-precision': ['minPrecision', Number],
  '--min-judged': ['minJudgedSamples', Number], '--min-train-delta': ['minTrainDelta', Number],
};

export function parseCliArgs(argv) {
  const opts = { stage: 'all', offline: true, out: null, mdOut: null, beforePath: null, afterPath: null, corpusDir: null, metricsPath: null };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--offline') { opts.offline = true; continue; }
    if (a === '--online') { opts.offline = false; continue; }
    const eq = a.indexOf('=');
    const key = eq >= 0 ? a.slice(0, eq) : a;
    const spec = VALUE_FLAGS[key];
    if (!spec) throw new Error(`Unknown CLI argument: ${a}`);
    const raw = eq >= 0 ? a.slice(eq + 1) : argv[++i];
    if (raw === undefined) throw new Error(`Missing value for CLI argument: ${key}`);
    opts[spec[0]] = spec[1](raw);
  }
  return opts;
}

function main() {
  const report = runWeeklyFlywheel(parseCliArgs(process.argv.slice(2)));
  process.stdout.write(
    `[weekly-flywheel] verdict=${report.verdict} stage=${report.stage} offline=${report.offline} harvest=${report.stages.harvest.status} refine=${report.stages.refine.status} grade=${report.stages.grade.status}\n`,
  );
  if (report.verdict === 'BLOCKED') process.exit(1);
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) main();
