'use strict';

const { describe, expect, test } = require('bun:test');
const {
  DEFAULT_MAX_COMMENT_ITEMS,
  MAX_COMMENT_ITEMS_CEILING,
  resolveCommentCap,
  isStyleNit,
  isActionableFinding,
  formatOmittedSummary,
  applyCommentBudget,
  decideCommentAction,
} = require('../pr-comment-budget');

describe('pr-comment-budget constants', () => {
  test('exports expected default cap and ceiling', () => {
    expect(DEFAULT_MAX_COMMENT_ITEMS).toBe(15);
    expect(MAX_COMMENT_ITEMS_CEILING).toBe(20);
  });
});

describe('resolveCommentCap', () => {
  test('returns default cap for missing, non-finite, or non-positive inputs', () => {
    expect(resolveCommentCap()).toBe(15);
    expect(resolveCommentCap(undefined)).toBe(15);
    expect(resolveCommentCap(null)).toBe(15);
    expect(resolveCommentCap(0)).toBe(15);
    expect(resolveCommentCap(-3)).toBe(15);
    expect(resolveCommentCap(NaN)).toBe(15);
    expect(resolveCommentCap(Infinity)).toBe(15);
    expect(resolveCommentCap(-Infinity)).toBe(15);
    expect(resolveCommentCap('not-a-number')).toBe(15);
    expect(resolveCommentCap('')).toBe(15);
  });

  test('floors positive numbers and clamps to ceiling', () => {
    expect(resolveCommentCap(1)).toBe(1);
    expect(resolveCommentCap(7.9)).toBe(7);
    expect(resolveCommentCap('12')).toBe(12);
    expect(resolveCommentCap(20)).toBe(20);
    expect(resolveCommentCap(21)).toBe(20);
    expect(resolveCommentCap(500)).toBe(20);
  });
});

describe('isStyleNit', () => {
  test('returns false for non-objects and blocking findings', () => {
    expect(isStyleNit(null)).toBe(false);
    expect(isStyleNit(undefined)).toBe(false);
    expect(isStyleNit('info')).toBe(false);
    expect(isStyleNit({ severity: 'info', blocking: true })).toBe(false);
    expect(isStyleNit({ styleNit: true, blocking: true })).toBe(false);
    expect(isStyleNit({ severity: 'warning', category: 'formatting', blocking: true })).toBe(false);
  });

  test('detects style-nit severities and explicit styleNit flag', () => {
    expect(isStyleNit({ severity: 'info' })).toBe(true);
    expect(isStyleNit({ severity: 'NOTE' })).toBe(true);
    expect(isStyleNit({ severity: ' style ' })).toBe(true);
    expect(isStyleNit({ severity: 'warning', styleNit: true })).toBe(true);
    expect(isStyleNit({ severity: 'error', styleNit: true })).toBe(true);
  });

  test('detects style-nit categories unless severity is error, critical, or blocker', () => {
    expect(isStyleNit({ severity: 'warning', category: 'style' })).toBe(true);
    expect(isStyleNit({ severity: 'minor', category: 'NIT' })).toBe(true);
    expect(isStyleNit({ severity: 'low', kind: ' formatting ' })).toBe(true);
    expect(isStyleNit({ category: 'style' })).toBe(true);

    expect(isStyleNit({ severity: 'error', category: 'style' })).toBe(false);
    expect(isStyleNit({ severity: 'critical', category: 'formatting' })).toBe(false);
    expect(isStyleNit({ severity: 'blocker', kind: 'nit' })).toBe(false);
    expect(isStyleNit({ severity: 'warning', category: 'security' })).toBe(false);
  });
});

describe('isActionableFinding', () => {
  test('rejects invalid, passed, suppressed, duplicate, and style-nit findings', () => {
    expect(isActionableFinding(null)).toBe(false);
    expect(isActionableFinding(undefined)).toBe(false);
    expect(isActionableFinding('error')).toBe(false);
    expect(isActionableFinding({ severity: 'error', duplicateOf: 'f-1' })).toBe(false);
    expect(isActionableFinding({ severity: 'error', passed: true })).toBe(false);
    expect(isActionableFinding({ severity: 'error', suppressed: true })).toBe(false);
    expect(isActionableFinding({ severity: 'error', blocking: true, suppressed: true })).toBe(false);
    expect(isActionableFinding({ severity: 'info' })).toBe(false);
    expect(isActionableFinding({ severity: 'warning', category: 'formatting' })).toBe(false);
    expect(isActionableFinding({ severity: 'unknown' })).toBe(false);
    expect(isActionableFinding({})).toBe(false);
  });

  test('accepts all actionable severities and blocking findings', () => {
    const severities = ['blocker', 'critical', 'error', 'high', 'major', 'warning', 'medium', 'minor', 'low'];
    for (const severity of severities) {
      expect(isActionableFinding({ severity })).toBe(true);
    }
    expect(isActionableFinding({ severity: ' ERROR ' })).toBe(true);
    expect(isActionableFinding({ blocking: true })).toBe(true);
    expect(isActionableFinding({ severity: 'info', blocking: true })).toBe(true);
  });
});

