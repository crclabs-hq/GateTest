'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const {
  classifyHostedVerdict,
  formatHostedVerdictSummary,
  MAX_NAMED_UNREAD_FILES,
  FREE_RESCAN_VALID_DAYS,
  MISSING_REASON_FALLBACK,
} = require('../src/core/hosted-amber-verdict');

describe('GT-F.266 hosted amber verdict (ADR-029)', () => {
  it('Control 1: complete clean scan with all applicable checks is green and offers no rescan', () => {
    const verdict = classifyHostedVerdict({
      blockingCount: 0,
      applicableChecks: 42,
      notCheckedItems: [],
      unreadFiles: [],
      isPaidScan: true,
    });
    assert.equal(verdict.tone, 'green');
    assert.equal(verdict.state, 'passed');
    assert.equal(verdict.label, 'Passed');
    assert.equal(verdict.allApplicableChecksRan, true);
    assert.equal(verdict.notCheckedCount, 0);
    assert.equal(verdict.unreadFileCount, 0);
    assert.equal(verdict.missingReasonCount, 0);
    assert.equal(verdict.freeRescanOffered, false);
    assert.equal(verdict.freeRescanOffer, null);

    const summary = formatHostedVerdictSummary(verdict);
    assert.match(summary, /\[GREEN\] Passed/);
    assert.match(summary, /42 applicable checks ran with 0 blocking findings/);
    assert.doesNotMatch(summary, /Free re-scan offered/);
  });

  it('Control 2: partial clean scan with 3 not-checked modules is amber and never green', () => {
    const verdict = classifyHostedVerdict({
      blockingCount: 0,
      applicableChecks: 42,
      notCheckedItems: [
        { name: 'Known-vulnerability feed', reason: 'offline advisory feed unavailable', code: 'fact_unavailable' },
        { name: 'Accessibility', reason: 'no deployed URL configured', code: 'no_target_url' },
        { name: 'Performance budget', reason: 'browser runtime unavailable', code: 'runtime_unavailable' },
      ],
      unreadFiles: [],
      isPaidScan: false,
    });
    assert.equal(verdict.tone, 'amber');
    assert.notEqual(verdict.tone, 'green');
    assert.equal(verdict.state, 'passed_with_not_checked');
    assert.equal(verdict.allApplicableChecksRan, false);
    assert.equal(verdict.notCheckedCount, 3);
    assert.equal(verdict.missingReasonCount, 0);
    assert.ok(verdict.label.toLowerCase().includes('passed, with 3 not checked'));
    assert.equal(verdict.freeRescanOffered, false);

    const summary = formatHostedVerdictSummary(verdict);
    assert.match(summary, /\[AMBER\] Passed, with 3 not checked/);
    assert.match(summary, /Known-vulnerability feed: offline advisory feed unavailable/);
    assert.match(summary, /Accessibility: no deployed URL configured/);
  });

  it('Control 2b: enforces non-empty skip reason on every not-checked item (Lockdown exit gate 3)', () => {
    const verdict = classifyHostedVerdict({
      blockingCount: 0,
      applicableChecks: 10,
      notCheckedItems: [
        { name: 'Secrets', reason: '   ' },
        'Container check',
        { name: 'Dependencies', reason: 'lockfile missing' },
      ],
    });
    assert.equal(verdict.tone, 'amber');
    assert.equal(verdict.missingReasonCount, 2);
    assert.equal(verdict.notCheckedReasons.length, 3);
    for (const item of verdict.notCheckedReasons) {
      assert.ok(typeof item.reason === 'string' && item.reason.trim().length > 0);
    }
    assert.equal(verdict.notCheckedReasons[0].reason, MISSING_REASON_FALLBACK);
    assert.equal(verdict.notCheckedReasons[1].reason, MISSING_REASON_FALLBACK);
    assert.equal(verdict.notCheckedReasons[2].reason, 'lockfile missing');

    const summary = formatHostedVerdictSummary(verdict);
    assert.match(summary, /unspecified skip reason \(defect\)/);
    assert.match(summary, /Defect: 2 not-checked items lacked a skip reason/);
  });

  it('Control 3: paid scan with unread files is amber, names both files, and offers a free re-scan', () => {
    const paid = classifyHostedVerdict({
      blockingCount: 0,
      applicableChecks: 42,
      notCheckedItems: [],
      unreadFiles: ['vendor/lock.json', 'src/big.js', 'src/big.js'],
      isPaidScan: true,
    });
    assert.equal(paid.tone, 'amber');
    assert.equal(paid.state, 'passed_with_not_checked');
    assert.equal(paid.allApplicableChecksRan, false);
    assert.deepEqual(paid.unreadFiles, ['src/big.js', 'vendor/lock.json']);
    assert.equal(paid.unreadFileCount, 2);
    assert.equal(paid.truncatedCount, 0);
    assert.equal(paid.freeRescanOffered, true);
    assert.ok(paid.freeRescanReason && paid.freeRescanReason.length > 0);
    assert.deepEqual(paid.freeRescanOffer, {
      eligible: true,
      credits: 1,
      validDays: FREE_RESCAN_VALID_DAYS,
      reason: paid.freeRescanReason,
      unreadFileCount: 2,
      actionLabel: 'Re-scan free',
    });

    const paidSummary = formatHostedVerdictSummary(paid);
    assert.match(paidSummary, /src\/big\.js/);
    assert.match(paidSummary, /vendor\/lock\.json/);
    assert.match(paidSummary, /Free re-scan offered:/);

    const unpaid = classifyHostedVerdict({
      blockingCount: 0,
      applicableChecks: 42,
      notCheckedItems: [],
      unreadFiles: ['src/big.js', 'vendor/lock.json'],
      isPaidScan: false,
    });
    assert.equal(unpaid.tone, 'amber');
    assert.deepEqual(unpaid.unreadFiles, ['src/big.js', 'vendor/lock.json']);
    assert.equal(unpaid.freeRescanOffered, false);
    assert.equal(unpaid.freeRescanOffer, null);
    assert.doesNotMatch(formatHostedVerdictSummary(unpaid), /Free re-scan offered/);
  });

  it('Control 3b: caps named unread display list at 50 paths while preserving exact total', () => {
    const many = Array.from({ length: 65 }, (_, i) => ({ path: `src/file-${String(i).padStart(3, '0')}.js` }));
    const verdict = classifyHostedVerdict({
      blockingCount: 0,
      applicableChecks: 20,
      unreadFiles: many,
      isPaidScan: true,
    });
    assert.equal(verdict.tone, 'amber');
    assert.equal(verdict.unreadFiles.length, MAX_NAMED_UNREAD_FILES);
    assert.equal(verdict.unreadFileCount, 65);
    assert.equal(verdict.unreadFilesTruncated, true);
    assert.equal(verdict.truncatedCount, 15);
    assert.equal(verdict.freeRescanOffered, true);

    const summary = formatHostedVerdictSummary(verdict);
    assert.match(summary, /Showing first 50 of 65 unread files \(15 additional paths omitted from summary\)/);
    assert.doesNotMatch(summary, /and more/i);
  });

  it('Control 4: blocking findings produce red and zero applicable checks never produce green', () => {
    const red = classifyHostedVerdict({
      blockingCount: 2,
      applicableChecks: 42,
      notCheckedItems: [{ name: 'Lint', reason: 'hosted unsafe' }],
      unreadFiles: [],
      isPaidScan: false,
    });
    assert.equal(red.tone, 'red');
    assert.equal(red.state, 'blocked');
    assert.equal(red.label, 'Blocked — 2 blocking findings');
    assert.equal(red.allApplicableChecksRan, false);

    const redOne = classifyHostedVerdict({ blockingCount: 1, applicableChecks: 1 });
    assert.equal(redOne.label, 'Blocked — 1 blocking finding');

    const empty = classifyHostedVerdict({ blockingCount: 0, applicableChecks: 0 });
    assert.equal(empty.tone, 'amber');
    assert.notEqual(empty.tone, 'green');
    assert.equal(empty.state, 'not_checked');
    assert.equal(empty.label, 'Not checked — 0 applicable checks ran');
    assert.equal(empty.allApplicableChecksRan, false);

    const fallbackSummary = formatHostedVerdictSummary(null);
    assert.match(fallbackSummary, /\[AMBER\] Not checked — 0 applicable checks ran/);
  });
});
