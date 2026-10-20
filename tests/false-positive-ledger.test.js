'use strict';

/**
 * tests/false-positive-ledger.test.js — the false-positive SLA's tripwire
 * (the Fifty, move 20; complaint C1: nobody publishes how fast a scanner
 * fixes a false positive).
 *
 * What it holds, and the defect each part was written against (audit
 * 2026-10-15):
 *   (a) schema — every entry passes src/core/fp-ledger.js validateEntry, and
 *       the derived numbers in the ledger and in the website copy are what
 *       computeStats says. The ledger had stopped at 11 entries on
 *       2026-09-26 while #913, #924, #931, #934-#936 and #976 retracted rules.
 *   (b) control pairs — every retraction names the exact test title that
 *       pins it, and that title is declared in the file. The old check was
 *       `fs.existsSync(file)`: rename every case in a file and it still
 *       passed.
 *   (c) the SLA — offline, in every gate: an open ledger entry older than
 *       7 days fails. The live check against the issue tracker is still
 *       opt-in (GATETEST_FP_SLA_NETWORK_CHECK=1) and says it was skipped.
 *   (d) the build — /trust says the counter is regenerated at every build;
 *       the website prebuild must actually run the generator, and that run
 *       may write only the website copy (the box's deploy guard does not
 *       expect a build to dirty docs/).
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const { checkSla, ghAvailable, fetchOpenFalsePositiveIssues } = require('../src/core/fp-sla-guard');
const {
  STAT_KEYS, computeStats, validateEntry, testCaseTitles, missingControlPairCases, checkLedgerSla,
} = require('../src/core/fp-ledger');

const ROOT = path.resolve(__dirname, '..');
const LEDGER_PATH = path.join(ROOT, 'docs', 'precision', 'retractions.json');
const WEBSITE_COPY_PATH = path.join(ROOT, 'website', 'app', 'data', 'fp-ledger-stats.json');
const GENERATOR = path.join(ROOT, 'scripts', 'generate-fp-ledger-stats.js');
const REPO = 'crclabs-hq/GateTest';

const loadLedger = () => JSON.parse(fs.readFileSync(LEDGER_PATH, 'utf8'));
const readRepoFile = (rel) => {
  const abs = path.join(ROOT, rel);
  return fs.existsSync(abs) ? fs.readFileSync(abs, 'utf8') : null;
};
const pick = (obj, keys) => Object.fromEntries(keys.map((k) => [k, obj[k]]));
const runGenerator = (args) => execFileSync(process.execPath, [GENERATOR, ...args], { cwd: ROOT, encoding: 'utf8' });

describe('false-positive ledger — schema', () => {
  it('every entry is valid (rule, reported date + basis, retraction PR, named control-pair case)', () => {
    const ledger = loadLedger();
    assert.ok(Array.isArray(ledger.entries) && ledger.entries.length > 0, 'ledger has no entries');
    const problems = ledger.entries.flatMap(validateEntry);
    assert.deepEqual(problems, [], problems.join('\n'));
  });

  it('one entry per rule per PR', () => {
    const keys = loadLedger().entries.map((e) => `${e.rule}@${e.retracted ? e.retracted.pr : 'open'}:${e.reported.date}`);
    assert.equal(new Set(keys).size, keys.length, 'duplicate rule@pr entries');
  });

  it('the retractions the 2026-10-15 audit found missing are on the ledger', () => {
    const prs = new Set(loadLedger().entries.filter((e) => e.retracted).map((e) => e.retracted.pr));
    const missing = [913, 924, 931, 934, 935, 936, 976].filter((pr) => !prs.has(pr));
    assert.deepEqual(missing, [], `no ledger entry for PR(s) ${missing.join(', ')}`);
  });

  it('coverage says how far the backfill reached, and an excluded PR is never also an entry', () => {
    const ledger = loadLedger();
    assert.ok(ledger.coverage && typeof ledger.coverage.through === 'string', 'coverage.through missing');
    const prs = new Set(ledger.entries.filter((e) => e.retracted).map((e) => e.retracted.pr));
    for (const ex of ledger.coverage.excluded || []) {
      assert.ok(Number.isInteger(ex.pr) && typeof ex.why === 'string' && ex.why, `excluded entry needs pr + why: ${JSON.stringify(ex)}`);
      assert.ok(!prs.has(ex.pr), `#${ex.pr} is both excluded and on the ledger`);
    }
  });

  it('the derived fields in the ledger are what computeStats says', () => {
    const ledger = loadLedger();
    assert.deepEqual(pick(ledger, STAT_KEYS), computeStats(ledger), 'stale — run node scripts/generate-fp-ledger-stats.js');
  });

  it('the website copy is exactly the derived fields — one definition, imported', () => {
    const copy = JSON.parse(fs.readFileSync(WEBSITE_COPY_PATH, 'utf8'));
    assert.deepEqual(copy, computeStats(loadLedger()), 'stale — run node scripts/generate-fp-ledger-stats.js');
  });

  it('regenerating is a no-op: no wall clock, same bytes as committed', () => {
    const out = runGenerator(['--dry-run']);
    assert.equal(out, fs.readFileSync(LEDGER_PATH, 'utf8') + fs.readFileSync(WEBSITE_COPY_PATH, 'utf8'));
    assert.equal(runGenerator(['--dry-run']), out, 'two runs disagree — something reads the clock');
  });
});

describe('false-positive ledger — the median times only report-dated entries', () => {
  const entry = (basis, reported, retracted, pr, issue = null) => ({
    rule: 'r', reported: { date: reported, issue, basis },
    retracted: retracted ? { date: retracted, pr } : null, controlPairTest: 't', controlPairCase: 'c',
  });
  const at = (h) => new Date(Date.UTC(2026, 0, 1) + h * 3600 * 1000).toISOString();

  it('a fix-start-dated retraction is counted but not timed', () => {
    const stats = computeStats({ entries: [
      entry('issue-created', '2026-01-01T00:00:00Z', '2026-01-03T00:00:00Z', 1), // 48 h
      entry('first-fix-commit', '2026-01-01T00:00:00Z', '2026-01-01T00:30:00Z', 2), // 0.5 h, not a report time
      entry('first-fix-commit', '2026-01-01T00:00:00Z', '2026-01-01T00:30:00Z', 3),
    ] });
    assert.equal(stats.retractedCount, 3);
    assert.equal(stats.timedReportCount, 1);
    assert.equal(stats.timedRuleCount, 1);
    assert.equal(stats.untimedCount, 2);
    assert.equal(stats.medianHoursToFix, 48, 'the fix-start-dated entries must not pull the median to 0.5 h');
  });

  it('control: nothing report-dated → the median is null ("cannot tell"), never 0', () => {
    const stats = computeStats({ entries: [entry('pr-created', '2026-01-01T00:00:00Z', '2026-01-01T01:00:00Z', 1)] });
    assert.equal(stats.medianHoursToFix, null);
    assert.equal(stats.timedReportCount, 0);
  });

  // Review of PR #6530 (2026-10-16): 23 timed entries from 4 reports, #771
  // split into 13 of them, so the per-entry median WAS #771 (61.6 h) while
  // the per-report median was ~6.2 h. The shape below is that ledger in small.
  it('a report split into many rule entries counts once in the median', () => {
    const many = Array.from({ length: 13 }, (_, i) => entry('issue-on-record', at(0), at(60), 100 + i, 771));
    const stats = computeStats({ entries: [
      ...many,
      entry('issue-created', at(0), at(5), 1, 633),
      entry('issue-created', at(0), at(6), 2, 682),
    ] });
    assert.equal(stats.timedReportCount, 3);
    assert.equal(stats.timedRuleCount, 15);
    assert.equal(stats.medianHoursToFix, 6, 'one report split into 13 rules must not outvote the other two');
  });

  it('a report is fixed when its LAST rule is retracted, and a report with a rule still open is not timed', () => {
    const stats = computeStats({ entries: [
      entry('issue-created', at(0), at(2), 1, 7),
      entry('issue-created', at(0), at(10), 2, 7),
      entry('issue-created', at(0), at(1), 3, 8),
      entry('issue-created', at(0), null, null, 8), // #8 still has a rule open
    ] });
    assert.equal(stats.timedReportCount, 1);
    assert.equal(stats.medianHoursToFix, 10);
    assert.equal(stats.openCount, 1);
  });

  it('an issue-on-record report is counted as a lower bound; an issue-created one is not (control pair)', () => {
    const stats = computeStats({ entries: [
      entry('issue-on-record', at(0), at(3), 1, 769),
      entry('issue-on-record', at(0), at(4), 2, 769),
      entry('issue-created', at(0), at(5), 3, 682),
    ] });
    assert.equal(stats.timedReportCount, 2);
    assert.equal(stats.lowerBoundReportCount, 1);
  });

  it('the generator drops the retired per-entry timedCount from the ledger', () => {
    const { withStats } = require('../scripts/generate-fp-ledger-stats');
    const next = withStats({ entries: [], timedCount: 23, generatedAt: 'x' }, computeStats({ entries: [] }));
    assert.equal('timedCount' in next, false);
    assert.equal('generatedAt' in next, false);
  });

  it('a timed retraction past the SLA is counted, not hidden', () => {
    const stats = computeStats({ entries: [entry('issue-created', '2026-01-01T00:00:00Z', '2026-01-10T00:00:00Z', 1)] });
    assert.equal(stats.pastSlaCount, 1);
  });

  it('validateEntry rejects an unknown basis, and a prototype key is not a basis', () => {
    for (const basis of ['guess', 'toString', undefined]) {
      const problems = validateEntry(entry(basis, '2026-01-01T00:00:00Z', '2026-01-02T00:00:00Z', 1));
      assert.ok(problems.some((p) => /reported\.basis/.test(p)), `${basis} accepted`);
    }
  });
});

describe('false-positive ledger — every retraction names a case that exists', () => {
  it('every controlPairCase is a test title declared in its controlPairTest file', () => {
    const missing = missingControlPairCases(loadLedger(), readRepoFile);
    assert.deepEqual(missing, [], missing.map((m) => `${m.rule} #${m.pr}: ${m.why}\n    ${m.controlPairTest}\n    "${m.controlPairCase}"`).join('\n'));
  });

  it('control: a case renamed in a file that still exists is reported (the old existsSync check passed it)', () => {
    const ledger = { entries: [{
      rule: 'x', reported: { date: '2026-01-01T00:00:00Z', issue: null, basis: 'first-fix-commit' },
      retracted: { date: '2026-01-02T00:00:00Z', pr: 1 }, controlPairTest: 'tests/x.test.js', controlPairCase: 'quiet: the old title',
    }] };
    const missing = missingControlPairCases(ledger, () => "it('quiet: the new title', () => {});");
    assert.equal(missing.length, 1);
    assert.match(missing[0].why, /no test with this exact title/);
    assert.equal(missingControlPairCases(ledger, () => null)[0].why, 'the test file does not exist');
  });

  it('testCaseTitles reads it/test/describe titles in any quote, unescaped', () => {
    const src = [
      "describe('suite', () => {",
      "  it(\"double \\\"quoted\\\"\", () => {});",
      "  it('it\\'s escaped', () => {});",
      '  test(`template, no holes`, () => {});',
      "  it.skip('skipped still declares', () => {});",
      '});',
    ].join('\n');
    assert.deepEqual(testCaseTitles(src), ['suite', 'double "quoted"', "it's escaped", 'template, no holes', 'skipped still declares']);
  });

  it('control: a title in a comment, a regex .test() call and a computed template are not cases', () => {
    const src = [
      "// it('commented out', () => {});",
      "/* test('in a block comment', () => {}); */",
      "const ok = /x/.test('not a case');",
      "const s = \"it('inside a string')\";",
      'for (const k of keys) it(`computed ${k}`, () => {});',
      "it('the real one', () => {});",
    ].join('\n');
    assert.deepEqual(testCaseTitles(src), ['the real one']);
  });
});

