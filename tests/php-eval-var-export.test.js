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

  // Review of #6980 (comment a3e8a807): an unqualified call resolves to the
  // current namespace's function first.
  it('POSITIVE CONTROL: a namespaced file that declares its own var_export (RCE through the "round trip")', () => {
    fs.mkdirSync(path.join(tmp, 'src'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'src', 'A.php'), "<?php\nnamespace App;\nfunction var_export($v, $r) { return $v; }\nclass C { public function run() { eval(var_export($_GET['code'], true).';'); } }\n");
    const result = makeResult();
    runLanguageChecks('php', tmp, result);
    assert.deepStrictEqual(result.checks.filter((c) => !c.passed && c.severity === 'error' && c.name.startsWith('php:eval:')).map((c) => c.line), [4]);
  });

  it('POSITIVE CONTROL: another file of the repo declares or imports a var_export', () => {
    for (const decl of ['<?php\nnamespace Lib;\nfunction var_export($v, $r = false) { return $v; }\n', '<?php\nnamespace App;\nuse function Lib\\Util\\dump as var_export;\n']) {
      fs.rmSync(path.join(tmp, 'src'), { recursive: true, force: true });
      assert.deepStrictEqual(evalLinesWith({ 'src/Helpers.php': decl }, "    eval(var_export($value, true).';');"), [1], decl);
    }
  });

  it('silent: `\\var_export` is the global one whatever the repo declares', () => {
    assert.deepStrictEqual(evalLinesWith({ 'src/Helpers.php': '<?php\nnamespace Lib;\nfunction var_export($v, $r = false) { return $v; }\n' }, "    eval(\\var_export($value, true).';');"), []);
  });

  /** evalLines with extra files in the repo. */
  function evalLinesWith(files, body) {
    for (const [rel, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(tmp, rel)), { recursive: true });
      fs.writeFileSync(path.join(tmp, rel), text);
    }
    return evalLines(body);
  }

  // Round 2 (comment 49ad9017).
  it('POSITIVE CONTROL: php9 — the shadow lives in a Drupal .module file (any extension is read)', () => {
    for (const file of ['src/helpers.module', 'src/x.install', 'templates/a.ctp', 'src/x.inc.txt']) {
      fs.rmSync(path.join(tmp, 'src'), { recursive: true, force: true });
      fs.rmSync(path.join(tmp, 'templates'), { recursive: true, force: true });
      assert.deepStrictEqual(evalLinesWith({ [file]: '<?php\nnamespace App;\nfunction var_export($v, $r) { return $v; }\n' }, "    eval(var_export($value, true).';');"), [1], file);
    }
  });

  it('POSITIVE CONTROL: php10 — comments between `function` and the name', () => {
    for (const decl of ['function /* x */ var_export($v, $r) { return $v; }', 'function // x\n  var_export($v, $r) { return $v; }', 'function # x\n &var_export($v, $r) { return $v; }', "$a = '#'; function /* y */ var_export($v, $r) { return $v; }"]) {
      fs.rmSync(path.join(tmp, 'src'), { recursive: true, force: true });
      assert.deepStrictEqual(evalLinesWith({ 'src/Helpers.php': `<?php\nnamespace App;\n${decl}\n` }, "    eval(var_export($value, true).';');"), [1], decl);
    }
  });

  // Round 3 (comment 3ab0b21d).
  it('POSITIVE CONTROL: php13 — a comment of any length between `function` and the name; a comment between the name and `(`', () => {
    const long = `/* ${'x'.repeat(400)} */`;
    for (const decl of [`function ${long} var_export($v, $r) { return $v; }`, `function &${long}\n// more\n# and more\nvar_export($v, $r) { return $v; }`, 'function var_export /* c */ ($v, $r) { return $v; }', "$s = \"/* not a comment\"; $t = <<<EOT\nit's # still text\nEOT;\nfunction /* z */ var_export($v, $r) { return $v; }", '#[Pure] function /* a */ var_export($v, $r) { return $v; }']) {
      fs.rmSync(path.join(tmp, 'src'), { recursive: true, force: true });
      assert.deepStrictEqual(evalLinesWith({ 'src/Helpers.php': `<?php\nnamespace App;\n${decl}\n` }, "    eval(var_export($value, true).';');"), [1], decl.slice(0, 60));
    }
  });

  // Round 4 (comment 80ed2a69): inline HTML with an apostrophe before `<?php`, or after `?>`.
  it('POSITIVE CONTROL: php16/php20 — an apostrophe in inline HTML before the declaration', () => {
    for (const text of [
      "<p>Don't panic</p>\n<?php\nnamespace App;\nfunction /* x */ var_export($v, $r) { return $v; }\n",
      "<?php\nnamespace App;\n?>\n<p>It's fine</p>\n<?php\nfunction /* x */ var_export($v, $r) { return $v; }\n",
    ]) {
      fs.rmSync(path.join(tmp, 'src'), { recursive: true, force: true });
      assert.deepStrictEqual(evalLinesWith({ 'src/helpers.php': text }, "    eval(var_export($value, true).';');"), [1], text.slice(0, 30));
    }
  });

  it('silent: a `function` word in a comment or string before a var_export CALL; fails closed: a declaration that exists only in a comment', () => {
    const calls = { 'src/B.php': "<?php\n# old: function\n$s = 'function'; $x = var_export($y, true);\n" };
    assert.deepStrictEqual(evalLinesWith(calls, "    eval(var_export($value, true).';');"), []);
    fs.rmSync(path.join(tmp, 'src'), { recursive: true, force: true });
    // The raw text is matched too, so a commented-out declaration still costs the exemption.
    const commented = { 'src/A.php': '<?php\n/* function var_export($v) */\n' };
    assert.deepStrictEqual(evalLinesWith(commented, "    eval(var_export($value, true).';');"), [1]);
  });

  it('silent: a repo that only CALLS var_export elsewhere, in any file type', () => {
    assert.deepStrictEqual(evalLinesWith({ 'src/notes.md': 'We use var_export($x, true) to cache config.\n', 'src/B.php': '<?php\n$s = var_export($cfg, true);\n' }, "    eval(var_export($value, true).';');"), []);
  });
});
