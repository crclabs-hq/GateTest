'use strict';

/**
 * THE free-scan grade — one definition, imported.
 *
 * Before this file (measured 2026-09-22 against expressjs/express), the free
 * repo scan graded on "how many modules came back failed" and then subtracted
 * 3 points per finding regardless of severity:
 *
 *     base    = passed / total * 100          // 2 of 4 modules → 50
 *     penalty = min(50, findings * 3)         // 71 warnings    → 50
 *     score   = 0  →  Grade F
 *
 * Every one of those 71 findings was a WARNING (a legacy `var`, a console.log
 * in `examples/*.js`). Nothing in that repository blocks a release, the gate
 * would have passed it, and the homepage precision table says so — but the
 * free scan told a first-time reader "Grade F, 0/100". Two surfaces, two
 * answers, and the wrong one was the one a stranger saw first.
 *
 * The rule here is the gate's rule (gate-verdict.js): only ERROR-severity
 * findings block. Warnings are counted, shown, and named — they cost a small,
 * capped amount that can never on its own push a result out of the
 * non-failing band. One blocking finding always does.
 *
 *   0 errors, any number of warnings  →  score >= 80  →  B or better
 *   1 error,  no warnings             →  score == 70  →  C
 *
 * Pure. Deterministic. No I/O. The letter scale is health-score.js's
 * scoreToGrade so the free scan, the badge and the paid report cannot drift.
 */

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { scoreToGrade, partialPhrase } = require('./health-score');
const { engineVerdictOf, moduleWasChecked } = require('./free-suite');

/** First blocking finding costs this; it alone drops the result below B. */
const BLOCKING_FIRST_PENALTY = 30;
/** Each additional blocking finding. */
const BLOCKING_EXTRA_PENALTY = 8;
/** Warnings can never cost more than this in total — the reason 71 warnings
 *  cannot produce an F. 100 - 20 = 80, which is inside the B band. */
const WARNING_PENALTY_CAP = 20;
/** log10 scale: 1 warning ≈ 2, 10 ≈ 8, 71 ≈ 15, 1000+ ≈ 20 (capped). */
const WARNING_PENALTY_SCALE = 8;

/** Lowest score that still counts as a non-failing result (scoreToGrade's B). */
const NON_FAILING_SCORE = 75;

const GRADE_COLORS = Object.freeze({
  A: '#22c55e',
  B: '#0d9488',
  C: '#eab308',
  D: '#f97316',
  F: '#ef4444',
});
/** Used when nothing was checked — grey, never a green tick (Doctrine #6). */
const NOT_CHECKED_COLOR = '#6b7280';
/** Amber: a passing grade over checks that did not all run (never green). */
const PARTIAL_COLOR = '#f59e0b';

/**
 * THE colour of a grade band given its completeness state — one definition
 * (Doctrine #4) for the free-scan ring, the site card and the e-mail digest.
 * Green/teal only for `complete`; a failing D/F keeps its own colour even when
 * partial or unknown; `none` is grey; `partial` and `unknown` (no coverage
 * data: it cannot be called complete) are amber, never green.
 *
 * @param {string|null|undefined} grade
 * @param {'complete'|'partial'|'none'|'unknown'} state
 * @returns {string}
 */
function gradeBandColor(grade, state) {
  if (state === 'none') return NOT_CHECKED_COLOR;
  const own = GRADE_COLORS[/** @type {'A'} */ (grade)];
  if (!own) return NOT_CHECKED_COLOR;
  if (state === 'complete' || grade === 'D' || grade === 'F') return own;
  return PARTIAL_COLOR;
}

/** @param {unknown} n */
function nonNegInt(n) {
  return typeof n === 'number' && Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
}

/**
 * Band counts in the shape the grade reads. `counts` comes from the severity
 * map (`countBands` over the engine's ranked findings) — never from which
 * module reported a finding. Until 2026-10-15 this file kept its own
 * per-MODULE table (`codeQuality` → warning), which is how one console.log
 * was a warning on /playground, info on the preview and an error in the CLI.
 *
 * @param {{blocking?:number, held?:number, warning?:number, info?:number}|null|undefined} counts
 */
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

/** @param {number} warnings */
function warningPenalty(warnings) {
  if (warnings <= 0) return 0;
  return Math.min(WARNING_PENALTY_CAP, Math.round(Math.log10(1 + warnings) * WARNING_PENALTY_SCALE));
}

/** @param {number} blocking */
function blockingPenalty(blocking) {
  if (blocking <= 0) return 0;
  return BLOCKING_FIRST_PENALTY + (blocking - 1) * BLOCKING_EXTRA_PENALTY;
}

/**
 * "0 blocking · 71 warnings" — both numbers, always, so a reader never has to
 * work out which of them produced the grade. Held errors and info are named
 * when there are any, in the severity map's own words.
 * @param {{blocking:number, held?:number, warnings:number, info:number}} counts
 */
