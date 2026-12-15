'use strict';
/** Single free-scan grading definition: only blocking findings fail; warnings are capped; pure and deterministic. */
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { scoreToGrade, partialPhrase } = require('./health-score');
const { engineVerdictOf, moduleWasChecked } = require('./free-suite');

const BLOCKING_FIRST_PENALTY = 30;
const BLOCKING_EXTRA_PENALTY = 8;
const WARNING_PENALTY_CAP = 20;
const WARNING_PENALTY_SCALE = 8;
const NON_FAILING_SCORE = 75;
const GRADE_COLORS = Object.freeze({
  A: '#22c55e',
  B: '#0d9488',
  C: '#eab308',
  D: '#f97316',
  F: '#ef4444',
});
const NOT_CHECKED_COLOR = '#6b7280';
const PARTIAL_COLOR = '#f59e0b';
const ZERO_COUNTS = Object.freeze({ blocking: 0, held: 0, warnings: 0, info: 0, total: 0 });

/** @param {string|null|undefined} grade @param {'complete'|'partial'|'none'|'unknown'} state */
function gradeBandColor(grade, state) {
  if (state === 'none') return NOT_CHECKED_COLOR;
  const own = GRADE_COLORS[/** @type {'A'} */ (grade)];
  if (!own) return NOT_CHECKED_COLOR;
  if (state === 'complete' || grade === 'D' || grade === 'F') return own;
  return PARTIAL_COLOR;
}

function nonNegInt(n) {
  return typeof n === 'number' && Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
}

function normaliseCounts(counts) {
  const c = counts || {};
  const out = {
    blocking: nonNegInt(c.blocking),
    held: nonNegInt(c.held),
    warnings: nonNegInt(c.warning),
    info: nonNegInt(c.info),
    total: 0,
  };
  out.total = out.blocking + out.held + out.warnings + out.info;
  return out;
}

function warningPenalty(warnings) {
  if (warnings <= 0) return 0;
  return Math.min(WARNING_PENALTY_CAP, Math.round(Math.log10(1 + warnings) * WARNING_PENALTY_SCALE));
}

function blockingPenalty(blocking) {
  if (blocking <= 0) return 0;
  return BLOCKING_FIRST_PENALTY + (blocking - 1) * BLOCKING_EXTRA_PENALTY;
}

function formatFindingCounts(counts) {
  const held = nonNegInt(counts.held);
  const parts = [`${counts.blocking} blocking`];
  if (held > 0) parts.push(`${held} error${held === 1 ? '' : 's'} not blocking`);
  parts.push(`${counts.warnings} warning${counts.warnings === 1 ? '' : 's'}`);
  if (counts.info > 0) parts.push(`${counts.info} info`);
  return parts.join(' · ');
}

const ungradedResult = (c, countLabel, summary) => ({
  score: null, grade: '—', gradeColor: NOT_CHECKED_COLOR,
  blocking: c.blocking, held: c.held, warnings: c.warnings, info: c.info, total: c.total,
  notChecked: true, countLabel, summary,
});

function computeScanGrade(input) {
  const list = Array.isArray(input && input.modules) ? input.modules : [];
  const ran = list.filter(moduleWasChecked);
  const notCheckedCount = list.length - ran.length;
  const counts = normaliseCounts(input && input.counts);
  const countLabel = formatFindingCounts(counts);

  const cut = input && input.cut;
  if (cut && (cut.status === 'PARTIAL' || cut.status === 'NOT_CHECKED')) {
    const summary = typeof cut.sentence === 'string' && cut.sentence ? cut.sentence
      : (cut.status === 'NOT_CHECKED' ? 'Not checked — the time budget ran out before any module started.' : 'Partial — the time budget ran out before every module started.');
    return ungradedResult(counts, countLabel, summary);
  }
  if (ran.length === 0) return ungradedResult(ZERO_COUNTS, countLabel, 'Not checked — no module produced a result.');
  if (input && Object.prototype.hasOwnProperty.call(input, 'engineUsed')) {
    const engine = engineVerdictOf(input.engineUsed);
    if (!engine.engine) return ungradedResult(counts, countLabel, `Cannot tell — not the engine. ${engine.note}`);
  }

  const score = Math.max(0, Math.min(100, 100 - blockingPenalty(counts.blocking) - warningPenalty(counts.held + counts.warnings)));
  const grade = scoreToGrade(score);
  let summary;
  if (counts.blocking > 0) {
    const heldPart = counts.held > 0 ? `${counts.held} error${counts.held === 1 ? '' : 's'} not blocking and ` : '';
    summary = `Grade ${grade} — ${counts.blocking} blocking finding${counts.blocking === 1 ? '' : 's'} set the grade. ${heldPart}${counts.warnings} warning${counts.warnings === 1 ? '' : 's'} counted but not blocking.`;
  } else if (counts.held + counts.warnings > 0) {
    summary = `Grade ${grade} — no blocking findings. ${countLabel} counted; nothing here fails the gate.`;
  } else {
    summary = `Grade ${grade} — no findings from the modules that ran.`;
  }
  if (notCheckedCount > 0) summary = `${partialPhrase(grade, notCheckedCount)} — ${summary}`;

  return {
    score, grade, gradeColor: gradeBandColor(grade, notCheckedCount > 0 ? 'partial' : 'complete'),
    notCheckedCount, blocking: counts.blocking, held: counts.held, warnings: counts.warnings,
    info: counts.info, total: counts.total, notChecked: false, countLabel, summary,
  };
}

