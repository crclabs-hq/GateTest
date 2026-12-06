'use strict';

/**
 * Hosted scan verdict classifier and summary formatter (ADR-029, GT-F.266).
 *
 * Three-state honesty: a hosted result is green ONLY when every applicable
 * check ran over every in-scope file with zero blocking findings. Any gap in
 * checks or unread files yields an amber partial state — never green. A paid
 * scan that could not read every file names the unread paths (bounded display
 * list with exact total) and attaches a deterministic free re-scan offer.
 */

const MAX_NAMED_UNREAD_FILES = 50;
const FREE_RESCAN_VALID_DAYS = 30;
const MISSING_REASON_FALLBACK = 'unspecified skip reason (defect)';
const FREE_RESCAN_REASON =
  'Paid scan could not read every file in scope; one free re-scan is offered within 30 days.';

const VERDICT_TONES = Object.freeze({ GREEN: 'green', AMBER: 'amber', RED: 'red' });
const VERDICT_STATES = Object.freeze({
  PASSED: 'passed',
  PASSED_WITH_NOT_CHECKED: 'passed_with_not_checked',
  BLOCKED: 'blocked',
  NOT_CHECKED: 'not_checked',
});
const TONE_SHAPES = Object.freeze({ green: '✓', amber: '◐', red: '✗' });

function toNonNegativeInt(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0;
  return Math.floor(value);
}

function pluralize(count, singular, pluralForm) {
  return `${count} ${count === 1 ? singular : (pluralForm || `${singular}s`)}`;
}

function normalizeNotCheckedItems(rawItems) {
  if (!Array.isArray(rawItems) || rawItems.length === 0) {
    return { items: [], missingReasonCount: 0 };
  }
  const items = [];
  let missingReasonCount = 0;
  for (const entry of rawItems) {
    if (entry === null || entry === undefined) continue;
    if (typeof entry === 'string') {
      const name = entry.trim();
      if (!name) continue;
      missingReasonCount += 1;
      items.push({ name, reason: MISSING_REASON_FALLBACK, code: null, missingReason: true });
      continue;
    }
    if (typeof entry !== 'object') continue;
    const rawName = entry.name || entry.module || entry.check || entry.id || '';
    const name = String(rawName).trim() || 'unnamed check';
    const rawReason = typeof entry.reason === 'string' ? entry.reason.trim() : '';
    const code = typeof entry.code === 'string' && entry.code.trim() ? entry.code.trim() : null;
    const missingReason = rawReason.length === 0;
    if (missingReason) missingReasonCount += 1;
    items.push({ name, reason: missingReason ? MISSING_REASON_FALLBACK : rawReason, code, missingReason });
  }
  return { items, missingReasonCount };
}

function normalizeUnreadFiles(rawFiles) {
  if (!Array.isArray(rawFiles) || rawFiles.length === 0) {
    return { namedUnreadList: [], unreadFileCount: 0, unreadFilesTruncated: false, truncatedCount: 0 };
  }
  const seen = new Set();
  for (const entry of rawFiles) {
    const rawPath = typeof entry === 'string'
      ? entry
      : (entry && typeof entry === 'object' && typeof entry.path === 'string' ? entry.path : '');
    const cleaned = rawPath.trim();
    if (cleaned) seen.add(cleaned);
  }
  const sorted = [...seen].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const unreadFileCount = sorted.length;
  const namedUnreadList = sorted.slice(0, MAX_NAMED_UNREAD_FILES);
  const truncatedCount = Math.max(0, unreadFileCount - namedUnreadList.length);
  return { namedUnreadList, unreadFileCount, unreadFilesTruncated: truncatedCount > 0, truncatedCount };
}

function buildFreeRescanPayload(isPaidScan, unreadFileCount) {
  if (!isPaidScan || unreadFileCount <= 0) {
    return { freeRescanOffered: false, freeRescanReason: null, freeRescanOffer: null };
  }
  return {
    freeRescanOffered: true,
    freeRescanReason: FREE_RESCAN_REASON,
    freeRescanOffer: {
      eligible: true,
      credits: 1,
      validDays: FREE_RESCAN_VALID_DAYS,
      reason: FREE_RESCAN_REASON,
      unreadFileCount,
      actionLabel: 'Re-scan free',
    },
  };
}

function buildAmberLabel(notCheckedCheckCount, unreadFileCount) {
  const total = notCheckedCheckCount + unreadFileCount;
  if (notCheckedCheckCount > 0 && unreadFileCount === 0) {
    return `Passed, with ${notCheckedCheckCount} not checked`;
  }
  if (notCheckedCheckCount === 0 && unreadFileCount > 0) {
    return `Passed, with ${unreadFileCount} not checked (${pluralize(unreadFileCount, 'unread file')})`;
  }
  const checkPart = pluralize(notCheckedCheckCount, 'check');
  const filePart = pluralize(unreadFileCount, 'unread file');
  return `Passed, with ${total} not checked (${checkPart}, ${filePart})`;
}

