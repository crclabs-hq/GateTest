// Coverage and skip reasons (audit 2026-11-30, A4 and A5): a partial read always says why, and every
// module skip carries a machine-readable reason. Control pairs: the real shape that must say it, and the
// shape beside it that must stay quiet.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { coverageReasonOf, coverageFieldsOf, customerCoverageCause } = require('../website/app/lib/coverage-reason');
const { cutAtWord, skipReasonOf, skipFieldsOf, skipLabelOf, skipTextOf } = require('../website/app/lib/skip-reason');
const { customerReason, customerCoverageReason, SKIP_SENTENCES } = require('../website/app/lib/not-checked-copy');
const { translateSummary } = require('../website/app/lib/cli-engine-runner');
const { treeCoverageOf, notCheckedSentence } = require('../website/app/lib/gate-verdict');
const { notCheckedLines, buildDescription } = require('../website/app/lib/github-callback');
const { validateScanResult } = require('../website/app/lib/scan-result-schema');
const { BUDGET_SKIP_REASON } = require('../src/core/gate-status');
const { TestResult } = require('../src/core/runner');

const SCAN = { filesAnalysed: 4000, filesInRepo: 6269, cap: 4000 };

describe('coverageReasonOf: the cause that cut the read, never a guess from the file count', () => {
  const cut = (loaded, scan) => coverageReasonOf({ truncated: true, ...loaded }, { ...SCAN, ...scan });
  it('per-scan file cap names the numbers (the 2156-scan case: reason was empty)', () => {
    assert.deepEqual(cut({ truncatedBy: 'file-cap' }), { kind: 'file-cap', reason: '4000 of 6269 files read (per-scan file cap of 4000)' });
    assert.equal(cut({ truncatedBy: null }).kind, 'file-cap', 'the executor cut a wider read down to the cap itself');
  });
  it('a byte cap, a cut archive and a one-by-one read are not the file cap, whatever the tree size', () => {
    assert.equal(cut({ truncatedBy: 'bytes' }, { filesAnalysed: 3100 }).kind, 'byte-cap');
    assert.equal(cut({ truncatedBy: 'stream-end' }, { filesAnalysed: 3100 }).kind, 'archive-cut');
    assert.equal(cut({ endMissing: true }, { filesAnalysed: 3100 }).kind, 'archive-cut');
    assert.equal(cut({ truncatedBy: 'per-file-reads' }, { filesAnalysed: 200 }).kind, 'per-file-read-cap');
    assert.equal(cut({ truncatedBy: 'host-tree' }, { filesAnalysed: 200 }).kind, 'host-tree');
    assert.equal(cut({ truncatedBy: 'archive-files' }, { filesAnalysed: 3100 }).kind, 'archive-file-cap');
  });
  it('archive fallback keeps the host error and wins over the cap', () => {
    assert.deepEqual(cut({ archiveFallback: { reason: 'archive answered HTTP 503' }, truncatedBy: 'per-file-reads' }, { filesAnalysed: 200 }), { kind: 'archive-fallback', reason: 'archive answered HTTP 503' });
  });
  it('workspace cap and result trim are named', () => {
    assert.equal(coverageReasonOf({ truncated: false }, { workspaceTruncated: true, workspaceDroppedCount: 12 }).kind, 'workspace-cap');
    assert.equal(coverageReasonOf({ truncated: false, archiveFallback: { reason: 'HTTP 503' } }, { workspaceTruncated: true }).kind, 'workspace-cap', 'a fallback that still read every file is not the cause');
    assert.equal(coverageReasonOf({ truncated: false }, { resultTruncated: { reason: 'x' } }).kind, 'result-trim');
  });
  it('a truncated read with no known cause still says something (never empty)', () => {
    assert.equal(cut({}, { filesAnalysed: 10, filesInRepo: 10 }).kind, 'read-incomplete');
  });
  it('every authored sentence is on the customer allowlist; one that is not authored is not', () => {
    for (const by of ['file-cap', 'bytes', 'stream-end', 'per-file-reads', 'host-tree', 'archive-files', 'zz']) {
      const { reason } = cut({ truncatedBy: by }, { filesAnalysed: 10 });
      assert.equal(customerCoverageReason(reason), reason);
    }
    for (const scan of [{ workspaceTruncated: true, workspaceDroppedCount: 3 }, { resultTruncated: {} }]) {
      const { reason } = coverageReasonOf({ truncated: false }, scan);
      assert.equal(customerCoverageReason(reason), reason);
    }
    assert.doesNotMatch(customerCoverageReason('1 of 2 files read (set ANTHROPIC_API_KEY in /opt/gatetest)'), /ANTHROPIC|opt/);
  });
  it('control: a complete read has no reason, no kind and no flag', () => {
    assert.equal(coverageReasonOf({ truncated: false }, SCAN), null);
    assert.deepEqual(coverageFieldsOf({ truncated: false }, SCAN), { coverageTruncated: false, coverageReason: null, coverageReasonKind: null });
  });
});

