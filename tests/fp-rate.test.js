// =============================================================================
// ROLLING FALSE-POSITIVE RATE TEST — website/app/lib/fp-rate.js
// =============================================================================
// The metric that says what fraction of a hosted repo's recent findings its
// reviewers dismissed as noise, from scan_queue findings + the
// rule_suppressions ledger. Control pairs throughout: every suppression
// grammar form matches its target AND leaves the neighbour alone; a window
// with no data reads not_checked, never 0%.
// =============================================================================

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { rollingFalsePositiveRate, suppressionMatches } = require('../website/app/lib/fp-rate');

/** Fake sql routed on query text, in the medic-store mock idiom. */
function makeSql({ scans = { done: 0, with_detail: 0 }, fired = [], ledger = [] } = {}) {
  return async function sql(strings) {
    const text = strings.join(' ').toLowerCase();
    if (text.includes('jsonb_array_elements')) return fired;
    if (text.includes('from rule_suppressions')) return ledger;
    if (text.includes('from scan_queue')) return [scans];
    throw new Error(`unrouted query: ${text.slice(0, 80)}`);
  };
}

const REPO = 'acme/widgets';
const fired = (module, rule, findings, repository = REPO) => ({ repository, module, rule, findings });
const supp = (token, repository = REPO) => ({ repository, token, first_suppressed_at: new Date('2026-10-01T00:00:00Z') });

describe('suppressionMatches — the .gatetestignore grammar', () => {
  it('module:rule is exact; the sibling rule is a control that stays quiet', () => {
    assert.equal(suppressionMatches('a11y:missing-alt', 'a11y', 'missing-alt'), true);
    assert.equal(suppressionMatches('a11y:missing-alt', 'a11y', 'missing-label'), false);
    assert.equal(suppressionMatches('a11y:missing-alt', 'secrets', 'missing-alt'), false);
  });

  it('bare module matches every rule in the module and nothing outside it', () => {
    assert.equal(suppressionMatches('a11y', 'a11y', 'missing-alt'), true);
    assert.equal(suppressionMatches('a11y', 'a11y', 'missing-label'), true);
    assert.equal(suppressionMatches('a11y', 'secrets', 'hardcoded-key'), false);
  });

  it('*:rule matches the rule across modules, not other rules', () => {
    assert.equal(suppressionMatches('*:no-console', 'quality', 'no-console'), true);
    assert.equal(suppressionMatches('*:no-console', 'style', 'no-console'), true);
    assert.equal(suppressionMatches('*:no-console', 'quality', 'no-eval'), false);
  });

  it('an @glob scope narrows by path, which aggregates cannot honour — still a match', () => {
    assert.equal(suppressionMatches('a11y:missing-alt@src/legacy/**', 'a11y', 'missing-alt'), true);
    assert.equal(suppressionMatches('a11y:missing-alt@src/legacy/**', 'a11y', 'other'), false);
  });

  it('junk tokens never match', () => {
    assert.equal(suppressionMatches('', 'a11y', 'missing-alt'), false);
    assert.equal(suppressionMatches(null, 'a11y', 'missing-alt'), false);
    assert.equal(suppressionMatches('@src/**', 'a11y', 'missing-alt'), false);
  });
});

