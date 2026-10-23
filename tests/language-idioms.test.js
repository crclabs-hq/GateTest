'use strict';
/**
 * The `exempt(line, lines, i, match, content)` hook of src/core/universal-checker.js
 * and the idiom proofs in src/core/language-idioms.js. Per-language fixtures
 * (flask, django, laravel, rails, axum, ktor) live in tests/{python,php,ruby,
 * rust-lang,kotlin}.test.js; this file holds what is true of the HOOK:
 *   - a line is exempt only when EVERY match on it is proven (an independent
 *     review found `$m = "eval("; eval($_GET['x']);` going quiet because only
 *     the first match was examined);
 *   - a proof that throws never drops the finding;
 *   - the hook shape `(line, lines, i, ...)` is the one other proofs share.
 */
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const os = require('os');

const { LANGUAGE_SPECS, runLanguageChecks } = require('../src/core/universal-checker');

function makeResult() {
  return {
    checks: [],
    addCheck(name, passed, details = {}) { this.checks.push({ name, passed, ...details }); },
  };
}

describe('universal-checker exempt hook', () => {
  let tmp;
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-idiom-hook-')); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  function scan(lang, file, source) {
    fs.mkdirSync(path.join(tmp, 'src'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'src', file), source);
    const result = makeResult();
    runLanguageChecks(lang, tmp, result);
    return result.checks.filter((c) => !c.passed && c.severity === 'error').map((c) => c.name.split(':')[1]);
  }

  it('PHP: a quoted eval( does not exempt a real eval( on the same line', () => {
    assert.deepStrictEqual(scan('php', 'a.php', '<?php\n$m = "eval("; eval($_GET[\'x\']);\n'), ['eval']);
  });

  it('PHP: the quoted eval( alone is still quiet', () => {
    assert.deepStrictEqual(scan('php', 'a.php', '<?php\n$m = "eval(";\n'), []);
  });

  it('Kotlin: an unsupported-feature TODO does not exempt a bare TODO() on the same line', () => {
    assert.deepStrictEqual(scan('kotlin', 'A.kt', 'fun f(): Int { TODO("x is not supported"); TODO() }\n'), ['todo-call']);
  });

  it('Kotlin: two unsupported-feature TODOs on one line are both proven and quiet', () => {
    assert.deepStrictEqual(scan('kotlin', 'A.kt', 'val a get() = TODO("a is not supported"); val b get() = TODO("b is not supported")\n'), []);
  });

  describe('proof failures', () => {
    let added;
    beforeEach(() => { added = null; });
    afterEach(() => {
      if (added) LANGUAGE_SPECS.php.patterns.splice(LANGUAGE_SPECS.php.patterns.indexOf(added), 1);
    });
    const withProof = (exempt) => {
      added = { name: 'probe', pattern: /PROBE_TOKEN/, severity: 'error', exempt, message: 'probe', suggestion: '' };
      LANGUAGE_SPECS.php.patterns.push(added);
    };

    it('a proof that throws keeps the finding (never swallows it, never crashes the scan)', () => {
      withProof(() => { throw new Error('boom'); });
      assert.deepStrictEqual(scan('php', 'p.php', '<?php\necho PROBE_TOKEN;\n'), ['probe']);
    });

    it('CONTROL: a proof that answers true drops the finding', () => {
      withProof(() => true);
      assert.deepStrictEqual(scan('php', 'p.php', '<?php\necho PROBE_TOKEN;\n'), []);
    });

    it('the proof receives (line, lines, index, match, content)', () => {
      let seen = null;
      withProof((line, lines, i, m, content) => { seen = { line, lines, i, m, content }; return true; });
      scan('php', 'p.php', '<?php\necho PROBE_TOKEN;\n');
      assert.strictEqual(seen.line, 'echo PROBE_TOKEN;');
      assert.strictEqual(seen.lines[seen.i], seen.line);
      assert.strictEqual(seen.m[0], 'PROBE_TOKEN');
      assert.strictEqual(seen.m.index, 5);
      assert.ok(seen.content.includes('PROBE_TOKEN'));
    });

    it('every match is judged: proof true for the first and false for the second keeps the finding', () => {
      withProof((line, lines, i, m) => m.index === 5);
      assert.deepStrictEqual(scan('php', 'p.php', '<?php\necho PROBE_TOKEN; PROBE_TOKEN;\n'), ['probe']);
    });
  });
});
