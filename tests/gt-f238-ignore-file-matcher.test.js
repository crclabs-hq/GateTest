'use strict';
// Control-pair tests for GT-F.238 (KI 193): canonical printed rule-key matching
// and ignoreFile.notApplied diagnostics.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const {
  parseIgnoreEntry,
  parseIgnoreText,
  loadIgnoreEntries,
  applyIgnoreEntries,
} = require('../src/core/ignore-rule-matcher');

const mkFinding = (module, ruleKey, file, line) => ({ module, ruleKey, file, ...(line ? { line } : {}) });

describe('Control 1: every printed rule-key shape suppresses its exact finding', () => {
  it('suppresses scoped npm packages, one-word checks, non-module heads, and module:rule[:path]', () => {
    const ignoreText = [
      '# header comment',
      '',
      'cve-feed:@babel/traverse',
      'dependencies:@scope/pkg:CVE-2025-1234',
      'no-console # inline comment',
      'eval',
      'secrets',
      'a11y:img-alt',
      'cookie-sec:py-httponly-false',
      'tf-iam-wildcard-admin',
      'security:sql-injection',
      'security:xss:src/legacy/a.js',
    ].join('\n');

    const parsed = parseIgnoreText(ignoreText);
    assert.equal(parsed.status, 'ok');

    const matched = [
      mkFinding('cveFeed', 'cve-feed:@babel/traverse', 'package.json'),
      mkFinding('dependencies', 'dependencies:@scope/pkg:CVE-2025-1234', 'package-lock.json'),
      mkFinding('codeQuality', 'no-console', 'src/app.js'),
      mkFinding('security', 'security:eval:src/eval.js:9', 'src/eval.js'),
      mkFinding('secrets', 'secrets:aws-key', 'src/env.js'),
      mkFinding('accessibility', 'a11y:img-alt:src/Page.jsx:14', 'src/Page.jsx'),
      mkFinding('webSecurity', 'cookie-sec:py-httponly-false', 'app.py'),
      mkFinding('iac', 'tf-iam-wildcard-admin', 'infra/main.tf'),
      mkFinding('security', 'security:sql-injection', 'src/db.js'),
      mkFinding('security', 'security:xss', 'src/legacy/a.js'),
    ];
    const controls = [
      mkFinding('cveFeed', 'cve-feed:@babel/core', 'package.json'),
      mkFinding('dependencies', 'dependencies:@scope/pkg:CVE-2025-9999', 'package-lock.json'),
      mkFinding('codeQuality', 'codeQuality:no-debugger', 'src/app.js'),
      mkFinding('accessibility', 'a11y:button-name', 'src/Page.jsx'),
      mkFinding('security', 'security:xss', 'src/app/b.js'),
    ];

    const res = applyIgnoreEntries([...matched, ...controls], parsed.entries);
    assert.equal(res.status, 'ok');
    assert.equal(res.suppressedFindings.length, matched.length);
    assert.deepEqual(res.activeFindings, controls);
    assert.deepEqual(res.notApplied, []);
    assert.deepEqual(res.ignoreFile.notApplied, []);
  });

  it('distinguishes scoped package names with hyphens vs underscores and @ vs non-@', () => {
    const entry = parseIgnoreEntry('cve-feed:@scope/my-pkg', 1);
    assert.equal(entry.valid, true);
    assert.equal(entry.keyShape, 'scoped_package');

    const findings = [
      mkFinding('cveFeed', 'cve-feed:@scope/my-pkg', 'package.json'),
      mkFinding('cveFeed', 'cve-feed:@scope/my_pkg', 'package.json'),
      mkFinding('cveFeed', 'cve-feed:scope-my-pkg', 'package.json'),
    ];
    const res = applyIgnoreEntries(findings, [entry]);
    assert.equal(res.suppressedFindings.length, 1);
    assert.equal(res.suppressedFindings[0].ruleKey, 'cve-feed:@scope/my-pkg');
    assert.equal(res.activeFindings.length, 2);
  });
});

