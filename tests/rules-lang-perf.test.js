'use strict';
/**
 * The five raw-line languages must stay linear on a hostile file: 50,000
 * nested (unclosed) interpolation holes, and one 900 KB line. The per-hole
 * scan to the end of the line made the first one quadratic (8,000 holes about
 * 1 s, 50,000 about 35 s). Each case is timed through the whole rule pass.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { run } = require('./rules-lang-helpers');
const { maskLanguage } = require('../src/core/language-rules/literal-mask');

const LIMIT_MS = 1000;
const HOLES = {
  php: ['<?php $x = ', '"{$a '],
  ruby: ['x = ', '"#{'],
  csharp: ['var x = ', '$"{'],
  kotlin: ['val x = ', '"${'],
  swift: ['let x = ', '"\\('],
};
const BIG = {
  php: "<?php echo $_GET['a'] . 'x' ? ",
  ruby: 'eval(x) # ',
  csharp: 'try { f(); } catch (Exception e) { g(); } ',
  kotlin: 'val n = a!! + b?.c ',
  swift: 'let n = a!.b; try! f(); ',
};

function timed(fn) {
  const t0 = process.hrtime.bigint();
  fn();
  return Number(process.hrtime.bigint() - t0) / 1e6;
}

describe('literal masking and rules stay linear on hostile input', () => {
  for (const [lang, [head, unit]] of Object.entries(HOLES)) {
    it(`${lang}: 50,000 nested interpolation holes in under ${LIMIT_MS} ms (mask and full rule pass)`, () => {
      const src = `${head}${unit.repeat(50000)}\n`;
      const mask = timed(() => maskLanguage(lang, src));
      const full = timed(() => run(lang, src));
      assert.ok(mask < LIMIT_MS, `${lang} mask took ${mask.toFixed(0)} ms`);
      assert.ok(full < LIMIT_MS * 3, `${lang} rule pass took ${full.toFixed(0)} ms`);
    });
    it(`${lang}: a 900 KB single line in under ${LIMIT_MS} ms (mask) and a linear rule pass`, () => {
      const src = `${BIG[lang].repeat(Math.ceil(900000 / BIG[lang].length))}\n`;
      const mask = timed(() => maskLanguage(lang, src));
      const full = timed(() => run(lang, src));
      assert.ok(mask < LIMIT_MS, `${lang} mask took ${mask.toFixed(0)} ms`);
      assert.ok(full < LIMIT_MS * 3, `${lang} rule pass took ${full.toFixed(0)} ms`);
    });
  }
  it('php: a 900 KB file of repeated ternary echoes, one line and many lines, stays linear', () => {
    const unit = "echo strpos($_GET['q'], ':') !== false ? 'y' : ($b ? $_GET['q'] : 'n'); ";
    const oneLine = `<?php ${unit.repeat(Math.ceil(900000 / unit.length))}\n`;
    const manyLines = `<?php\n${`${unit}\n`.repeat(Math.ceil(900000 / unit.length))}`;
    const open = `<?php echo ${"$a ? ".repeat(30000)}1\n`;
    assert.ok(timed(() => run('php', oneLine)) < LIMIT_MS * 3, 'one 900 KB line');
    assert.ok(timed(() => run('php', manyLines)) < LIMIT_MS * 5, '900 KB in many lines');
    assert.ok(timed(() => run('php', open)) < LIMIT_MS * 3, '30,000 unclosed ternaries');
  });
  it('php: 50,000 unclosed subscripts and 50,000 line comments without a close tag', () => {
    const subs = `<?php echo ${'$a['.repeat(50000)}\n`;
    const comments = `<?php\n${'// c\n'.repeat(50000)}`;
    assert.ok(timed(() => maskLanguage('php', subs)) < LIMIT_MS);
    assert.ok(timed(() => maskLanguage('php', comments)) < LIMIT_MS);
  });
});
