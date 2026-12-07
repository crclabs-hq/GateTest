/**
 * Confidence-calibrator trainer (Wave 6 / GT-F.9).
 *
 * Reads finding_dismissals through the canonical honest store loader
 * (`src/core/trainer-calibrator-loader.js` + `dismissals-reader.js`) and
 * recommends per-rule severity downgrades with calibrated weights when a rule
 * is consistently dismissed as noise. Missing, non-Neon, unreadable, corrupt,
 * or fixture-polluted stores surface as NOT CHECKED with exact reasons — never
 * a silent clean zero.
 *
 * Output: ~/.gatetest/trainers/confidence-calibrator-latest.json
 * Stdout: human-readable markdown summary.
 */

'use strict';

const { notCheckedLines, createWarnOnce, runTrainerCli } = require('./not-checked.js');
const {
  loadDismissalsStore,
  computeCalibratedWeight,
  loadCalibrationStore,
  applyCalibratedConfidence,
  evaluateTrainerNightlyHonesty,
} = require('../../../../src/core/trainer-calibrator-loader.js');

const MIN_UNIQUE_IPS_FOR_FP_DOWNGRADE = 3;
const FP_THRESHOLD = 0.5;
const MIN_UNIQUE_IPS_FOR_SUPPRESS_MARKER = 5;
const SUPPRESS_THRESHOLD = 0.7;
const MIN_UNIQUE_IPS_FOR_BROAD_REVIEW = 10;
const MAX_RECOMMENDATIONS = 50;

const warnOnce = createWarnOnce('confidence-calibrator');

function ratioOf(reasonBreakdown, reasons) {
  if (!reasonBreakdown || typeof reasonBreakdown !== 'object') return 0;
  const pos = (v) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);
  const total = Object.values(reasonBreakdown).reduce((s, n) => s + pos(n), 0);
  if (total === 0) return 0;
  return reasons.reduce((s, r) => s + pos(reasonBreakdown[r]), 0) / total;
}

function classifyRule(stat) {
  if (!stat || typeof stat !== 'object') return null;
  const ips = stat.uniqueIps || 0;
  const breakdown = stat.reasonBreakdown || {};
  const rawFp = ratioOf(breakdown, ['false-positive']);
  const rawSuppress = ratioOf(breakdown, ['intended', 'wont-fix', 'test-only', 'deprecated']);
  const fpRatio = Number(rawFp.toFixed(2));
  const suppressibleRatio = Number(rawSuppress.toFixed(2));

  // Highest-severity recommendation wins — check broadest signal first.
  if (ips >= MIN_UNIQUE_IPS_FOR_BROAD_REVIEW) {
    return {
      kind: 'reviewer-attention',
      reason: `${stat.totalDismissals} dismissals from ${ips} distinct customers — rule is being widely suppressed, requires review`,
      fpRatio,
      suppressibleRatio,
      weight: computeCalibratedWeight({ fpRatio, suppressibleRatio }),
    };
  }
  if (ips >= MIN_UNIQUE_IPS_FOR_SUPPRESS_MARKER && rawSuppress > SUPPRESS_THRESHOLD) {
    return {
      kind: 'add-suppression-marker',
      reason: `${(rawSuppress * 100).toFixed(0)}% of dismissals are intended / wont-fix / test-only / deprecated across ${ips} customers — add a documented suppression marker (e.g. \`// rule-ok\`)`,
      suppressibleRatio,
      weight: computeCalibratedWeight({ suppressibleRatio }),
    };
  }
  if (ips >= MIN_UNIQUE_IPS_FOR_FP_DOWNGRADE && rawFp > FP_THRESHOLD) {
    return {
      kind: 'downgrade-severity',
      reason: `${(rawFp * 100).toFixed(0)}% of dismissals flagged as false-positive across ${ips} customers — consider downgrading severity`,
      fpRatio,
      weight: computeCalibratedWeight({ fpRatio }),
    };
  }
  return null;
}