describe('formatOmittedSummary', () => {
  test('returns null when omittedCount is not a positive integer', () => {
    expect(formatOmittedSummary(0)).toBeNull();
    expect(formatOmittedSummary(-2)).toBeNull();
    expect(formatOmittedSummary(1.5)).toBeNull();
    expect(formatOmittedSummary(NaN)).toBeNull();
    expect(formatOmittedSummary('3')).toBeNull();
  });

  test('formats singular and plural messages with resolved cap', () => {
    expect(formatOmittedSummary(1)).toBe('...and 1 more finding omitted (capped at 15)');
    expect(formatOmittedSummary(4)).toBe('...and 4 more findings omitted (capped at 15)');
    expect(formatOmittedSummary(2, 10)).toBe('...and 2 more findings omitted (capped at 10)');
    expect(formatOmittedSummary(5, 50)).toBe('...and 5 more findings omitted (capped at 20)');
    expect(formatOmittedSummary(2, 0)).toBe('...and 2 more findings omitted (capped at 15)');
  });
});

describe('applyCommentBudget', () => {
  test('handles empty or non-array findings safely', () => {
    const emptyResult = {
      listed: [],
      omittedCount: 0,
      totalActionable: 0,
      styleNitsFiltered: 0,
      preExistingFiltered: 0,
      cap: 15,
      omittedSummary: null,
    };
    expect(applyCommentBudget(null)).toEqual(emptyResult);
    expect(applyCommentBudget(undefined)).toEqual(emptyResult);
    expect(applyCommentBudget([])).toEqual(emptyResult);
  });

  test('filters nits, duplicates, passed, suppressed, unknown severities, and pre-existing findings', () => {
    const findings = [
      null,
      { id: 'passed', severity: 'error', passed: true },
      { id: 'suppressed', severity: 'error', suppressed: true },
      { id: 'dup', severity: 'error', duplicateOf: 'keep-1' },
      { id: 'unknown', severity: 'mystery' },
      { id: 'nit-info', severity: 'info' },
      { id: 'nit-cat', severity: 'warning', category: 'formatting' },
      { id: 'pre-existing', severity: 'error', inDiff: false },
      { id: 'unattributed', severity: 'warning' },
      { id: 'in-diff', severity: 'error', inDiff: true },
    ];

    const defaultRes = applyCommentBudget(findings);
    expect(defaultRes.styleNitsFiltered).toBe(2);
    expect(defaultRes.preExistingFiltered).toBe(1);
    expect(defaultRes.totalActionable).toBe(2);
    expect(defaultRes.listed.map((f) => f.id)).toEqual(['in-diff', 'unattributed']);

    const strictDiffRes = applyCommentBudget(findings, { requireInDiff: true });
    expect(strictDiffRes.styleNitsFiltered).toBe(2);
    expect(strictDiffRes.preExistingFiltered).toBe(2);
    expect(strictDiffRes.totalActionable).toBe(1);
    expect(strictDiffRes.listed.map((f) => f.id)).toEqual(['in-diff']);

    const includePreExistingRes = applyCommentBudget(findings, { newOnly: false, requireInDiff: true });
    expect(includePreExistingRes.preExistingFiltered).toBe(0);
    expect(includePreExistingRes.totalActionable).toBe(3);
  });

  test('ranks deterministically by blocking, severity, file/path, line/startLine, and ruleId without mutating input', () => {
    const input = [
      { id: 'low-b', severity: 'low', file: 'b.js', line: 10 },
      { id: 'warn-a-20', severity: 'warning', file: 'a.js', line: 20 },
      { id: 'warn-a-5', severity: 'warning', path: 'a.js', startLine: 5 },
      { id: 'err-b-1-b', severity: 'error', file: 'b.js', line: 1, ruleId: 'rule-b' },
      { id: 'err-b-1-a', severity: 'error', file: 'b.js', line: 1, rule: 'rule-a' },
      { id: 'crit-nonblocking', severity: 'critical', file: 'z.js', line: 1 },
      { id: 'blocking-warn', severity: 'warning', blocking: true, file: 'z.js', line: 1 },
      { id: 'blocking-unknown', blocking: true, file: 'z.js', line: 1 },
      { id: 'blocking-blocker', severity: 'blocker', blocking: true, file: 'z.js', line: 1 },
    ];
    const originalOrder = input.map((f) => f.id);

    const result = applyCommentBudget(input);
    expect(input.map((f) => f.id)).toEqual(originalOrder);
    expect(result.listed.map((f) => f.id)).toEqual([
      'blocking-blocker',
      'blocking-unknown',
      'blocking-warn',
      'crit-nonblocking',
      'err-b-1-a',
      'err-b-1-b',
      'warn-a-5',
      'warn-a-20',
      'low-b',
    ]);
  });

  test('preserves input order when preserveOrder is true', () => {
    const input = [
      { id: 'first-low', severity: 'low' },
      { id: 'second-blocker', severity: 'blocker', blocking: true },
    ];
    const result = applyCommentBudget(input, { preserveOrder: true });
    expect(result.listed.map((f) => f.id)).toEqual(['first-low', 'second-blocker']);
  });

  test('enforces default cap, custom cap, and ceiling with accurate omitted summary', () => {
    const many = Array.from({ length: 25 }, (_, i) => ({
      id: `f-${String(i + 1).padStart(2, '0')}`,
      severity: 'error',
      file: 'src/app.js',
      line: i + 1,
    }));

    const defaultCapped = applyCommentBudget(many);
    expect(defaultCapped.cap).toBe(15);
    expect(defaultCapped.listed).toHaveLength(15);
    expect(defaultCapped.totalActionable).toBe(25);
    expect(defaultCapped.omittedCount).toBe(10);
    expect(defaultCapped.omittedSummary).toBe('...and 10 more findings omitted (capped at 15)');

    const ceilingCapped = applyCommentBudget(many, { limit: 99 });
    expect(ceilingCapped.cap).toBe(20);
    expect(ceilingCapped.listed).toHaveLength(20);
    expect(ceilingCapped.omittedCount).toBe(5);
    expect(ceilingCapped.omittedSummary).toBe('...and 5 more findings omitted (capped at 20)');

    const singleOmitted = applyCommentBudget(many.slice(0, 4), { limit: 3 });
    expect(singleOmitted.cap).toBe(3);
    expect(singleOmitted.listed).toHaveLength(3);
    expect(singleOmitted.omittedCount).toBe(1);
    expect(singleOmitted.omittedSummary).toBe('...and 1 more finding omitted (capped at 3)');
  });
});

