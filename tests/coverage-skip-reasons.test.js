// Coverage and skip reasons (audit 2026-11-30, A4 and A5): a partial read always says why, and every
// module skip carries a machine-readable reason. Control pairs: the real shape that must say it, and the
// shape beside it that must stay quiet.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { coverageReasonOf, coverageFieldsOf, customerCoverageCause } = require('../website/app/lib/coverage-reason');
const { skipReasonOf, skipFieldsOf, skipSummaryOf, skipLabelOf } = require('../website/app/lib/skip-reason');
const { translateSummary } = require('../website/app/lib/cli-engine-runner');
const { treeCoverageOf, notCheckedSentence } = require('../website/app/lib/gate-verdict');
const { notCheckedLines } = require('../website/app/lib/github-callback');
const { validateScanResult } = require('../website/app/lib/scan-result-schema');

describe('coverageReasonOf: truncated always has a specific reason', () => {
  it('per-scan file cap names the numbers (the 2156-scan case: reason was empty)', () => {
    const c = coverageReasonOf({ truncated: true, filesAnalysed: 4000, filesInRepo: 6269, cap: 4000 });
    assert.equal(c.kind, 'file-cap');
    assert.equal(c.reason, '4000 of 6269 files read (per-scan file cap of 4000)');
  });
  it('archive fallback keeps the host error and wins over the cap', () => {
    const c = coverageReasonOf({ truncated: true, archiveFallbackReason: 'archive answered HTTP 503', filesAnalysed: 200, filesInRepo: 6000, cap: 4000 });
    assert.deepEqual(c, { kind: 'archive-fallback', reason: 'archive answered HTTP 503' });
  });
  it('workspace cap and result trim are named', () => {
    assert.equal(coverageReasonOf({ truncated: false, workspaceTruncated: true, workspaceDroppedCount: 12, filesAnalysed: 90, filesInRepo: 102 }).kind, 'workspace-cap');
    assert.equal(coverageReasonOf({ truncated: false, resultTruncated: { reason: 'result cut to 8 MB' } }).reason, 'result cut to 8 MB');
  });
  it('a truncated read with no known cause still says something (never empty)', () => {
    const c = coverageReasonOf({ truncated: true, filesAnalysed: 10, filesInRepo: 10, cap: 4000 });
    assert.equal(c.kind, 'read-incomplete');
    assert.ok(c.reason.length > 20);
  });
  it('control: a complete read has no reason and no kind', () => {
    assert.equal(coverageReasonOf({ truncated: false, filesAnalysed: 50, filesInRepo: 50, cap: 4000 }), null);
    assert.deepEqual(coverageFieldsOf({ truncated: false }), { coverageReason: null, coverageReasonKind: null });
  });
});

describe('coverage reason reaches the report', () => {
  const result = { coverageTruncated: true, filesAnalysed: 4000, filesInRepo: 6269, ...coverageFieldsOf({ truncated: true, filesAnalysed: 4000, filesInRepo: 6269, cap: 4000 }) };
  it('treeCoverageOf says the cap, not "the archive was not used"', () => {
    const cov = treeCoverageOf(result);
    assert.match(cov.sentence, /per-scan file cap of 4000/);
    assert.doesNotMatch(cov.sentence, /archive was not used/);
  });
  it('the PR comment line carries the same reason', () => {
    const lines = notCheckedLines({ ...result, modules: [] }, []).join('\n');
    assert.match(lines, /Coverage:\*\* 4000 of 6269 files analysed/);
    assert.match(lines, /per-scan file cap of 4000/);
  });
  it('control: a stored row from before the kind existed is still the archive fallback', () => {
    const cause = customerCoverageCause({ coverageReason: 'archive answered HTTP 503' });
    assert.match(cause.cause, /whole-repository archive was not used/);
    assert.match(cause.text, /HTTP 503/);
  });
  it('control: an untruncated result says nothing about coverage', () => {
    assert.equal(treeCoverageOf({ coverageTruncated: false }), null);
  });
});

describe('skipReasonOf: every skip has a machine-readable reason', () => {
  const cases = [
    [{ status: 'skipped', error: 'not applicable: No route files found — auth bypass check skipped', skipKind: 'not_applicable' }, /^not-applicable:no-route-files|^no-target$/],
    [{ status: 'skipped', error: 'not applicable: No deploy scripts found — nothing to validate', skipKind: 'not_applicable' }, /^no-target$/],
    [{ status: 'skipped', error: 'NOT CHECKED: produced no checks' }, /^no-checks$/],
    [{ status: 'skipped', skipped: 'scan time budget exceeded' }, /^budget$/],
    [{ status: 'skipped', error: 'No-Slop Gate needs a GateTest key (gatetest.io/pricing)', skipKind: 'not_checked' }, /^licensed$/],
    [{ status: 'skipped', error: 'NOT CHECKED: 2 advisories without detail', skipKind: 'not_checked' }, /^not-checked:2-advisories-without-detail$/],
    [{ status: 'skipped', error: '' }, /^unspecified$/],
  ];
  for (const [input, want] of cases) {
    it(`${JSON.stringify(input).slice(0, 70)} -> ${want}`, () => {
      const skip = skipReasonOf(input);
      assert.match(skip.code, want);
      assert.ok(skip.text.length > 0);
    });
  }
  it('control: a module that ran has no skip reason', () => {
    assert.equal(skipReasonOf({ status: 'passed', error: null }), null);
    assert.deepEqual(skipFieldsOf({ status: 'passed' }, false, 'passed'), {});
  });
});

