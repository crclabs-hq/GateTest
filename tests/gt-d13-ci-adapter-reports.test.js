'use strict';

const { describe, it } = require('node:test');
const assert = require('assert');
const {
  formatBitbucketCodeInsights,
  formatAzureDevOpsPrStatus,
  formatPreCommitHookVerdict,
} = require('../src/core/ci-adapter-reports');

const CLEAN_SUMMARY = {
  gateStatus: 'PASSED',
  blockingCount: 0,
  warningCount: 1,
  notCheckedCount: 0,
  unparsedFiles: 0,
  findings: [
    { ruleId: 'lint:unused', severity: 'low', file: 'src/util.js', line: 12, message: 'Unused helper variable', blocking: false },
  ],
  reportUrl: 'https://reports.example.test/runs/42',
};

const BLOCKED_SUMMARY = {
  gateStatus: 'BLOCKED',
  blockingCount: 2,
  warningCount: 1,
  notCheckedCount: 0,
  unparsedFiles: 0,
  findings: [
    { ruleId: 'style:minor', severity: 'low', file: 'src/z.js', line: 5, message: 'Minor style note', blocking: false },
    { ruleId: 'sqli:raw', severity: 'critical', file: 'src/db.js', line: 19, message: 'Unsanitized SQL query', blocking: true },
    { ruleId: 'auth:bypass', severity: 'error', file: 'src\\auth.js', line: 42, message: 'Missing auth check', blocking: true },
  ],
  reportUrl: 'https://reports.example.test/runs/99',
};

describe('GT-D.13 Bitbucket Code Insights adapter', () => {
  it('emits PASSED only on clean PASSED summary with zero unparsed and zero notChecked', () => {
    const out = formatBitbucketCodeInsights(CLEAN_SUMMARY);
    assert.strictEqual(out.result, 'PASSED');
    assert.strictEqual(out.gateStatus, 'PASSED');
    assert.strictEqual(out.report.result, 'PASSED');
    assert.strictEqual(out.report.external_id, 'gatetest-gate');
    assert.strictEqual(out.report.link, 'https://reports.example.test/runs/42');
    assert.strictEqual(out.annotations.length, 1);
    assert.strictEqual(out.annotations[0].severity, 'LOW');
    assert.strictEqual(out.annotations[0].annotation_type, 'CODE_SMELL');
    assert.strictEqual(out.truncatedAnnotations, 0);
  });

  it('emits FAILED on BLOCKED and maps/sorts severities deterministically', () => {
    const first = formatBitbucketCodeInsights(BLOCKED_SUMMARY, { reportId: 'gt-sec' });
    const shuffled = formatBitbucketCodeInsights(
      { ...BLOCKED_SUMMARY, findings: [...BLOCKED_SUMMARY.findings].reverse() },
      { reportId: 'gt-sec' },
    );
    assert.strictEqual(first.result, 'FAILED');
    assert.strictEqual(first.report.result, 'FAILED');
    assert.deepStrictEqual(first.annotations.map((a) => a.severity), ['CRITICAL', 'HIGH', 'LOW']);
    assert.deepStrictEqual(first.annotations.map((a) => a.annotation_type), ['VULNERABILITY', 'VULNERABILITY', 'CODE_SMELL']);
    assert.strictEqual(first.annotations[1].path, 'src/auth.js');
    assert.strictEqual(first.annotations[1].line, 42);
    assert.deepStrictEqual(first, shuffled);
  });

  it('enforces three-state honesty: never PASSED when NOT CHECKED, unparsedFiles > 0, or notCheckedCount > 0', () => {
    const cases = [
      { gateStatus: 'NOT CHECKED', blockingCount: 0, warningCount: 0, notCheckedCount: 2, unparsedFiles: 0, findings: [] },
      { gateStatus: 'PASSED', blockingCount: 0, warningCount: 0, notCheckedCount: 0, unparsedFiles: 3, findings: [] },
      { gateStatus: 'PASSED', blockingCount: 0, warningCount: 0, notCheckedCount: 1, unparsedFiles: 0, findings: [] },
      { gateStatus: 'PASSED', blockingCount: 0, warningCount: 0, notCheckedCount: 0, unparsedFiles: ['broken.py'], findings: [] },
      null,
    ];
    for (const c of cases) {
      const out = formatBitbucketCodeInsights(c);
      assert.strictEqual(out.result, 'PENDING');
      assert.strictEqual(out.report.result, 'PENDING');
      assert.strictEqual(out.gateStatus, 'NOT CHECKED');
      assert.match(out.report.details, /NOT CHECKED/);
    }
    const falseCleanBlocked = formatBitbucketCodeInsights({ ...CLEAN_SUMMARY, blockingCount: 1 });
    assert.strictEqual(falseCleanBlocked.result, 'FAILED');
    assert.strictEqual(falseCleanBlocked.gateStatus, 'BLOCKED');
  });

  it('bounds annotations via maxAnnotations and redacts credentials before truncating', () => {
    const fakeTok = ['ghp', '_1234567890abcdef1234567890abcdef'].join('');
    const longBody = 'x'.repeat(500);
    const summary = {
      ...BLOCKED_SUMMARY,
      reportUrl: 'javascript:alert(1)',
      findings: [
        { ruleId: 'sec:leak', severity: 'critical', file: 'src/a.js', line: 7, message: `Bearer secretTokenValue99 password=mySecret99 token=${fakeTok} https://u:p@db.internal ${longBody}` },
        { ruleId: 'sec:two', severity: 'medium', file: 'src/b.js', line: 8, message: 'Medium bug' },
        { ruleId: 'sec:three', severity: 'low', file: 'src/c.js', line: 9, message: 'Low note' },
      ],
    };
    const out = formatBitbucketCodeInsights(summary, { maxAnnotations: 2 });
    assert.strictEqual(out.annotations.length, 2);
    assert.strictEqual(out.truncatedAnnotations, 1);
    assert.strictEqual(out.report.link, undefined);
    const msg = out.annotations[0].summary;
    assert.ok(msg.length <= 450 && msg.endsWith('...'));
    assert.ok(!msg.includes('secretTokenValue99'));
    assert.ok(!msg.includes('mySecret99'));
    assert.ok(!msg.includes(fakeTok));
    assert.ok(!msg.includes('u:p@'));
    assert.ok(msg.includes('[REDACTED]'));
  });
});