function resolveToneAndState(blockingCount, applicableChecks, notCheckedCheckCount, unreadFileCount) {
  if (blockingCount > 0) {
    return {
      tone: VERDICT_TONES.RED,
      state: VERDICT_STATES.BLOCKED,
      label: `Blocked — ${pluralize(blockingCount, 'blocking finding')}`,
      allApplicableChecksRan: false,
    };
  }
  if (applicableChecks === 0) {
    return {
      tone: VERDICT_TONES.AMBER,
      state: VERDICT_STATES.NOT_CHECKED,
      label: 'Not checked — 0 applicable checks ran',
      allApplicableChecksRan: false,
    };
  }
  if (notCheckedCheckCount > 0 || unreadFileCount > 0) {
    return {
      tone: VERDICT_TONES.AMBER,
      state: VERDICT_STATES.PASSED_WITH_NOT_CHECKED,
      label: buildAmberLabel(notCheckedCheckCount, unreadFileCount),
      allApplicableChecksRan: false,
    };
  }
  return {
    tone: VERDICT_TONES.GREEN,
    state: VERDICT_STATES.PASSED,
    label: 'Passed',
    allApplicableChecksRan: true,
  };
}

/**
 * Classify a hosted scan outcome into Green (complete pass), Amber (partial
 * pass or zero applicable checks), or Red (blocking findings).
 */
function classifyHostedVerdict(input = {}) {
  const safe = input && typeof input === 'object' ? input : {};
  const blockingCount = toNonNegativeInt(safe.blockingCount);
  const applicableChecks = toNonNegativeInt(safe.applicableChecks);
  const isPaidScan = Boolean(safe.isPaidScan);
  const { items: notCheckedReasons, missingReasonCount } = normalizeNotCheckedItems(safe.notCheckedItems);
  const { namedUnreadList, unreadFileCount, unreadFilesTruncated, truncatedCount } =
    normalizeUnreadFiles(safe.unreadFiles);
  const notCheckedCheckCount = notCheckedReasons.length;
  const notCheckedCount = notCheckedCheckCount + unreadFileCount;
  const core = resolveToneAndState(blockingCount, applicableChecks, notCheckedCheckCount, unreadFileCount);
  const rescan = buildFreeRescanPayload(isPaidScan, unreadFileCount);

  return {
    ...core,
    blockingCount,
    applicableChecks,
    notCheckedCount,
    notCheckedCheckCount,
    notCheckedReasons,
    missingReasonCount,
    unreadFiles: namedUnreadList,
    unreadFileCount,
    unreadFilesTruncated,
    truncatedCount,
    isPaidScan,
    ...rescan,
  };
}

/** Format a classified hosted verdict into a deterministic plain-text summary. */
function formatHostedVerdictSummary(verdict) {
  const v = verdict && typeof verdict === 'object' && typeof verdict.tone === 'string'
    ? verdict
    : classifyHostedVerdict({});
  const shape = TONE_SHAPES[v.tone] || TONE_SHAPES.amber;
  const lines = [`${shape} [${v.tone.toUpperCase()}] ${v.label}`];

  if (v.state === VERDICT_STATES.PASSED) {
    lines.push(`All ${pluralize(v.applicableChecks, 'applicable check')} ran with 0 blocking findings.`);
  } else if (v.state === VERDICT_STATES.BLOCKED) {
    lines.push(`Blocking findings: ${v.blockingCount}.`);
  } else if (v.state === VERDICT_STATES.NOT_CHECKED) {
    lines.push('0 applicable checks ran; result cannot be marked Passed.');
  }

  if (Array.isArray(v.notCheckedReasons) && v.notCheckedReasons.length > 0) {
    lines.push(`Not checked (${v.notCheckedReasons.length}):`);
    for (const item of v.notCheckedReasons) {
      lines.push(`- ${item.name}: ${item.reason}`);
    }
    if (v.missingReasonCount > 0) {
      lines.push(`Defect: ${pluralize(v.missingReasonCount, 'not-checked item')} lacked a skip reason.`);
    }
  }

  if (v.unreadFileCount > 0 && Array.isArray(v.unreadFiles)) {
    lines.push(`Unread files (${v.unreadFileCount}):`);
    for (const filePath of v.unreadFiles) lines.push(`- ${filePath}`);
    if (v.truncatedCount > 0) {
      lines.push(
        `Showing first ${v.unreadFiles.length} of ${v.unreadFileCount} unread files (${v.truncatedCount} additional paths omitted from summary).`,
      );
    }
  }

  if (v.freeRescanOffered && v.freeRescanOffer) {
    lines.push(
      `Free re-scan offered: ${v.freeRescanReason} (${pluralize(v.freeRescanOffer.credits, 'credit')}, valid ${v.freeRescanOffer.validDays} days).`,
    );
  }
  return lines.join('\n');
}

module.exports = {
  classifyHostedVerdict,
  formatHostedVerdictSummary,
  MAX_NAMED_UNREAD_FILES,
  FREE_RESCAN_VALID_DAYS,
  MISSING_REASON_FALLBACK,
  VERDICT_TONES,
  VERDICT_STATES,
};