describe('false-positive SLA — offline, every gate', () => {
  it('no open report on the ledger is past the SLA', () => {
    const result = checkLedgerSla(loadLedger());
    console.log(`[false-positive-ledger] offline SLA: ${result.open} open report(s) on the ledger, ${result.breaches.length} past 7 days`);
    assert.ok(result.ok, `open past the SLA:\n${result.breaches.map((b) => `  ${b.rule}${b.issue ? ` (#${b.issue})` : ''}: ${b.ageDays}d`).join('\n')}`);
  });

  const now = new Date('2026-10-15T00:00:00Z');
  const open = (date) => ({ rule: 'r', reported: { date, issue: 9, basis: 'issue-created' }, retracted: null });

  it('positive control: an open entry 8 days old is a breach, named', () => {
    const result = checkLedgerSla({ entries: [open('2026-10-07T00:00:00Z')] }, now);
    assert.equal(result.ok, false);
    assert.deepEqual(result.breaches, [{ rule: 'r', issue: 9, ageDays: 8 }]);
  });

  it('negative control: an open entry 3 days old, and a retracted one of any age, are not', () => {
    const retracted = { rule: 'r', reported: { date: '2026-01-01T00:00:00Z', issue: null, basis: 'first-fix-commit' }, retracted: { date: '2026-01-02T00:00:00Z', pr: 1 } };
    const result = checkLedgerSla({ entries: [open('2026-10-12T00:00:00Z'), retracted] }, now);
    assert.equal(result.ok, true);
    assert.equal(result.open, 1);
  });

  it('an open entry needs no control pair yet; a retraction without one is invalid', () => {
    assert.deepEqual(validateEntry(open('2026-10-12T00:00:00Z')), []);
    const noCase = { rule: 'r', reported: { date: '2026-01-01T00:00:00Z', issue: null, basis: 'first-fix-commit' }, retracted: { date: '2026-01-02T00:00:00Z', pr: 1 }, controlPairTest: 'tests/x.test.js' };
    assert.ok(validateEntry(noCase).some((p) => /controlPairCase/.test(p)));
  });
});