describe('rollingFalsePositiveRate — measured', () => {
  it('dismissed findings over total, per the ledger; undismissed rules are the control', async () => {
    const sql = makeSql({
      scans: { done: 10, with_detail: 10 },
      fired: [fired('a11y', 'missing-alt', 30), fired('secrets', 'hardcoded-key', 10)],
      ledger: [supp('a11y:missing-alt')],
    });
    const out = await rollingFalsePositiveRate(sql, { repository: REPO });
    assert.equal(out.status, 'measured');
    assert.equal(out.findings.total, 40);
    assert.equal(out.findings.dismissed, 30);
    assert.equal(out.ratePct, 75);
    const alt = out.byRule.find((r) => r.rule === 'missing-alt');
    assert.equal(alt.dismissed, true);
    assert.equal(alt.suppressedBy, 'a11y:missing-alt');
    const key = out.byRule.find((r) => r.rule === 'hardcoded-key');
    assert.equal(key.dismissed, false);
  });

  it("a suppression on a DIFFERENT repository never dismisses this repo's findings", async () => {
    const sql = makeSql({
      scans: { done: 3, with_detail: 3 },
      fired: [fired('a11y', 'missing-alt', 5)],
      ledger: [supp('a11y:missing-alt', 'other/repo')],
    });
    const out = await rollingFalsePositiveRate(sql, {});
    assert.equal(out.status, 'measured');
    assert.equal(out.findings.dismissed, 0);
    assert.equal(out.ratePct, 0);
  });

  it('a path-scoped suppression dismisses the rule and says so', async () => {
    const sql = makeSql({
      scans: { done: 2, with_detail: 2 },
      fired: [fired('perf', 'n-plus-one', 4)],
      ledger: [supp('perf:n-plus-one@src/reports/**')],
    });
    const out = await rollingFalsePositiveRate(sql, { repository: REPO });
    assert.equal(out.byRule[0].dismissed, true);
    assert.equal(out.byRule[0].scoped, true);
  });

  it('no suppressions at all → an honest 0%, still measured', async () => {
    const sql = makeSql({
      scans: { done: 4, with_detail: 4 },
      fired: [fired('secrets', 'hardcoded-key', 2)],
    });
    const out = await rollingFalsePositiveRate(sql, { repository: REPO });
    assert.equal(out.status, 'measured');
    assert.equal(out.ratePct, 0);
  });

  it('scans with detail but zero findings → measured 0, not not_checked', async () => {
    const sql = makeSql({ scans: { done: 6, with_detail: 6 }, fired: [] });
    const out = await rollingFalsePositiveRate(sql, { repository: REPO });
    assert.equal(out.status, 'measured');
    assert.equal(out.findings.total, 0);
    assert.equal(out.ratePct, 0);
  });

  it('rows without finding detail are counted and reported alongside the rate', async () => {
    const sql = makeSql({
      scans: { done: 10, with_detail: 7 },
      fired: [fired('a11y', 'missing-alt', 10)],
      ledger: [supp('a11y')],
    });
    const out = await rollingFalsePositiveRate(sql, { repository: REPO });
    assert.equal(out.status, 'measured');
    assert.equal(out.scans.withoutDetail, 3);
    assert.equal(out.ratePct, 100);
  });

  it('every answer names the ledger blind spot', async () => {
    const sql = makeSql({ scans: { done: 1, with_detail: 1 } });
    const out = await rollingFalsePositiveRate(sql, {});
    assert.match(out.caveat, /hand-edited \.gatetestignore/);
  });
});

describe('rollingFalsePositiveRate — the third state', () => {
  it('no completed scans in the window → not_checked, never 0%', async () => {
    const out = await rollingFalsePositiveRate(makeSql(), { repository: REPO });
    assert.equal(out.status, 'not_checked');
    assert.match(out.reason, /no completed scans/);
    assert.equal(out.ratePct, undefined);
  });

  it('scans that all predate ranked findings → not_checked with the reason', async () => {
    const sql = makeSql({ scans: { done: 5, with_detail: 0 } });
    const out = await rollingFalsePositiveRate(sql, { repository: REPO });
    assert.equal(out.status, 'not_checked');
    assert.match(out.reason, /no per-finding detail/);
  });

  it('an unreadable table reports not_checked instead of throwing', async () => {
    const out = await rollingFalsePositiveRate(async () => {
      throw new Error('connection refused');
    }, {});
    assert.equal(out.status, 'not_checked');
    assert.match(out.reason, /connection refused/);
  });

  it('a missing sql is the one programmer error that throws', async () => {
    await assert.rejects(() => rollingFalsePositiveRate(null, {}), /sql tagged-template/);
  });
});

describe('rollingFalsePositiveRate — window bounds', () => {
  it('days clamps to 1–90 and defaults to 30', async () => {
    const sql = makeSql({ scans: { done: 1, with_detail: 1 } });
    assert.equal((await rollingFalsePositiveRate(sql, {})).windowDays, 30);
    assert.equal((await rollingFalsePositiveRate(sql, { days: 500 })).windowDays, 90);
    assert.equal((await rollingFalsePositiveRate(sql, { days: -2 })).windowDays, 1);
  });
});