function formatFindingCounts(counts) {
  const held = nonNegInt(counts.held);
  const parts = [`${counts.blocking} blocking`];
  if (held > 0) parts.push(`${held} error${held === 1 ? '' : 's'} not blocking`);
  parts.push(`${counts.warnings} warning${counts.warnings === 1 ? '' : 's'}`);
  if (counts.info > 0) parts.push(`${counts.info} info`);
  return parts.join(' · ');
}

/**
 * The free suite's grade. Only BLOCKING findings fail it (the gate's rule);
 * held errors and warnings cost a small, capped amount; info costs nothing.
 *
 * A run the ENGINE did not judge (`engineUsed` given and not "cli": the
 * dispatcher fell back to the in-memory runTier) gets no grade — the third
 * state, with the reason — because that scanner judges some files by name,
 * not content, and its verdict must never wear the engine's (Doctrine #6;
 * /playground on expressjs/express, 2026-10-16: a fallback run graded D on a
 * config-only .npmrc the engine judges clean). Omit `engineUsed` only where
 * the caller has no engine to name.
 *
 * @param {{
 *   modules: Array<{name?:string, status?:string}>,
 *   counts: {blocking?:number, held?:number, warning?:number, info?:number},
 *   engineUsed?: string|null,
 *   cut?: {status:string, sentence?:string}|null,
 * }} input  `counts` from the severity map over the engine's findings; `cut` the budget cut (gate-verdict.js partialSummaryOf)
 * @returns {{
 *   score: number|null,
 *   grade: string,
 *   gradeColor: string,
 *   blocking: number,
 *   held: number,
 *   warnings: number,
 *   info: number,
 *   total: number,
 *   notChecked: boolean,
 *   countLabel: string,
 *   summary: string,
 * }}
 */
function computeScanGrade(input) {
  const list = Array.isArray(input && input.modules) ? input.modules : [];
  // The module card's predicate (free-suite.js): one definition of "produced a result".
  const ran = list.filter(moduleWasChecked);
  const notCheckedCount = list.length - ran.length;
  const counts = normaliseCounts(input && input.counts);
  const countLabel = formatFindingCounts(counts);

  // A run the time budget cut short (GT-3.12; `input.cut` is gate-verdict.js
  // `partialSummaryOf`) gets no grade: a letter over modules that never
  // started is a grade for a scan that did not happen. The findings of the
  // modules that ran are still counted and shown; the summary is the one
  // sentence every other surface prints.
  const cut = input && input.cut;
  if (cut && (cut.status === 'PARTIAL' || cut.status === 'NOT_CHECKED')) {
    return {
      score: null,
      grade: '—',
      gradeColor: NOT_CHECKED_COLOR,
      blocking: counts.blocking,
      held: counts.held,
      warnings: counts.warnings,
      info: counts.info,
      total: counts.total,
      notChecked: true,
      countLabel,
      summary: typeof cut.sentence === 'string' && cut.sentence
        ? cut.sentence
        : (cut.status === 'NOT_CHECKED' ? 'Not checked — the time budget ran out before any module started.' : 'Partial — the time budget ran out before every module started.'),
    };
  }

  // Doctrine #1's third state. No module produced a result, so there is no
  // grade — say so rather than printing an F nobody earned.
  if (ran.length === 0) {
    return {
      score: null,
      grade: '—',
      gradeColor: NOT_CHECKED_COLOR,
      blocking: 0,
      held: 0,
      warnings: 0,
      info: 0,
      total: 0,
      notChecked: true,
      countLabel,
      summary: 'Not checked — no module produced a result.',
    };
  }

  if (input && Object.prototype.hasOwnProperty.call(input, 'engineUsed')) {
    const engine = engineVerdictOf(input.engineUsed);
    if (!engine.engine) {
      return {
        score: null,
        grade: '—',
        gradeColor: NOT_CHECKED_COLOR,
        blocking: counts.blocking,
        held: counts.held,
        warnings: counts.warnings,
        info: counts.info,
        total: counts.total,
        notChecked: true,
        countLabel,
        summary: `Cannot tell — not the engine. ${engine.note}`,
      };
    }
  }

  const score = Math.max(
    0,
    Math.min(100, 100 - blockingPenalty(counts.blocking) - warningPenalty(counts.held + counts.warnings))
  );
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
  if (notCheckedCount > 0) {
    summary = `${partialPhrase(grade, notCheckedCount)} — ${summary}`;
  }

  return {
    score,
    grade,
    // Green/teal only when every module ran; a failing grade keeps its own colour.
    gradeColor: gradeBandColor(grade, notCheckedCount > 0 ? 'partial' : 'complete'),
    notCheckedCount,
    blocking: counts.blocking,
    held: counts.held,
    warnings: counts.warnings,
    info: counts.info,
    total: counts.total,
    notChecked: false,
    countLabel,
    summary,
  };
}

/** Where the bytes came from, in the reader's words. Never "clone". */
const SOURCE_LABELS = Object.freeze({
  archive: 'default-branch archive read over HTTPS (no clone)',
  'archive-anonymous': 'public default-branch archive read over HTTPS (no clone)',
  'gitlab-archive': 'public default-branch archive read over HTTPS (no clone)',
  api: 'default-branch tree read via the GitHub API (no clone)',
});

