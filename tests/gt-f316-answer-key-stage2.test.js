'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const {
  CLEANVUL_LIMITS,
  filterCleanVulCommitPair,
  clopperPearsonLowerBound,
  scoreAnswerKeyStage2,
  assertNoLabCacheInRepo,
} = require('../src/core/answer-key-stage2');

const sha = (ch, idx = 0) => `${String(idx).padStart(4, '0')}${ch.repeat(36)}`.slice(0, 40);

function makePair(id, rule, idx, extra = {}) {
  return {
    id, rule,
    preFixSha: sha('a', idx),
    fixSha: sha('b', idx),
    files: [`src/mod-${idx}.js`],
    changedFiles: 1, hunks: 2, changedLines: 18,
    controls: {
      positive: { file: `src/mod-${idx}.js`, changedRanges: [{ start: 10, end: 25 }] },
      quiet: { file: `src/mod-${idx}.js` },
    },
    ...extra,
  };
}

describe('filterCleanVulCommitPair (CleanVul fix-commit filter)', () => {
  it('accepts focused fixes with pinned 40-char hex SHAs within CleanVul bounds', () => {
    const res = filterCleanVulCommitPair(makePair('GHSA-1', 'sqli:raw', 1, {
      files: ['src/db.js', 'src/query.js'],
      changedFiles: CLEANVUL_LIMITS.maxFiles,
      hunks: CLEANVUL_LIMITS.maxHunks,
      changedLines: CLEANVUL_LIMITS.maxChangedLines,
    }));
    assert.equal(res.accepted, true);
    assert.deepEqual(res.reasons, []);
  });

  it('rejects unpinned/identical SHAs, version-bump-only commits, and large refactors', () => {
    const badSha = filterCleanVulCommitPair(makePair('GHSA-2', 'sqli:raw', 2, { preFixSha: 'abc123', fixSha: 'abc123' }));
    assert.equal(badSha.accepted, false);
    assert.ok(badSha.reasons.some((r) => /40-char hex/.test(r)));

    const sameSha = filterCleanVulCommitPair(makePair('GHSA-3', 'sqli:raw', 3, { fixSha: sha('a', 3) }));
    assert.equal(sameSha.accepted, false);
    assert.ok(sameSha.reasons.some((r) => /distinct/.test(r)));

    const lockOnly = filterCleanVulCommitPair(makePair('GHSA-4', 'dep:cve', 4, { files: ['package.json', 'package-lock.json'], changedFiles: 2 }));
    assert.equal(lockOnly.accepted, false);
    assert.ok(lockOnly.reasons.some((r) => /version-bump-only/.test(r)));

    const flaggedBump = filterCleanVulCommitPair(makePair('GHSA-5', 'dep:cve', 5, { versionBumpOnly: true }));
    assert.equal(flaggedBump.accepted, false);

    const refactor = filterCleanVulCommitPair(makePair('GHSA-6', 'sqli:raw', 6, { changedFiles: 4, hunks: 6, changedLines: 121 }));
    assert.equal(refactor.accepted, false);
    assert.equal(refactor.reasons.filter((r) => /large-refactor/.test(r)).length, 3);
  });
});