describe('coverage reason reaches the report', () => {
  const result = { status: 'complete', modules: [{ name: 'a', status: 'passed', checks: 1 }], totalIssues: 0, filesAnalysed: 4000, filesInRepo: 6269, ...coverageFieldsOf({ truncated: true, truncatedBy: 'file-cap' }, SCAN) };
  it('treeCoverageOf, the PR comment and the commit status say the cap, not "the archive was not used"', () => {
    assert.match(treeCoverageOf(result).sentence, /per-scan file cap of 4000/);
    assert.doesNotMatch(treeCoverageOf(result).sentence, /archive was not used/);
    const lines = notCheckedLines({ ...result, modules: [] }, []).join('\n');
    assert.match(lines, /Coverage:\*\* 4000 of 6269 files analysed/);
    assert.match(lines, /per-scan file cap of 4000/);
    assert.match(buildDescription(result), /4000 of 6269 files read \(per-scan file cap of 4000\), rest not checked, 0 issues found/);
  });
  it('the status keeps the issue count and whole words when the cause is too long', () => {
    const long = { ...result, totalIssues: 17, ...coverageFieldsOf({ truncated: true, truncatedBy: 'per-file-reads' }, { ...SCAN, filesAnalysed: 200 }), changedAllRead: true, unreadFiles: { binary: 0, oversize: 2, unspecified: 0 } };
    const d = buildDescription(long);
    assert.ok(d.length <= 140, d);
    assert.match(d, /17 issues found/);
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
  const STOPPED = 'Taint analysis stopped at its time budget (90s of the module\'s 120s): 4 of 9 file(s) not analysed and 0 analysed file(s) not traced across files.';
  const cases = [
    [{ status: 'skipped', error: 'not applicable: No route files found — auth bypass check skipped', skipKind: 'not_applicable' }, 'no-target'],
    [{ status: 'skipped', error: 'not applicable: no network, so the registry was not found to answer', skipKind: 'not_applicable' }, 'not-applicable:no-network-so-the-registry-was-not-found-to'],
    [{ status: 'skipped', error: 'NOT CHECKED: produced no checks' }, 'no-checks'],
    [{ status: 'skipped', skipped: BUDGET_SKIP_REASON }, 'budget'],
    [{ status: 'skipped', error: 'No-Slop Gate needs a GateTest key (gatetest.io/pricing)', skipKind: 'not_checked', licenseNotChecked: 'x' }, 'licensed'],
    [{ status: 'skipped', error: 'NOT CHECKED: 2 advisories without detail', skipKind: 'not_checked' }, 'not-checked:2-advisories-without-detail'],
    [{ status: 'skipped', error: `NOT CHECKED: ${STOPPED}`, skipKind: 'not_checked' }, 'stopped-at-budget'],
    [{ status: 'skipped', error: 'NOT CHECKED: 3 packages declare no licence field', skipKind: 'not_checked' }, 'not-checked:3-packages-declare-no-licence-field'],
    [{ status: 'skipped', error: 'NOT CHECKED: the time budget of one file was too small', skipKind: 'not_checked' }, 'not-checked:the-time-budget-of-one-file-was-too-small'],
    [{ status: 'skipped', error: '' }, 'unspecified'],
  ];
  for (const [input, want] of cases) {
    it(`${JSON.stringify(input).slice(0, 80)} -> ${want}`, () => {
      const skip = skipReasonOf(input);
      assert.equal(skip.code, want);
      assert.ok(skip.text.length > 0);
    });
  }
  it('a module stopped mid-run says so; a licence field is not a licence key', () => {
    for (const w of ['Security scan', 'Performance scan', 'Taint analysis']) {
      const m = skipReasonOf({ status: 'skipped', error: `NOT CHECKED: ${w} stopped at its time budget (90s of the module's 120s): 4 file(s) not analysed. ${'x'.repeat(300)}`, skipKind: 'not_checked' });
      assert.equal(skipTextOf(m.text, 'x', m.code), 'stopped at its time budget before it finished');
    }
    assert.equal(customerReason(`NOT CHECKED: ${STOPPED}`), 'stopped at its time budget before it finished');
    assert.doesNotMatch(skipTextOf('3 packages declare no licence field', 'licenses', 'not-checked:x'), /key|account/);
    assert.equal(skipTextOf(BUDGET_SKIP_REASON, 'x', 'budget'), customerReason(BUDGET_SKIP_REASON), 'one sentence for the budget cut');
  });
  it('the licence flag leaves the engine: TestResult.toJSON carries licenseNotChecked, and only when set', () => {
    const r = new TestResult('noSlop');
    assert.equal('licenseNotChecked' in r.toJSON(), false);
    r.licenseNotChecked = 'needs a key';
    assert.equal(r.toJSON().licenseNotChecked, 'needs a key');
  });
  it('a slug and a cut end at a word; the stored words are capped', () => {
    const { code } = skipReasonOf({ status: 'skipped', error: `NOT CHECKED: ${'abcdefg '.repeat(20)}`, skipKind: 'not_checked' });
    assert.match(code, /^not-checked:abcdefg(?:-abcdefg)*$/);
    assert.equal(cutAtWord('one two three', 9), 'one two');
    assert.equal(cutAtWord('one two three', 7), 'one two');
    const out = translateSummary({ results: [{ module: 'm', passedChecks: 0, errors: 0, checks: [], status: 'skipped', error: `NOT CHECKED: ${'w'.repeat(5000)}` }] });
    assert.ok(out.modules[0].skipped.length <= 300);
  });
  it('control: a module that ran has no skip reason', () => {
    assert.equal(skipReasonOf({ status: 'passed', error: null }), null);
    assert.deepEqual(skipFieldsOf({ status: 'passed' }, false, 'passed', String), {});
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
  it('the label and the PR comment name the module with its reason', () => {
    assert.equal(skipLabelOf(by.envIntegrity), '`envIntegrity` (ran, produced no checks)');
    assert.equal(skipLabelOf({ name: 'x', status: 'skipped' }), '`x`');
    const text = notCheckedLines({ modules: out.modules }, out.modules).join('\n');
    assert.match(text, /`envIntegrity` \(ran, produced no checks\)/);
    assert.doesNotMatch(text, /not available on this scan/);
  });
  it('the result schema accepts the new fields', () => {
    const v = validateScanResult({ status: 'complete', modules: out.modules.map(({ name, status, skipped, skipReason }) => ({ name, status, ...(skipped ? { skipped } : {}), ...(skipReason ? { skipReason } : {}) })), coverageTruncated: true, coverageReason: 'x', coverageReasonKind: 'file-cap' });
    assert.equal(v.ok, true, JSON.stringify(v.problems));
  });
});

describe('only allowlisted text reaches a customer surface', () => {
  const mk = (module, error, extra) => ({ module, passedChecks: 1, errors: 0, warnings: 0, infoFindings: 0, checks: [], duration: 3, status: 'skipped', skipKind: 'not_checked', error: `NOT CHECKED: ${error}`, ...extra });
  const surfaces = (results) => {
    const { modules } = translateSummary({ results });
    const scan = { status: 'complete', modules, totalIssues: 0, findings: [] };
    return { status: buildDescription(scan), comment: notCheckedLines(scan, modules).join('\n'), sentence: notCheckedSentence(scan) || '', modules };
  };
  // The messages src/modules/ai-review.js and src/modules/rollback-honesty.js write, and a spawn failure with a box path.
  const RAW = [
    ['aiReview', 'AI code review skipped — set ANTHROPIC_API_KEY to enable', /anthropic|api.?key/i],
    ['rollbackHonesty', 'infra/deploy/acme-secret-customer.yml: rollback branches not examined: judging its rollback branches would exceed the work limit for one file', /acme|infra|yml/i],
    ['tools', 'spawn /opt/gatetest/node_modules/.bin/tool ENOENT', /opt|enoent|node.modules|spawn/i],
  ];
  for (const [module, raw, leak] of RAW) {
    for (const extra of [{}, { passedChecks: 0 }]) {
      it(`${module} (${extra.passedChecks === 0 ? 'zero checks' : 'marker check'}): the module is named, its raw words are on no surface`, () => {
        const s = surfaces([mk(module, raw, extra)]);
        for (const k of ['status', 'comment', 'sentence']) {
          assert.match(s[k], new RegExp(module), k);
          assert.doesNotMatch(s[k], leak, `${k}: ${s[k]}`);
        }
      });
    }
  }
  it('control: an allowlisted reason reaches all three surfaces whole', () => {
    const s = surfaces([mk('cveFeed', '2 advisories without detail')]);
    for (const k of ['status', 'comment', 'sentence']) assert.match(s[k], /2 advisories without detail/, k);
    const n = surfaces([mk('envIntegrity', 'produced no checks', { passedChecks: 0 })]);
    for (const k of ['status', 'comment', 'sentence']) assert.match(n[k], /ran, produced no checks/, k);
  });
  it('every code sentence survives being routed through customerReason again', () => {
    for (const text of Object.values(SKIP_SENTENCES)) assert.equal(customerReason(text), text);
  });
  it('the commit status keeps the issue count in 140 characters: reasons go first, then names', () => {
    const many = Array.from({ length: 12 }, (_, i) => mk(`moduleWithALongName${i}`, '2 advisories without detail'));
    const s = surfaces(many).status;
    assert.ok(s.length <= 140, s);
    assert.match(s, /0 of 12 modules passed, 12 not checked \(moduleWithALongName0, .*\+\d+ more\) — 0 issues found · advisory mode$/);
    assert.doesNotMatch(s, /advisories/);
    assert.match(surfaces([mk('cveFeed', '2 advisories without detail')]).status, /\(cveFeed: 2 advisories without detail\) — 0 issues found/, 'control: one short reason is kept');
  });
  it('control: a module with no skip reason keeps the class fallback', () => {
    assert.match(notCheckedSentence({ modules: [{ name: 'x', status: 'passed', notChecked: 'NOT CHECKED: whatever' }] }), /not available on this scan/);
  });
});
