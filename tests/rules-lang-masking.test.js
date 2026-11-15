'use strict';
/**
 * RULES-LANG item 1: ruby, php, csharp, kotlin and swift read the MASKED line
 * (strings and comments blanked, interpolated code kept), as python, go, rust
 * and java already do. Each pair: the real code that must fire, and the same
 * words inside a literal or comment that must stay quiet. Every "quiet" case
 * fired on the raw-line engine (php:unescaped-super blocking, kotlin:
 * not-null-assert, ...).
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { found } = require('./rules-lang-helpers');
const { maskLanguage } = require('../src/core/language-rules/literal-mask');

describe('php masking', () => {
  it('quiet: the rule words inside a string literal', () => {
    assert.equal(found('php', '<?php\n$msg = "echo $_GET[x] is unsafe";\n', 'unescaped-super').length, 0);
    assert.equal(found('php', "<?php\n$m = 'eval(\\'x\\')'; // eval($y)\n", 'eval').length, 0);
    assert.equal(found('php', '<?php\n$d = <<<EOT\nvar_dump(1); mysql_query(2)\nEOT;\n', 'mysql-legacy').length, 0);
    assert.equal(found('php', "<?php\n$d = <<<'EOT'\neval($x)\nEOT;\n", 'eval').length, 0);
  });
  it('quiet: comments and HTML outside the tags', () => {
    assert.equal(found('php', '<?php\n# mysql_query($q)\n/* eval($x) */\n', 'mysql-legacy').length, 0);
    assert.equal(found('php', '<html>echo $_GET[x] (it\'s fine)</html>\n<?php $a = 1; ?>\n', 'unescaped-super').length, 0);
  });
  it('fires: the same call as code, and an interpolated superglobal in an echo', () => {
    assert.equal(found('php', '<?php\neval($x);\n', 'eval').length, 1);
    assert.equal(found('php', '<?php\nmysql_query($q);\n', 'mysql-legacy').length, 1);
    assert.equal(found('php', '<?php\n$d = <<<EOT\nHi {$_GET[\'a\']}\nEOT;\neval($y);\n', 'eval').length, 1);
  });
});

describe('ruby masking', () => {
  it('quiet: the rule words inside literals and comments', () => {
    assert.equal(found('ruby', 'x = "system(\\"rm #{1}\\")"\n', 'system-interp').length, 0);
    assert.equal(found('ruby', "puts 'eval(x)' # eval(y)\n", 'eval').length, 0);
    assert.equal(found('ruby', "a = %q(eval(x))\nb = /eval(x)/\n", 'eval').length, 0);
    assert.equal(found('ruby', "t = <<~EOS\n  eval(code)\nEOS\n", 'eval').length, 0);
    assert.equal(found('ruby', "=begin\neval(x)\n=end\n", 'eval').length, 0);
  });
  it('fires: interpolated code inside a command string, and bare eval', () => {
    assert.equal(found('ruby', 'system("rm #{params[:f]}")\n', 'system-interp').length, 1);
    assert.equal(found('ruby', 'x = `ls #{dir}`\n', 'system-interp').length, 1);
    assert.equal(found('ruby', 'eval(code)\n', 'eval').length, 1);
    assert.equal(found('ruby', 'y = %w[a b]\neval(code)\n', 'eval').length, 1);
  });
});

describe('kotlin masking', () => {
  it('quiet: !! and TODO( inside strings and comments', () => {
    assert.equal(found('kotlin', 'fun f(): String { return "Welcome!! to the app" }\n', 'not-null-assert').length, 0);
    assert.equal(found('kotlin', 'val s = """\n  a!!b\n  TODO("x")\n"""\n// y!!\n', 'not-null-assert').length, 0);
    assert.equal(found('kotlin', 'val s = "call TODO(\\"x\\") later"\n', 'todo-call').length, 0);
  });
  it('fires: the operator as code, also inside a template hole', () => {
    assert.equal(found('kotlin', 'val n = name!!.length\n', 'not-null-assert').length, 1);
    assert.equal(found('kotlin', 'val s = "len ${name!!.length}"\n', 'not-null-assert').length, 1);
    assert.equal(found('kotlin', 'fun f() { TODO("later") }\n', 'todo-call').length, 1);
  });
});

