'use strict';
/**
 * RULES-LANG item 4: an info rule is a finding that does not block, recorded
 * the way the rest of the engine records one (`passed: false`, severity
 * 'info', TestResult.infoFindingChecks) instead of as a PASSED check, which
 * hid Console.WriteLine, println, print, puts and force-unwrap from reports.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { run } = require('./rules-lang-helpers');
const { TestResult } = require('../src/core/runner');
const { runLanguageChecks } = require('../src/core/universal-checker');

const SRC = 'public class A {\n  void F() {\n    Console.WriteLine("x");\n  }\n}\n';

/** Run the csharp rules over `source` into a real TestResult. */
function scan(source) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-rules-lang-'));
  try {
    fs.writeFileSync(path.join(root, 'A.cs'), source);
    const result = new TestResult('csharp');
    runLanguageChecks('csharp', root, result);
    return result;
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

describe('info rules are findings that do not block (one representation)', () => {
  it('an info rule is recorded as a failing info check, never as a pass', () => {
    const all = run('csharp', SRC).filter((c) => c.name.startsWith('csharp:console-writeline:'));
    assert.equal(all.length, 1);
    assert.equal(all[0].passed, false);
    assert.equal(all[0].severity, 'info');
  });

  it('it lands in infoFindingChecks and never blocks the gate', () => {
    const result = scan(SRC);
    assert.equal(result.infoFindingChecks.filter((c) => c.name.startsWith('csharp:console-writeline:')).length, 1);
    assert.equal(result.blockingErrorChecks.length, 0);
    assert.equal(result.errorChecks.length, 0);
    assert.equal(result.warningChecks.length, 0);
  });

  it('the summary counts the note and the issue count stays about findings that matter', () => {
    const summary = run('csharp', SRC).find((c) => c.name === 'csharp:summary');
    assert.match(summary.message, /0 issue\(s\) found, 1 informational note\(s\)/);
  });

  it('control: a blocking rule beside an info rule still fails the gate', () => {
    assert.equal(scan(`${SRC}try { F(); } catch (Exception) { }\n`).blockingErrorChecks.length, 1);
  });
});