const SOURCE_LABELS = Object.freeze({
  archive: 'default-branch archive read over HTTPS (no clone)',
  'archive-anonymous': 'public default-branch archive read over HTTPS (no clone)',
  'gitlab-archive': 'public default-branch archive read over HTTPS (no clone)',
  api: 'default-branch tree read via the GitHub API (no clone)',
});

function seconds(ms) {
  return typeof ms === 'number' && Number.isFinite(ms) && ms >= 0 ? `${(ms / 1000).toFixed(1)}s` : null;
}

function describeScanScope(scope) {
  const s = scope || {};
  const analysed = nonNegInt(s.filesAnalysed);
  const inRepo = nonNegInt(s.filesInRepo);
  const sourceLabel = (s.source && SOURCE_LABELS[s.source]) || 'default-branch read over HTTPS (no clone)';
  const filePart = inRepo > 0
    ? `scanned ${analysed.toLocaleString('en-US')} of ${inRepo.toLocaleString('en-US')} files`
    : `scanned ${analysed.toLocaleString('en-US')} file${analysed === 1 ? '' : 's'}`;
  const parts = [`${filePart} from the ${sourceLabel}`];
  const fetchS = seconds(s.fetchMs);
  const engineS = seconds(s.engineMs);
  if (fetchS) parts.push(`${fetchS} fetch`);
  if (engineS) parts.push(`${engineS} engine time`);
  if (s.truncated) parts.push('file cap reached — findings in the remaining files are not reported');
  return parts.join(' · ');
}

function formatResultHeader(meta) {
  const m = meta || {};
  const slug = m.repoSlug || 'unknown repository';
  const sha = typeof m.commitSha === 'string' && /^[0-9a-f]{7,40}$/i.test(m.commitSha)
    ? m.commitSha.slice(0, 7)
    : null;
  const reason = typeof m.shaReason === 'string' && m.shaReason.trim() ? m.shaReason.trim() : null;
  const notResolved = reason ? `commit not resolved: ${reason}` : 'commit not resolved';
  const head = sha
    ? `${slug} @ ${sha}${m.branch ? ` (${m.branch})` : ''}`
    : `${slug} @ ${notResolved}${m.branch ? ` (${m.branch})` : ''}`;
  const parts = [head];
  parts.push(m.scannedAt ? `scanned ${m.scannedAt}` : 'scan time not recorded');
  parts.push(m.scanId ? `report ${m.scanId}` : 'report id not issued');
  return parts.join(' · ');
}

function computeCoverage(scanned, total) {
  const s = typeof scanned === 'number' && Number.isFinite(scanned) && scanned >= 0 ? Math.round(scanned) : 0;
  const t = typeof total === 'number' && Number.isFinite(total) && total >= 0 ? Math.round(total) : 0;
  return { scanned: s, total: t, partial: t > 0 && s < t };
}

function coverageQualifier(coverage) {
  const c = coverage || {};
  if (!c.partial) return '';
  return ` on ${Number(c.scanned).toLocaleString('en-US')} of ${Number(c.total).toLocaleString('en-US')} files`;
}

function formatDurationHeadline(timing) {
  const t = timing || {};
  const wallMs = typeof t.wallMs === 'number' && Number.isFinite(t.wallMs) && t.wallMs >= 0 ? t.wallMs : null;
  const engineMs = typeof t.engineMs === 'number' && Number.isFinite(t.engineMs) && t.engineMs >= 0 ? t.engineMs : null;
  const fetchMs = typeof t.fetchMs === 'number' && Number.isFinite(t.fetchMs) && t.fetchMs >= 0 ? t.fetchMs : null;
  const clientMs = typeof t.clientMs === 'number' && Number.isFinite(t.clientMs) && t.clientMs >= 0 ? t.clientMs : null;

  const splitParts = [];
  if (fetchMs !== null) splitParts.push(`${(fetchMs / 1000).toFixed(1)}s fetch`);
  if (engineMs !== null) splitParts.push(`${(engineMs / 1000).toFixed(1)}s engine time`);
  const split = splitParts.length > 0 ? splitParts.join(' · ') : null;

  if (wallMs !== null) {
    const serverHeadline = `${(wallMs / 1000).toFixed(1)}s`;
    if (clientMs !== null) {
      const clientHeadline = `${(clientMs / 1000).toFixed(1)}s`;
      return {
        headline: serverHeadline,
        headlineLabel: 'server time',
        clientHeadline,
        combined: `Scan took ${serverHeadline} on the server, ${clientHeadline} in your browser`,
        split,
      };
    }
    return { headline: serverHeadline, headlineLabel: 'server time', clientHeadline: null, combined: null, split };
  }
  if (engineMs !== null) {
    return {
      headline: `${(engineMs / 1000).toFixed(1)}s`,
      headlineLabel: 'engine time only',
      clientHeadline: null,
      combined: null,
      split: fetchMs !== null ? split : null,
    };
  }
  return { headline: 'not recorded', headlineLabel: 'duration not recorded', clientHeadline: null, combined: null, split: null };
}

module.exports = {
  BLOCKING_FIRST_PENALTY, BLOCKING_EXTRA_PENALTY, WARNING_PENALTY_CAP, WARNING_PENALTY_SCALE,
  NON_FAILING_SCORE, GRADE_COLORS, NOT_CHECKED_COLOR, PARTIAL_COLOR, gradeBandColor, SOURCE_LABELS,
  normaliseCounts, warningPenalty, blockingPenalty, formatFindingCounts, computeScanGrade,
  describeScanScope, formatResultHeader, computeCoverage, coverageQualifier, formatDurationHeadline,
};