describe('swift masking', () => {
  it('quiet: try! and fatalError( inside strings and comments', () => {
    assert.equal(found('swift', 'let m = "do not try! this"\n// try! x\n', 'force-try').length, 0);
    assert.equal(found('swift', 'let m = "fatalError(\\"x\\")"\n/* fatalError("y") */\n', 'fatal-error').length, 0);
    assert.equal(found('swift', 'let s = "Hello!"\nlet t = #"a!"#\n', 'force-unwrap').length, 0);
  });
  it('fires: as code, also inside an interpolation', () => {
    assert.equal(found('swift', 'let d = try! decode(x)\n', 'force-try').length, 1);
    assert.equal(found('swift', 'let m = "v \\(try! decode(x))"\n', 'force-try').length, 1);
    assert.equal(found('swift', 'func f() { fatalError("no") }\n', 'fatal-error').length, 1);
  });
});

describe('csharp masking', () => {
  it('quiet: an empty-catch and Console.WriteLine inside literals and comments', () => {
    assert.equal(found('csharp', 'var s = "catch (Exception) { }";\n', 'catch-all').length, 0);
    assert.equal(found('csharp', 'var s = @"try { } catch (Exception e) { }";\n// catch { }\n', 'catch-all').length, 0);
    assert.equal(found('csharp', 'var s = $"catch (Exception e) {{ }} {x}";\n', 'catch-exception').length, 0);
    assert.equal(found('csharp', 'var s = """\n  catch (Exception e)\n  """;\n', 'catch-exception').length, 0);
  });
  it('fires: the same text as code', () => {
    assert.equal(found('csharp', 'try { f(); } catch (Exception) { }\n', 'catch-all').length, 1);
    assert.equal(found('csharp', 'try { f(); } catch (Exception e) { log(e); }\n', 'catch-exception').length, 1);
    assert.equal(found('csharp', 'var s = "ok"; try { f(); } catch (Exception e) { log(s); }\n', 'catch-exception').length, 1);
  });
});

describe('maskLanguage invariants', () => {
  const samples = {
    php: '<?php\n$a = "x $_GET[a] {$b->c} y"; // c\n?>\n<p>it\'s</p>\n<?= $z ?>\n',
    ruby: 'a = "p #{q} r" # c\nb = %w[x y]\nc = <<~E\n  t #{u}\nE\n',
    kotlin: 'val a = "p ${q} $r" /* c /* d */ e */\nval b = \'x\'\n',
    swift: 'let a = "p \\(q) r" /* c /* d */ */\nlet b = """\nl1\n"""\n',
    csharp: 'var a = $"p {q} {{r}}"; var b = @"x ""y"" z"; var c = \'x\';\n',
  };
  for (const [lang, src] of Object.entries(samples)) {
    it(`${lang}: length and line breaks are preserved`, () => {
      const out = maskLanguage(lang, src);
      assert.equal(out.length, src.length);
      assert.deepEqual([...out].map((c) => c === '\n'), [...src].map((c) => c === '\n'));
    });
  }
  it('keeps interpolation code and blanks the literal text', () => {
    assert.match(maskLanguage('php', '<?php $a = "hello $_GET[a] there";'), /"\s+\$_GET\[a\]\s+"/);
    assert.match(maskLanguage('ruby', 'a = "hello #{q} there"'), /"\s+#\{q\}\s+"/);
    assert.match(maskLanguage('csharp', 'var a = $"hi {q} there";'), /"\s+\{q\}\s+"/);
  });
});