describe('clopperPearsonLowerBound (exact one-sided binomial lower bound)', () => {
  it('returns 0 when total === 0 or tp === 0 and rejects invalid counts/alpha', () => {
    assert.equal(clopperPearsonLowerBound(0, 0), 0);
    assert.equal(clopperPearsonLowerBound(0, 50), 0);
    assert.throws(() => clopperPearsonLowerBound(10, 5), RangeError);
    assert.throws(() => clopperPearsonLowerBound(5, 10, 0), RangeError);
    assert.throws(() => clopperPearsonLowerBound(5, 10, 1), RangeError);
  });

  it('matches ADR-034 thresholds and standard statistical table values', () => {
    assert.ok(clopperPearsonLowerBound(58, 58) < 0.95);
    assert.ok(clopperPearsonLowerBound(59, 59) >= 0.95);
    assert.ok(clopperPearsonLowerBound(91, 92) < 0.95);
    assert.ok(clopperPearsonLowerBound(92, 93) >= 0.95);
    assert.ok(clopperPearsonLowerBound(298, 298) < 0.99);
    assert.ok(clopperPearsonLowerBound(299, 299) >= 0.99);
    assert.ok(clopperPearsonLowerBound(472, 473) >= 0.99);
    assert.ok(Math.abs(clopperPearsonLowerBound(10, 10) - 0.741134) < 1e-4);
    assert.ok(Math.abs(clopperPearsonLowerBound(18, 20) - 0.717381) < 1e-4);
    assert.ok(Math.abs(clopperPearsonLowerBound(95, 100) - 0.897747) < 1e-4);
  });
});

describe('scoreAnswerKeyStage2 (control pairs, changed-line matching, 200+ batch)', () => {
  it('counts pre-fix findings strictly inside changedRanges and marks missing controls NOT CHECKED', () => {
    const pairs = [
      makePair('P-IN', 'sqli:raw', 1),
      makePair('P-OUT', 'sqli:raw', 2),
      makePair('P-DEAF', 'ssrf:tainted', 6),
      makePair('P-NO-QUIET', 'sqli:raw', 3, { controls: { positive: { file: 'src/a.js', changedRanges: [[1, 5]] } } }),
      makePair('P-NO-POS', 'sqli:raw', 4, { controls: { quiet: { file: 'src/b.js' } } }),
      makePair('P-NO-FIND', 'sqli:raw', 5),
    ];
    const findings = {
      'P-IN': { preFix: [{ file: 'src/mod-1.js', line: 15, rule: 'sqli:raw' }], postFix: [] },
      'P-OUT': { preFix: [{ file: 'src/mod-2.js', line: 40, rule: 'sqli:raw' }], postFix: [{ file: 'src/mod-2.js', line: 12, rule: 'sqli:raw' }] },
      'P-DEAF': { preFix: [], postFix: [] },
      'P-NO-QUIET': { preFix: [], postFix: [] },
      'P-NO-POS': { preFix: [], postFix: [] },
      'P-NO-FIND': { preFix: [] },
    };
    const res = scoreAnswerKeyStage2(pairs, findings);
    assert.equal(res.pairsScored, 3);
    assert.equal(res.uncheckedKeys.length, 3);
    assert.ok(res.uncheckedKeys.every((u) => u.status === 'NOT CHECKED'));
    assert.deepEqual([res.rules['sqli:raw'].tp, res.rules['sqli:raw'].fp, res.rules['sqli:raw'].fn], [1, 1, 1]);
    assert.equal(res.rules['sqli:raw'].status, 'BLOCKED');
    assert.deepEqual([res.rules['ssrf:tainted'].precision, res.rules['ssrf:tainted'].clopperPearsonLower95, res.rules['ssrf:tainted'].status], [null, 0, 'NOT CHECKED']);
  });

  it('scores >= 200 deterministic stage-2 pairs across CleanVul, CodeQL, and rejected keys', () => {
    const pairs = [];
    const findings = {};
    for (let i = 0; i < 65; i += 1) {
      const id = `GHSA-SQL-${i}`;
      pairs.push(makePair(id, 'injection:sql-concat', i));
      findings[id] = { preFix: [{ file: `src/mod-${i}.js`, line: 14, rule: 'injection:sql-concat' }], postFix: [] };
    }
    for (let i = 0; i < 95; i += 1) {
      const id = `OSV-CMD-${i}`;
      pairs.push(makePair(id, 'injection:cmd-exec', 100 + i));
      findings[id] = {
        preFix: i < 93 ? [{ file: `src/mod-${100 + i}.js`, line: 20, rule: 'injection:cmd-exec' }] : [],
        postFix: i === 0 ? [{ file: `src/mod-${100 + i}.js`, line: 20, rule: 'injection:cmd-exec' }] : [],
      };
    }
    for (let i = 0; i < 50; i += 1) {
      const id = `CODEQL-XSS-${i}`;
      pairs.push({
        id, rule: 'xss:innerhtml',
        controls: { positive: { file: `bad/c-${i}.js`, changedRanges: [[5, 12]] }, quiet: { file: `good/c-${i}.js` } },
      });
      findings[id] = {
        preFix: i < 40 ? [{ file: `bad/c-${i}.js`, line: 8, rule: 'xss:innerhtml' }] : [],
        postFix: i < 5 ? [{ file: `good/c-${i}.js`, line: 8, rule: 'xss:innerhtml' }] : [],
      };
    }
    for (let i = 0; i < 3; i += 1) {
      pairs.push(makePair(`BUMP-${i}`, 'injection:sql-concat', 300 + i, { files: ['package.json', 'yarn.lock'], changedFiles: 2 }));
      pairs.push(makePair(`REFACTOR-${i}`, 'injection:sql-concat', 310 + i, { changedLines: 250 }));
      pairs.push(makePair(`MISSING-CTRL-${i}`, 'xss:innerhtml', 320 + i, { controls: { positive: { file: 'x.js', changedRanges: [[1, 2]] } } }));
    }
    const res = scoreAnswerKeyStage2(pairs, findings);
    assert.equal(res.pairsScored, 210);
    assert.ok(res.pairsScored >= 200);
    assert.equal(res.uncheckedKeys.length, 9);
    assert.ok(res.uncheckedKeys.every((u) => u.status === 'NOT CHECKED'));

    const sql = res.rules['injection:sql-concat'];
    assert.deepEqual([sql.tp, sql.fp, sql.fn, sql.status], [65, 0, 0, 'PASSED']);
    assert.ok(sql.clopperPearsonLower95 >= 0.95);

    const cmd = res.rules['injection:cmd-exec'];
    assert.deepEqual([cmd.tp, cmd.fp, cmd.fn, cmd.status], [93, 1, 2, 'PASSED']);
    assert.ok(cmd.clopperPearsonLower95 >= 0.95);

    const xss = res.rules['xss:innerhtml'];
    assert.deepEqual([xss.tp, xss.fp, xss.fn, xss.status], [40, 5, 10, 'BLOCKED']);
    assert.ok(xss.clopperPearsonLower95 < 0.95);
  });
});

