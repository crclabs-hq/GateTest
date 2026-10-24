'use strict';
/**
 * php:eval — `eval(var_export($v, true).';')` evaluates source that PHP's own
 * serialiser wrote (laravel src/Illuminate/Foundation/Console/
 * ConfigCacheCommand.php:75, verdict #68, 2026-10-24): a serialisability
 * probe over the app's config values. var_export escapes string contents,
 * array keys and object state, so no value can make the evaluated text run
 * code of its choosing. See isVarExportRoundTrip in src/core/language-idioms.js.
 *
 * The positive controls are evals that share the shape and are not a pure
 * round-trip: a second operand, a method named var_export, a one-argument
 * var_export, a second eval on the line.
 */
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const { runLanguageChecks } = require('../src/core/universal-checker');

function makeResult() {
  return {
    checks: [],
    addCheck(name, passed, details = {}) { this.checks.push({ name, passed, ...details }); },
  };
}

describe('php:eval — var_export round-trip', () => {
  let tmp;
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-php-var-export-')); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  /** The lines (1-based) php:eval reports as errors for `body` inside a method. */
  function evalLines(body) {
    fs.mkdirSync(path.join(tmp, 'src'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'src', 'Cmd.php'), `<?php\nclass Cmd {\n  public function handle($config, $value) {\n${body}\n  }\n}\n`);
    const result = makeResult();
    runLanguageChecks('php', tmp, result);
    return result.checks
      .filter((c) => !c.passed && c.severity === 'error' && c.name.startsWith('php:eval:'))
      .map((c) => c.line - 3);
  }

  it('silent: laravel ConfigCacheCommand.php:75 — eval(var_export($value, true).\';\')', () => {
    assert.deepStrictEqual(evalLines("    eval(var_export($value, true).';');"), []);
  });

  it('silent: the bare form and the namespaced \\var_export, double-quoted terminator', () => {
    assert.deepStrictEqual(evalLines('    eval(var_export($value, TRUE));\n    eval(\\var_export($value, true) . ";");'), []);
  });

  it('POSITIVE CONTROL: eval of a request value fires', () => {
    assert.deepStrictEqual(evalLines("    eval($_GET['code']);"), [1]);
  });

  it('POSITIVE CONTROL: a second operand after the round-trip fires', () => {
    assert.deepStrictEqual(evalLines("    eval(var_export($value, true) . ';' . $_GET['c']);"), [1]);
    assert.deepStrictEqual(evalLines('    eval(var_export($value, true) . $more);'), [1]);
  });

  it('POSITIVE CONTROL: a prefix before the round-trip fires (only the exact shape is proven)', () => {
    assert.deepStrictEqual(evalLines("    eval('return ' . var_export($value, true) . ';');"), [1]);
  });

  it('POSITIVE CONTROL: a method or function that is only NAMED like var_export fires', () => {
    assert.deepStrictEqual(evalLines('    eval($this->var_export($value, true));'), [1]);
    assert.deepStrictEqual(evalLines('    eval(my_var_export($value, true));'), [1]);
    assert.deepStrictEqual(evalLines('    eval(Exporter::var_export($value, true));'), [1]);
  });

  it('POSITIVE CONTROL: var_export without `true` (prints, returns null) or with a variable flag fires', () => {
    assert.deepStrictEqual(evalLines('    eval(var_export($value));'), [1]);
    assert.deepStrictEqual(evalLines('    eval(var_export($value, $flag));'), [1]);
  });

  it('POSITIVE CONTROL: a round-trip does not vouch for a second eval on the same line', () => {
    assert.deepStrictEqual(evalLines("    eval(var_export($value, true).';'); eval($code);"), [1]);
  });

  it('POSITIVE CONTROL: a call that does not close on the line is not proven', () => {
    assert.deepStrictEqual(evalLines('    eval(var_export(\n      $value, true));'), [1]);
  });
});
