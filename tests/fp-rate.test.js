// =============================================================================
// ROLLING FALSE-POSITIVE RATE TEST — website/app/lib/fp-rate.js
// =============================================================================
// The metric that says what fraction of a hosted repo's recent findings its
// reviewers dismissed as noise, from scan_queue findings + the
// rule_suppressions ledger. Matching is delegated to the REAL grammar
// (src/core/ignore-file.js parse()), so these tests pin the grammar's
// behavior on the aggregate side: normalization, multi-segment rule keys,
// module:*, the path-glob exclusion — each with the neighbour that must
// stay quiet. A window with no data reads not_checked, never 0%.
// =============================================================================

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { rollingFalsePositiveRate, tokenDismisses } = require('../website/app/lib/fp-rate');

/**
 * Fake sql routed on query text, in the medic-store mock idiom — and it
 * captures parameters, so a query that silently dropped its repository or
 * window filter would fail the parameter assertions below.
 */
function makeSql({ scans = { done: 0, with_detail: 0 }, fired = [], ledger = [] } = {}) {
  const calls = [];
  async function sql(strings, ...values) {
    const text = strings.join(' ').toLowerCase();
    calls.push({ text, values });
    if (text.includes('jsonb_array_elements')) return fired;
    if (text.includes('from rule_suppressions')) return ledger;
    if (text.includes('from scan_queue')) return [scans];
    throw new Error(`unrouted query: ${text.slice(0, 80)}`);
  }
  sql.calls = calls;
  return sql;
}

const REPO = 'acme/widgets';
const fired = (module, rule, findings, repository = REPO) => ({ repository, module, rule, findings });
const supp = (token, repository = REPO) => ({ repository, token, first_suppressed_at: new Date('2026-10-01T00:00:00Z') });

describe('tokenDismisses — the real .gatetestignore grammar, via parse()', () => {
  it('module:rule is exact on identity; the sibling rule is a control that stays quiet', () => {
    assert.equal(tokenDismisses('a11y:missing-alt', 'a11y', 'missing-alt').dismissed, true);
    assert.equal(tokenDismisses('a11y:missing-alt', 'a11y', 'missing-label').dismissed, false);
    assert.equal(tokenDismisses('a11y:missing-alt', 'secrets', 'missing-alt').dismissed, false);
  });

  it('case and separators normalize: hardcoded-url ≡ hardcodedUrl ≡ hardcoded_url', () => {
    assert.equal(tokenDismisses('hardcoded-url:bare-ip', 'hardcodedUrl', 'bareIp').dismissed, true);
    assert.equal(tokenDismisses('HARDCODED_URL', 'hardcodedUrl', 'anything').dismissed, true);
    // Control: normalization is not a prefix match (Doctrine #5).
    assert.equal(tokenDismisses('auth', 'authBypass', 'unset-credential-allows').dismissed, false);
  });

  it("a multi-segment rule key is dismissed by the product's own suggested line", () => {
    // suggestLine offers `hardcodedUrl:localhost` for a finding whose stored
    // rule is `hardcoded-url:localhost` — the ledger token MUST dismiss it.
    assert.equal(
      tokenDismisses('hardcodedUrl:localhost', 'hardcodedUrl', 'hardcoded-url:localhost').dismissed,
      true,
    );
    assert.equal(
      tokenDismisses('hardcodedUrl:localhost', 'hardcodedUrl', 'hardcoded-url:bare-ip').dismissed,
      false,
    );
  });

  it('bare module and module:* both mean the whole module, nothing outside it', () => {
    assert.equal(tokenDismisses('a11y', 'a11y', 'missing-alt').dismissed, true);
    assert.equal(tokenDismisses('a11y:*', 'a11y', 'missing-label').dismissed, true);
    assert.equal(tokenDismisses('a11y', 'secrets', 'hardcoded-key').dismissed, false);
  });

  it('*:rule matches the rule across modules, not other rules', () => {
    assert.equal(tokenDismisses('*:no-console', 'quality', 'no-console').dismissed, true);
    assert.equal(tokenDismisses('*:no-console', 'style', 'no-console').dismissed, true);
    assert.equal(tokenDismisses('*:no-console', 'quality', 'no-eval').dismissed, false);
  });

  it('a path glob NEVER counts as a dismissal — it says nothing about a module (2026-07-28)', () => {
    assert.equal(tokenDismisses('benchmarks/**', 'a11y', 'missing-alt').dismissed, false);
    assert.equal(tokenDismisses('src/legacy/*.js', 'secrets', 'hardcoded-key').dismissed, false);
  });

  it('an @glob-scoped module rule dismisses with scoped: true; its sibling stays quiet', () => {
    const v = tokenDismisses('a11y:missing-alt@src/legacy/**', 'a11y', 'missing-alt');
    assert.deepEqual(v, { dismissed: true, scoped: true });
    assert.equal(tokenDismisses('a11y:missing-alt@src/**', 'a11y', 'other').dismissed, false);
  });

  it('junk tokens never dismiss', () => {
    assert.equal(tokenDismisses('', 'a11y', 'missing-alt').dismissed, false);
    assert.equal(tokenDismisses(null, 'a11y', 'missing-alt').dismissed, false);
    assert.equal(tokenDismisses('   ', 'a11y', 'missing-alt').dismissed, false);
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

  it('the repository filter actually reaches the SQL as a parameter', async () => {
    const sql = makeSql({ scans: { done: 1, with_detail: 1 } });
    await rollingFalsePositiveRate(sql, { repository: REPO, days: 7 });
    for (const call of sql.calls) {
      assert.ok(call.values.includes(REPO), `repository param missing from: ${call.text.slice(0, 60)}`);
    }
    const windowed = sql.calls.filter((c) => c.text.includes('scan_queue'));
    assert.ok(windowed.length >= 2);
    for (const call of windowed) {
      assert.ok(call.values.includes(7), `window param missing from: ${call.text.slice(0, 60)}`);
    }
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

  it('repository identity compares case-insensitively, like GitHub full names', async () => {
    const sql = makeSql({
      scans: { done: 1, with_detail: 1 },
      fired: [fired('a11y', 'missing-alt', 2, 'Acme/Widgets')],
      ledger: [supp('a11y:missing-alt', 'acme/widgets')],
    });
    const out = await rollingFalsePositiveRate(sql, {});
    assert.equal(out.findings.dismissed, 2);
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

  it('scans with detail but zero findings → measured with ratePct null (0/0 is not 0%)', async () => {
    const sql = makeSql({ scans: { done: 6, with_detail: 6 }, fired: [] });
    const out = await rollingFalsePositiveRate(sql, { repository: REPO });
    assert.equal(out.status, 'measured');
    assert.equal(out.findings.total, 0);
    assert.equal(out.ratePct, null);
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

  it('a finding element with no module/rule stays in the total, marked unattributed', async () => {
    const sql = makeSql({
      scans: { done: 2, with_detail: 2 },
      fired: [{ repository: REPO, module: null, rule: null, findings: 3 }, fired('a11y', 'missing-alt', 1)],
      ledger: [supp('a11y')],
    });
    const out = await rollingFalsePositiveRate(sql, { repository: REPO });
    assert.equal(out.findings.total, 4);
    assert.equal(out.findings.dismissed, 1);
    const anon = out.byRule.find((r) => r.module === null);
    assert.equal(anon.unattributed, true);
    assert.equal(anon.dismissed, false);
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