describe('decideCommentAction', () => {
  test('skips silently on clean PRs without an existing sticky comment', () => {
    const expected = {
      action: 'skip',
      createIfMissing: false,
      reason: 'clean PR — silent by default',
      editsPrDescription: false,
    };
    expect(decideCommentAction()).toEqual(expected);
    expect(decideCommentAction({ actionableCount: 0, hasExistingStickyComment: false })).toEqual(expected);
    expect(decideCommentAction({ actionableCount: -2 })).toEqual(expected);
    expect(decideCommentAction({ actionableCount: 0.9 })).toEqual(expected);
    expect(decideCommentAction({ actionableCount: NaN })).toEqual(expected);
    expect(decideCommentAction({ actionableCount: Infinity })).toEqual(expected);
  });

  test('updates existing sticky comment to clean when actionable count drops to zero', () => {
    expect(decideCommentAction({ actionableCount: 0, hasExistingStickyComment: true })).toEqual({
      action: 'update_clean',
      createIfMissing: false,
      reason: 'update prior sticky comment to clean',
      editsPrDescription: false,
    });
  });

  test('upserts sticky comment when actionable findings exist or forcePost is true', () => {
    const expected = {
      action: 'upsert',
      createIfMissing: true,
      reason: 'post or update one sticky comment',
      editsPrDescription: false,
    };
    expect(decideCommentAction({ actionableCount: 1, hasExistingStickyComment: false })).toEqual(expected);
    expect(decideCommentAction({ actionableCount: '3', hasExistingStickyComment: true })).toEqual(expected);
    expect(decideCommentAction({ actionableCount: 0, hasExistingStickyComment: false, forcePost: true })).toEqual(expected);
  });
});