describe('Control 2: exact-path and glob scoping isolate target file and rule', () => {
  it('scopes suppression to exact path and glob while keeping other files and unrelated rules active', () => {
    const entries = [
      parseIgnoreEntry('a11y:img-alt src/legacy/a.js', 1),
      parseIgnoreEntry('no-console src/legacy/**', 2),
      parseIgnoreEntry('cve-feed:@babel/traverse@package.json', 3),
    ];
    assert.ok(entries.every((e) => e.valid));

    const targetExact = mkFinding('accessibility', 'a11y:img-alt', 'src/legacy/a.js');
    const sameRuleOtherFile = mkFinding('accessibility', 'a11y:img-alt', 'src/app/b.js');
    const unrelatedSameFile = mkFinding('accessibility', 'a11y:button-name', 'src/legacy/a.js');
    const targetGlob = mkFinding('codeQuality', 'codeQuality:no-console', 'src/legacy/nested/c.js');
    const globOtherDir = mkFinding('codeQuality', 'codeQuality:no-console', 'src/app/b.js');
    const targetScopedAt = mkFinding('cveFeed', 'cve-feed:@babel/traverse', 'package.json');
    const scopedOtherFile = mkFinding('cveFeed', 'cve-feed:@babel/traverse', 'packages/sub/package.json');

    const res = applyIgnoreEntries(
      [targetExact, sameRuleOtherFile, unrelatedSameFile, targetGlob, globOtherDir, targetScopedAt, scopedOtherFile],
      entries,
    );
    assert.equal(res.status, 'ok');
    assert.deepEqual(res.suppressedFindings, [targetExact, targetGlob, targetScopedAt]);
    assert.deepEqual(res.activeFindings, [sameRuleOtherFile, unrelatedSameFile, globOtherDir, scopedOtherFile]);
    assert.deepEqual(res.notApplied, []);
  });
});

describe('Control 3: typos, unused entries, and malformed lines report in ignoreFile.notApplied', () => {
  it('warns on misspelled keys and suppresses zero findings for them', () => {
    const text = [
      '# keep comment quiet',
      'secuirty:sql-injection',
      'a11y:img-altt src/legacy/a.js',
      'security:sql-injection',
    ].join('\n');
    const { entries } = parseIgnoreText(text);
    const finding = mkFinding('security', 'security:sql-injection', 'src/db.js');
    const res = applyIgnoreEntries([finding], entries);

    assert.equal(res.status, 'ok');
    assert.deepEqual(res.suppressedFindings, [finding]);
    assert.equal(res.activeFindings.length, 0);
    assert.deepEqual(res.notApplied, [
      { line: 2, raw: 'secuirty:sql-injection', ruleKey: 'secuirty:sql-injection', pathGlob: null, reason: 'no_matching_finding' },
      { line: 3, raw: 'a11y:img-altt src/legacy/a.js', ruleKey: 'a11y:img-altt', pathGlob: 'src/legacy/a.js', reason: 'no_matching_finding' },
    ]);
    assert.deepEqual(res.ignoreFile.notApplied, res.notApplied);
  });

  it('rejects malformed lines without suppressing any finding and lists each with its line', () => {
    const overCap = `no-console ${'a/'.repeat(520)}x.js`;
    const entries = [
      parseIgnoreEntry('taint::sink', 1),
      parseIgnoreEntry('@@@', 2),
      parseIgnoreEntry('a11y:img-alt@', 3),
      parseIgnoreEntry('a11y:img-alt src/a.js src/b.js', 4),
      parseIgnoreEntry(overCap, 5),
    ];
    assert.ok(entries.every((e) => !e.valid && e.kind === 'malformed'));

    const finding = mkFinding('accessibility', 'a11y:img-alt', 'src/a.js');
    const res = applyIgnoreEntries([finding], entries);
    assert.equal(res.status, 'ok');
    assert.deepEqual(res.activeFindings, [finding]);
    assert.deepEqual(res.suppressedFindings, []);
    assert.deepEqual(res.notApplied.map((n) => n.line), [1, 2, 3, 4, 5]);
    assert.deepEqual(
      res.notApplied.map((n) => n.reason),
      ['empty_rule_segment', 'invalid_rule_key', 'empty_path_glob', 'unexpected_extra_tokens', 'path_glob_too_long'],
    );
  });
});

describe('Control 4: malformed or unreadable inputs fail closed with status not_checked', () => {
  it('returns not_checked for non-string text, unreadable paths, and invalid apply inputs', () => {
    assert.equal(parseIgnoreText(null).status, 'not_checked');
    assert.equal(parseIgnoreEntry(42, 7).valid, false);
    assert.equal(loadIgnoreEntries('').status, 'not_checked');
    assert.equal(loadIgnoreEntries('/nonexistent/gt-f238/.gatetestignore').status, 'not_checked');
    assert.equal(loadIgnoreEntries(__dirname).status, 'not_checked');

    const sample = [mkFinding('security', 'security:sql-injection', 'src/db.js')];
    for (const [f, e] of [
      [null, []],
      [sample, null],
      [[null], []],
      [sample, [{ kind: 'entry', valid: true }]],
      [sample, [{ bogus: true }]],
    ]) {
      const res = applyIgnoreEntries(f, e);
      assert.equal(res.status, 'not_checked');
      assert.deepEqual(res.suppressedFindings, []);
    }
  });
});