describe('translateSummary stamps the reason on the envelope', () => {
  const mk = (module, extra) => ({ module, passedChecks: 0, errors: 0, warnings: 0, infoFindings: 0, checks: [], duration: 1, ...extra });
  const out = translateSummary({ results: [
    mk('rollbackHonesty', { status: 'skipped', error: 'not applicable: No deploy scripts found — nothing to validate', skipKind: 'not_applicable', passedChecks: 1 }),
    mk('envIntegrity', { status: 'skipped', error: 'NOT CHECKED: produced no checks' }),
    mk('syntax', { status: 'passed', passedChecks: 3 }),
    mk('boom', { status: 'failed', error: 'threw' }),
  ] });
  const by = Object.fromEntries(out.modules.map((m) => [m.name, m]));
  it('a zero-check skip gets status skipped, its words and its code', () => {
    assert.equal(by.envIntegrity.status, 'skipped');
    assert.equal(by.envIntegrity.skipReason, 'no-checks');
    assert.match(by.envIntegrity.skipped, /produced no checks/);
  });
  it('an engine skip with a marker check keeps its envelope status and gains the code', () => {
    assert.equal(by.rollbackHonesty.status, 'passed');
    assert.equal(by.rollbackHonesty.skipReason, 'no-target');
    assert.equal(by.rollbackHonesty.skipped, undefined);
  });
  it('control: a clean module and a crashed module carry no skip reason', () => {
    assert.equal(by.syntax.skipReason, undefined);
    assert.equal(by.boom.skipReason, undefined);
    assert.ok(by.boom.crashed);
  });
  it('summary and label surface the code', () => {
    assert.deepEqual(skipSummaryOf(out.modules).map((s) => s.code).sort(), ['no-checks', 'no-target']);
    assert.equal(skipLabelOf(by.envIntegrity), '`envIntegrity` (ran, produced no checks)');
  });
  it('the PR comment names the module with its reason', () => {
    const text = notCheckedLines({ modules: out.modules }, out.modules).join('\n');
    assert.match(text, /`envIntegrity` \(ran, produced no checks\)/);
    assert.doesNotMatch(text, /not available on this scan/);
  });
  it('the result schema accepts the new fields', () => {
    const v = validateScanResult({ status: 'complete', modules: out.modules.map(({ name, status, skipped, skipReason }) => ({ name, status, ...(skipped ? { skipped } : {}), ...(skipReason ? { skipReason } : {}) })), coverageTruncated: true, coverageReason: 'x', coverageReasonKind: 'file-cap' });
    assert.equal(v.ok, true, JSON.stringify(v.problems));
  });
});

describe('a not-checked module with only the class fallback reads its skip reason', () => {
  const mk = (extra) => ({ module: 'envIntegrity', passedChecks: 0, errors: 0, warnings: 0, infoFindings: 0, checks: [], duration: 3, status: 'skipped', skipKind: 'not_checked', error: 'NOT CHECKED: produced no checks', ...extra });
  const out = translateSummary({ results: [mk()] });
  it('the comment and the verdict sentence say "ran, produced no checks"', () => {
    const text = notCheckedLines({ modules: out.modules }, out.modules).join('\n');
    assert.match(text, /`envIntegrity` \(ran, produced no checks\)/);
    assert.match(notCheckedSentence({ modules: out.modules }), /`envIntegrity` \(ran, produced no checks\)/);
  });
  it('control: a module with no skip reason keeps the class fallback', () => {
    const bare = [{ name: 'x', status: 'passed', notChecked: 'NOT CHECKED: whatever' }];
    assert.match(notCheckedSentence({ modules: bare }), /not available on this scan/);
  });
  it('control: a specific reason is kept, not replaced by the code sentence', () => {
    const m = translateSummary({ results: [mk({ module: 'cveFeed', error: 'NOT CHECKED: 2 advisories without detail' })] });
    assert.match(notCheckedLines({ modules: m.modules }, m.modules).join('\n'), /2 advisories without detail/);
  });
});