describe('GT-D.13 Azure DevOps PR Status adapter', () => {
  it('emits succeeded on clean PASSED and strips URL credentials', () => {
    const out = formatAzureDevOpsPrStatus(
      { ...CLEAN_SUMMARY, reportUrl: 'https://alice:topsecret@reports.example.test/pr/7' },
      { contextName: 'gatetest-pr', contextGenre: 'quality-gate' },
    );
    assert.strictEqual(out.state, 'succeeded');
    assert.strictEqual(out.gateStatus, 'PASSED');
    assert.deepStrictEqual(out.context, { name: 'gatetest-pr', genre: 'quality-gate' });
    assert.strictEqual(out.targetUrl, 'https://reports.example.test/pr/7');
    assert.ok(!out.targetUrl.includes('topsecret'));
  });

  it('emits failed on BLOCKED and error (never succeeded) on NOT CHECKED or unparsedFiles > 0', () => {
    const blocked = formatAzureDevOpsPrStatus(BLOCKED_SUMMARY);
    assert.strictEqual(blocked.state, 'failed');
    assert.deepStrictEqual(blocked.context, { name: 'gatetest', genre: 'security-gate' });
    assert.strictEqual(blocked.counts.blocking, 2);

    const incomplete = formatAzureDevOpsPrStatus({ ...CLEAN_SUMMARY, unparsedFiles: 2 });
    assert.strictEqual(incomplete.state, 'error');
    assert.strictEqual(incomplete.gateStatus, 'NOT CHECKED');
    assert.match(incomplete.description, /NOT CHECKED/);
    assert.match(incomplete.description, /2 unparsed/);
    assert.ok(incomplete.description.length <= 256);

    const underscoreNc = formatAzureDevOpsPrStatus({ gateStatus: 'NOT_CHECKED', blockingCount: 0, warningCount: 0, notCheckedCount: 1, unparsedFiles: 0, findings: [] });
    assert.strictEqual(underscoreNc.state, 'error');
    assert.strictEqual(underscoreNc.gateStatus, 'NOT CHECKED');
  });
});

describe('GT-D.13 Pre-commit hook verdict adapter', () => {
  it('returns exitCode 0 only on clean PASSED and 1 on BLOCKED with exact file:line pointers', () => {
    const pass = formatPreCommitHookVerdict(CLEAN_SUMMARY);
    assert.strictEqual(pass.exitCode, 0);
    assert.strictEqual(pass.shouldBlock, false);
    assert.strictEqual(pass.gateStatus, 'PASSED');
    assert.match(pass.lines[0], /PASSED/);

    const fail = formatPreCommitHookVerdict(BLOCKED_SUMMARY);
    assert.strictEqual(fail.exitCode, 1);
    assert.strictEqual(fail.shouldBlock, true);
    assert.strictEqual(fail.gateStatus, 'BLOCKED');
    assert.ok(fail.lines.some((l) => l.includes('src/db.js:19')));
    assert.ok(fail.lines.some((l) => l.includes('src/auth.js:42')));
    assert.strictEqual(fail.summary, fail.lines.join('\n'));
  });

  it('returns exitCode 2 on NOT CHECKED by default and preserves NOT CHECKED status when failOnNotChecked=false', () => {
    const incomplete = { ...CLEAN_SUMMARY, unparsedFiles: 1, notCheckedCount: 2 };
    const strict = formatPreCommitHookVerdict(incomplete);
    assert.strictEqual(strict.exitCode, 2);
    assert.strictEqual(strict.shouldBlock, true);
    assert.strictEqual(strict.gateStatus, 'NOT CHECKED');
    assert.match(strict.summary, /NOT CHECKED/);

    const advisory = formatPreCommitHookVerdict(incomplete, { failOnNotChecked: false });
    assert.strictEqual(advisory.exitCode, 0);
    assert.strictEqual(advisory.shouldBlock, false);
    assert.strictEqual(advisory.gateStatus, 'NOT CHECKED');
    assert.match(advisory.summary, /failOnNotChecked=false/);
  });
});
