'use strict';
// A JSX self-closing `/>` or closing tag `</X>` is never a regex literal
// (source-strip.js reads `}` and `<` as regex-allowing, so the `/` after a
// `{…}` prop or after `<` opened a "regex" that blanked the rest of the line).
const { test } = require('node:test');
const assert = require('node:assert');
const { stripStringsAndComments: m } = require('../src/core/source-strip');
const { assertGrowsLinearly } = require('./helpers/growth-guard');

function check(src, expected) {
  const out = m(src);
  assert.strictEqual(out.length, src.length, 'length preserved');
  for (let i = 0; i < src.length; i += 1) {
    assert.strictEqual(src[i] === '\n', out[i] === '\n', 'newline offsets preserved');
  }
  if (expected !== undefined) assert.strictEqual(out, expected);
  return out;
}

test('self-closing tags keep the code after /> on the line', () => {
  check('const a = <Foo />;', 'const a = <Foo />;');
  check('const a = <Foo bar={1} />;', 'const a = <Foo bar={1} />;');
  check('const a = <a.b />; doThing(secret)', 'const a = <a.b />; doThing(secret)');
  check('x = <Foo {...p} />; go(1)', 'x = <Foo {...p} />; go(1)');
  check('x = < Foo / >; go(1)', 'x = < Foo / >; go(1)');
  check('x = <Foo a={1}/>; go(1)', 'x = <Foo a={1}/>; go(1)');
  check('x = <A><B /></A>; go(1)', 'x = <A><B /></A>; go(1)');
  check('const f = () => <Foo />; go(1)', 'const f = () => <Foo />; go(1)');
  check('return <Comp a="1" />; doThing(secret)', 'return <Comp a=" " />; doThing(secret)');
  check('<img src="x" />; go(1)', '<img src=" " />; go(1)');
});

test('a string after /> is masked as a string', () => {
  check('<Foo a="1" />; x = "s"', '<Foo a=" " />; x = " "');
  check('<Foo b={1} />; x = "s"', '<Foo b={1} />; x = " "');
});

test('multi-line props ending in /> on their own line', () => {
  check('x = <Foo\n  a={1}\n/>; go(1)', 'x = <Foo\n  a={1}\n/>; go(1)');
  check('x = <Foo\n  a={1} // c\n/>; go(1)', 'x = <Foo\n  a={1}     \n/>; go(1)');
});

test('closing tags and fragments are not regexes', () => {
  check('x = <A>t</A>; go(1)', 'x = <A>t</A>; go(1)');
  check('x = <>t</>; go(1)', 'x = <>t</>; go(1)');
  check('x = <A>{y}</A>; go("s")', 'x = <A>{y}</A>; go("s")'.replace('"s"', '" "'));
  check('x = <Foo<T> />; go(1)', 'x = <Foo<T> />; go(1)');
});

test('controls: a real regex after /> or in operand position stays a regex', () => {
  check('<Foo />; const r = /ab+c/.test(x)', '<Foo />; const r = /    /.test(x)');
  check('a = />/.test(s)', 'a = / /.test(s)');
  check('f(/>/g, 1)', 'f(/ /g, 1)');
  check('if (a > /x/.test(b)) go(1)', 'if (a > / /.test(b)) go(1)');
  check('if (a < /x/.test(b)) go(1)', 'if (a < / /.test(b)) go(1)');
  check('x = {}\n/ab+c/.test(s)', 'x = {}\n/    /.test(s)');
});

test('controls: division stays division', () => {
  check('x = a < b / c > d; go("s")', 'x = a < b / c > d; go(" ")');
  check('x = a / b / c; go("s")', 'x = a / b / c; go(" ")');
});

test('linear on a long line (8x growth, hang guard at 1 MB)', async () => {
  for (const unit of ['<Foo />', 'a / b ']) {
    const make = (n) => unit.repeat(Math.ceil(n / unit.length));
    assert.strictEqual(m(make(1000)).length, make(1000).length);
    await assertGrowsLinearly(assert, `1 MB line of ${unit}`, (n) => { const src = make(n); return () => m(src); }, { sizes: [125000, 1000000] });
  }
});