/** @param {number|null|undefined} ms */
function seconds(ms) {
  return typeof ms === 'number' && Number.isFinite(ms) && ms >= 0 ? `${(ms / 1000).toFixed(1)}s` : null;
}

/**
 * One sentence saying what the free scan actually did, so a 0.1s number is
 * never read as a full-repository clone-and-build.
 *
 * @param {{
 *   filesAnalysed?: number|null,
 *   filesInRepo?: number|null,
 *   source?: string|null,
 *   truncated?: boolean,
 *   engineMs?: number|null,
 *   fetchMs?: number|null,
 * }} scope
 */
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

/**
 * `expressjs/express @ 4f1e2ab (main) · scanned <ISO> · report scn_…`
 *
 * A sha we did not resolve says so — and, since 2026-09-22, WHY: before this,
 * every failure (rate-limited, 404, no token, timeout) collapsed to the same
 * bare "commit not resolved" with no way for a reader to tell an outage from
 * a typo'd repo. `shaReason` is the resolver's own explanation
 * (gluecron-client's `resolveBaseBranchSha`); nothing here is a guess.
 *
 * @param {{ repoSlug?: string, commitSha?: string|null, shaReason?: string|null,
 *           branch?: string|null, scannedAt?: string|null, scanId?: string|null }} meta
 */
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

/**
 * Coverage fraction — ONE definition (Doctrine #4), always
 * `{scanned, total, partial}`. `total` of 0 means "unknown", never "100%" —
 * partial is only ever asserted when we actually know a smaller total exists.
 *
 * @param {number|null|undefined} scanned
 * @param {number|null|undefined} total
 */
function computeCoverage(scanned, total) {
  const s = typeof scanned === 'number' && Number.isFinite(scanned) && scanned >= 0 ? Math.round(scanned) : 0;
  const t = typeof total === 'number' && Number.isFinite(total) && total >= 0 ? Math.round(total) : 0;
  return { scanned: s, total: t, partial: t > 0 && s < t };
}

/**
 * " on 50 of 214 files" appended to the grade line when coverage is partial;
 * '' when the scan covered everything (or coverage is unknown) — the control
 * pair Doctrine #3 wants: full coverage never carries the qualifier, partial
 * coverage always does.
 *
 * @param {{scanned:number, total:number, partial:boolean}|null|undefined} coverage
 */
function coverageQualifier(coverage) {
  const c = coverage || {};
  if (!c.partial) return '';
  return ` on ${Number(c.scanned).toLocaleString('en-US')} of ${Number(c.total).toLocaleString('en-US')} files`;
}

/**
 * The headline duration a stranger reads first. Before 2026-09-22 the free
 * scan printed only the engine-time half of the fetch/engine split (e.g.
 * "0.9s") as if it were the whole request's duration, understating the real
 * wall clock (fetch + engine + overhead, e.g. 8.2s) by 40-55%. Wall clock
 * (`wallMs`) became the headline that day, labelled honestly.
 *
 * Issue #662: even `wallMs` is measured inside the Node handler, so TLS/proxy
 * time before the request reaches Node and transfer/render time after the
 * response leaves it are still invisible to it — no server-side timer can
 * close that gap. So `wallMs` is now labelled "server time" (never "wall
 * clock", which implied it was the whole request) and, when the caller also
 * supplies `clientMs` — a browser `performance.now()` measurement from the
 * scan button click to the report rendering (website/app/playground/page.tsx)
 * — both numbers are shown: the customer's own stopwatch matches the browser
 * number by construction. `clientMs` is never computed here; it is added by
 * the client after this function's caller already has its server timing.
 *
 * @param {{wallMs?: number|null, fetchMs?: number|null, engineMs?: number|null, clientMs?: number|null}} timing
 * @returns {{ headline: string, headlineLabel: string, split: string|null, clientHeadline: string|null, combined: string|null }}
 */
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
    // No client measurement — an old share link from before #662, or a
    // caller that never ran in a browser. Show only the server number,
    // labelled honestly rather than implying it's the whole experience.
    return { headline: serverHeadline, headlineLabel: 'server time', clientHeadline: null, combined: null, split };
  }
  // No wall-clock measurement made it through — fall back to the split, but
  // say so explicitly: an engine-only number must never be read as the whole
  // request the way the old unlabelled "0.1s" was.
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
  BLOCKING_FIRST_PENALTY,
  BLOCKING_EXTRA_PENALTY,
  WARNING_PENALTY_CAP,
  WARNING_PENALTY_SCALE,
  NON_FAILING_SCORE,
  GRADE_COLORS,
  NOT_CHECKED_COLOR,
  PARTIAL_COLOR,
  gradeBandColor,
  SOURCE_LABELS,
  normaliseCounts,
  warningPenalty,
  blockingPenalty,
  formatFindingCounts,
  computeScanGrade,
  describeScanScope,
  formatResultHeader,
  computeCoverage,
  coverageQualifier,
  formatDurationHeadline,
};