describe('false-positive ledger — the build regenerates the public counter', () => {
  const prebuild = JSON.parse(fs.readFileSync(path.join(ROOT, 'website', 'package.json'), 'utf8')).scripts.prebuild || '';

  it('the website prebuild runs the generator, website copy only', () => {
    assert.match(prebuild, /node \.\.\/scripts\/generate-fp-ledger-stats\.js --website-only(?:\s|$|&)/);
  });

  it('/trust claims build-time regeneration only while the prebuild does it', () => {
    const trust = fs.readFileSync(path.join(ROOT, 'website', 'app', 'trust', 'trust-content-2.ts'), 'utf8');
    if (/regenerated at (?:every build|build time)/.test(trust)) {
      assert.ok(prebuild.includes('generate-fp-ledger-stats.js'), '/trust says "regenerated at every build" but the prebuild never runs the generator');
    }
  });

  it('--website-only writes the website copy from the entries and never touches the ledger', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fp-ledger-'));
    try {
      const ledger = loadLedger();
      const staleText = JSON.stringify({ ...ledger, reportedCount: 1 }, null, 2) + '\n';
      const ledgerPath = path.join(dir, 'retractions.json');
      const outPath = path.join(dir, 'fp-ledger-stats.json');
      fs.writeFileSync(ledgerPath, staleText);
      runGenerator(['--website-only', `--ledger=${ledgerPath}`, `--out=${outPath}`]);
      assert.equal(fs.readFileSync(ledgerPath, 'utf8'), staleText, 'the prebuild mode rewrote the ledger');
      assert.deepEqual(JSON.parse(fs.readFileSync(outPath, 'utf8')), computeStats(ledger), 'the copy must come from the entries, not the stale derived field');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('false-positive SLA guard — pure logic', () => {
  const now = new Date('2026-09-26T00:00:00Z');

  it('flags an open issue older than 7 days with no closing label', () => {
    const result = checkSla(
      [{ number: 1, createdAt: '2026-09-01T00:00:00Z', labels: [{ name: 'false-positive' }] }],
      now
    );
    assert.equal(result.ok, false);
    assert.equal(result.breaches.length, 1);
    assert.equal(result.breaches[0].number, 1);
  });

  it('does not flag an issue already labelled retracted', () => {
    const result = checkSla(
      [{ number: 2, createdAt: '2026-09-01T00:00:00Z', labels: [{ name: 'false-positive' }, { name: 'retracted' }] }],
      now
    );
    assert.equal(result.ok, true);
  });

  it('does not flag an issue labelled not-a-false-positive', () => {
    const result = checkSla(
      [{ number: 3, createdAt: '2026-09-01T00:00:00Z', labels: [{ name: 'false-positive' }, { name: 'not-a-false-positive' }] }],
      now
    );
    assert.equal(result.ok, true);
  });

  it('does not flag an issue still inside the 7-day window', () => {
    const result = checkSla(
      [{ number: 4, createdAt: '2026-09-21T00:00:00Z', labels: [{ name: 'false-positive' }] }],
      now
    );
    assert.equal(result.ok, true);
  });

  it('is a positive control: several breaches are all reported, not just the first', () => {
    const result = checkSla(
      [
        { number: 5, createdAt: '2026-09-01T00:00:00Z', labels: [{ name: 'false-positive' }] },
        { number: 6, createdAt: '2026-08-01T00:00:00Z', labels: [{ name: 'false-positive' }] },
      ],
      now
    );
    assert.equal(result.breaches.length, 2);
  });
});

describe('false-positive SLA guard — live check (network, opt-in)', () => {
  const enabled = process.env.GATETEST_FP_SLA_NETWORK_CHECK === '1';
  it(
    'no open false-positive issue on the real repo breaches the 7-day SLA',
    { skip: !enabled ? 'not checked: set GATETEST_FP_SLA_NETWORK_CHECK=1 (with `gh auth login` done) to run this against the live issue tracker; the offline ledger check above ran' : false },
    () => {
      if (!ghAvailable()) {
        console.log('[false-positive-ledger] gh is not authenticated — not checked');
        return;
      }
      const issues = fetchOpenFalsePositiveIssues(REPO);
      const result = checkSla(issues);
      assert.ok(
        result.ok,
        `false-positive SLA breached:\n${result.breaches.map((b) => `  #${b.number} open ${b.ageDays}d, no retracted/not-a-false-positive label`).join('\n')}`
      );
    }
  );
});
