'use strict';
/**
 * RULES-LANG: one definition of "what is a string or comment" (Doctrine 4).
 * maskSource (src/core/source-strip.js) dispatches php, ruby, csharp, kotlin
 * and swift files to literal-mask.js, so any caller gets the same masking the
 * rules see. A PHP file with no open tag is HTML and is masked as such.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { maskSource } = require('../src/core/source-strip');
const { maskLanguage } = require('../src/core/language-rules/literal-mask');
const { found } = require('./rules-lang-helpers');

const SAMPLES = {
  '.php': ['php', '<?php\n$a = "x $_GET[a] y"; // eval($z)\n'],
  '.rb': ['ruby', 'a = "p #{q} r" # eval(x)\nb = %w[x y]\n'],
  '.cs': ['csharp', 'var a = $"p {q}"; // catch { }\n'],
  '.kt': ['kotlin', 'val a = "p ${q} $r" // TODO("x")\n'],
  '.kts': ['kotlin', 'val a = "p!!"\n'],
  '.swift': ['swift', 'let a = "p \\(q)" // try! x\n'],
};

describe('maskSource registers the five literal-mask languages', () => {
  for (const [ext, [lang, src]] of Object.entries(SAMPLES)) {
    it(`maskSource(${ext}) equals maskLanguage('${lang}')`, () => {
      assert.equal(maskSource(src, `src/file${ext}`), maskLanguage(lang, src));
      assert.notEqual(maskSource(src, `src/file${ext}`), src, 'something was masked');
    });
  }
  it('a Rakefile or Gemfile (no .rb) keeps the hash-comment line masker', () => {
    assert.equal(maskSource('x = 1 # eval(y)\n', 'Rakefile'), 'x = 1          \n');
  });
});

describe('a PHP file with no open tag is HTML', () => {
  it('quiet: rule words in a tagless file', () => {
    assert.equal(found('php', 'echo $_GET["x"]; eval($y); mysql_query($q);\n', 'unescaped-super', { rel: 'view.php' }).length, 0);
  });
  it('control: the same text after an open tag fires', () => {
    assert.equal(found('php', '<?php echo $_GET["x"];\n', 'unescaped-super').length, 1);
    assert.equal(found('php', '<html>text</html>\n<?php eval($y);\n', 'eval').length, 1);
  });
});
