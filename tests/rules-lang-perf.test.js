'use strict';
/**
 * The five raw-line languages must stay linear on a hostile file: 50,000
 * nested (unclosed) interpolation holes, and one 200 KB line. The per-hole
 * scan to the end of the line made the first one quadratic (8,000 holes about
 * 1 s, 50,000 about 35 s). Each case is timed through the whole rule pass.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { assertGrowsLinearly } = require('./helpers/growth-guard');
const { run } = require('./rules-lang-helpers');
const { maskLanguage } = require('../src/core/language-rules/literal-mask');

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

// Growth at 8x the input plus a hang guard, never a millisecond ceiling (tests/helpers/growth-guard.js). targetMs 20 keeps the size climb short:
// twelve cases times two passes each at the default 100 ms target ran 56 s against the runner's 60 s file limit.
const grows = (label, build, run2, large) => assertGrowsLinearly(assert, label, (n) => { const src = build(n); return () => run2(src); }, { sizes: [Math.ceil(large / 8), large], targetMs: 20 });

describe('literal masking and rules stay linear on hostile input', () => {
  for (const [lang, [head, unit]] of Object.entries(HOLES)) {
    it(`${lang}: 16,000 nested interpolation holes grow linearly (mask and full rule pass)`, async () => {
      const build = (n) => `${head}${unit.repeat(n)}\n`;
      await grows(`${lang} mask`, build, (src) => maskLanguage(lang, src), 16000);
      await grows(`${lang} rule pass`, build, (src) => run(lang, src), 16000);
    });
    it(`${lang}: a 200 KB single line grows linearly (mask and rule pass)`, async () => {
      const build = (n) => `${BIG[lang].repeat(Math.ceil(n / BIG[lang].length))}\n`;
      await grows(`${lang} mask`, build, (src) => maskLanguage(lang, src), 200000);
      await grows(`${lang} rule pass`, build, (src) => run(lang, src), 200000);
    });
  }
  it('php: a 200 KB file of repeated ternary echoes, one line and many lines, stays linear', async () => {
    const unit = "echo strpos($_GET['q'], ':') !== false ? 'y' : ($b ? $_GET['q'] : 'n'); ";
    await grows('one 200 KB line', (n) => `<?php ${unit.repeat(Math.ceil(n / unit.length))}\n`, (src) => run('php', src), 200000);
    await grows('200 KB in many lines', (n) => `<?php\n${`${unit}\n`.repeat(Math.ceil(n / unit.length))}`, (src) => run('php', src), 200000);
    await grows('unclosed ternaries', (n) => `<?php echo ${'$a ? '.repeat(n)}1\n`, (src) => run('php', src), 16000);
  });
  it('php: 16,000 unclosed subscripts and 16,000 line comments without a close tag', async () => {
    await grows('unclosed subscripts', (n) => `<?php echo ${'$a['.repeat(n)}\n`, (src) => maskLanguage('php', src), 16000);
    await grows('line comments', (n) => `<?php\n${'// c\n'.repeat(n)}`, (src) => maskLanguage('php', src), 16000);
  });
});