async function calibrate(opts = {}) {
  const sinceDays = opts.sinceDays || 90;
  const loaded = await loadDismissalsStore({
    ...opts,
    sinceDays,
    warnOnce,
    makeDefaultReader: (o) => require('./dismissals-reader.js').makeStatsByRule(o),
  });

  const recommendations = [];
  for (const stat of loaded.stats) {
    const recom = classifyRule(stat);
    if (recom) {
      recommendations.push({
        rule: stat.rule,
        ...recom,
        totalDismissals: stat.totalDismissals,
        uniqueScans: stat.uniqueScans,
        uniqueIps: stat.uniqueIps,
        reasonBreakdown: stat.reasonBreakdown,
        firstSeenAt: stat.firstSeenAt,
        lastSeenAt: stat.lastSeenAt,
      });
      if (recommendations.length >= MAX_RECOMMENDATIONS) break;
    }
  }

  const fromStore = loaded.loadedStore;
  const report = {
    generatedAt: new Date().toISOString(),
    sinceDays,
    status: loaded.status,
    notChecked: loaded.notChecked,
    rulesAnalysed: fromStore ? (fromStore.ruleCount || 0) : loaded.stats.length,
    sampleCount: fromStore ? (fromStore.sampleCount || 0) : loaded.stats.reduce((sum, s) => sum + s.totalDismissals, 0),
    recommendations,
    byKind: {
      'reviewer-attention': recommendations.filter((r) => r.kind === 'reviewer-attention').length,
      'add-suppression-marker': recommendations.filter((r) => r.kind === 'add-suppression-marker').length,
      'downgrade-severity': recommendations.filter((r) => r.kind === 'downgrade-severity').length,
    },
    fixtureRecordsExcluded: loaded.fixtureRecordsExcluded,
    corruptRecordsExcluded: loaded.corruptRecordsExcluded,
  };
  if (fromStore) report.calibration = fromStore.calibration;
  return report;
}

function renderMarkdown(report) {
  const lines = [
    '# Confidence Calibrator — Nightly Recommendations',
    '',
    `_Generated ${report.generatedAt} — looking back ${report.sinceDays} days_`,
    '',
    `Rules analysed: **${report.rulesAnalysed}**. Recommendations: **${report.recommendations.length}** (reviewer-attention: ${report.byKind['reviewer-attention']}, suppression-marker: ${report.byKind['add-suppression-marker']}, downgrade: ${report.byKind['downgrade-severity']}).`,
    '',
    ...notCheckedLines(report.notChecked),
  ];

  if (report.recommendations.length === 0 && (report.notChecked || []).length > 0) {
    lines.push('_NOT CHECKED: no dismissals were read (reason above), so "no recommendations" is not known._');
    return lines.join('\n');
  }
  if (report.recommendations.length === 0) {
    lines.push('_No actionable suppression patterns: finding_dismissals were read and no rule has accumulated enough customer feedback to recommend a change._');
    return lines.join('\n');
  }

  lines.push('| Rule | Recommendation | Dismissals | Unique IPs | Reason |');
  lines.push('| --- | --- | --- | --- | --- |');
  for (const r of report.recommendations) {
    lines.push(`| \`${r.rule}\` | ${r.kind} | ${r.totalDismissals} | ${r.uniqueIps} | ${r.reason.slice(0, 120).replace(/\|/g, '\\|')} |`);
  }
  return lines.join('\n');
}

if (require.main === module) {
  runTrainerCli({ run: calibrate, renderMarkdown, latestFilename: 'confidence-calibrator-latest.json', warnOnce });
}

module.exports = {
  calibrate,
  renderMarkdown,
  loadCalibrationStore,
  applyCalibratedConfidence,
  evaluateTrainerNightlyHonesty,
  _classifyRule: classifyRule,
  _ratioOf: ratioOf,
  MIN_UNIQUE_IPS_FOR_FP_DOWNGRADE,
  FP_THRESHOLD,
  MIN_UNIQUE_IPS_FOR_SUPPRESS_MARKER,
  SUPPRESS_THRESHOLD,
  MIN_UNIQUE_IPS_FOR_BROAD_REVIEW,
};