describe('assertNoLabCacheInRepo (lab-cache isolation guard)', () => {
  it('flags lab-cache artifacts and passes clean repo paths (control pair)', () => {
    const dirty = assertNoLabCacheInRepo([
      'src/core/answer-key-stage2.js', '.lab-cache/realvuln/repo/app.py',
      'benchmarks/raw/osv-dump.json', 'cleanvul-cache/pair-001.diff',
    ]);
    assert.equal(dirty.clean, false);
    assert.deepEqual(dirty.violations, ['.lab-cache/realvuln/repo/app.py', 'benchmarks/raw/osv-dump.json', 'cleanvul-cache/pair-001.diff']);
    assert.equal(assertNoLabCacheInRepo(['src/core/answer-key-stage2.js', 'benchmarks/BAKEOFF.md']).clean, true);
    assert.equal(assertNoLabCacheInRepo(null).clean, false);
  });

  it('verifies real repository tree contains zero tracked lab-cache files', () => {
    const repoDir = fs.existsSync('/Users/tallrig/gatetest') ? '/Users/tallrig/gatetest' : path.join(__dirname, '..');
    const tracked = execFileSync('git', ['ls-files'], { cwd: repoDir, encoding: 'utf8' }).split(/\r?\n/).filter(Boolean);
    assert.ok(tracked.length > 100, 'anti-vacuity: real repo tree must list tracked files');
    const check = assertNoLabCacheInRepo(tracked);
    assert.equal(check.clean, true, `unexpected lab-cache files: ${check.violations.join(', ')}`);
  });
});
