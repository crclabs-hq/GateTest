'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const {
  tokenizePython,
  splitLogicalLines,
  extractFStringInterpolations,
} = require('../src/core/ast-python-lexer');
const { analyzePythonSecurity } = require('../src/core/ast-python');
const { assertGrowsLinearly } = require('./helpers/growth-guard');

describe('GT-1.3 Python lexer parity, edge cases, and linear-time performance', () => {
  it('preserves exact token indent ownership, tabs/spaces, CRLF, and line continuations', () => {
    const src = '\tx = 1\r\n  \ty = 2 + \\\r\n    3\n  \\\n  z = 4 # eof comment';
    const tokens = tokenizePython(src);
    const idents = tokens.filter((t) => t.type === 'ident');
    assert.deepStrictEqual(idents.map((t) => [t.value, t.line, t.indent]), [
      ['x', 1, 4],
      ['y', 2, 6],
      ['z', 5, 4],
    ]);
    // Non-first tokens on a logical line must omit the `indent` own property completely
    const eqTokens = tokens.filter((t) => t.type === 'punct' && t.value === '=');
    assert.strictEqual(eqTokens.length, 3);
    for (const tok of eqTokens) {
      assert.strictEqual(Object.prototype.hasOwnProperty.call(tok, 'indent'), false);
    }
    const nlTokens = tokens.filter((t) => t.type === 'newline');
    assert.ok(nlTokens.length >= 2);
    for (const nl of nlTokens) {
      assert.strictEqual(Object.prototype.hasOwnProperty.call(nl, 'indent'), false);
    }
  });

  it('handles all string prefixes, raw/triple/escaped-newline strings, and unclosed EOF strings', () => {
    const src = [
      'a = r"hello\\nworld"',
      'b = R"\\""',
      'c = """line1\n"inner"\nline3\\""""',
      'd = FR\'val={x}\'',
      'e = ur"not_prefix"',
      'f = "esc\\\ncont"',
      'g = "unclosed\\',
    ].join('\n');
    const tokens = tokenizePython(src);
    const strings = tokens.filter((t) => t.type === 'string');
    assert.strictEqual(strings.length, 7);
    assert.deepStrictEqual(
      strings.map((s) => ({ p: s.prefix, t: s.triple, v: s.value, i: s.interpolations })),
      [
        { p: 'r', t: false, v: 'hello\\nworld', i: [] },
        { p: 'r', t: false, v: '\\"', i: [] },
        { p: '', t: true, v: 'line1\n"inner"\nline3\\"', i: [] },
        { p: 'fr', t: false, v: 'val={x}', i: ['x'] },
        { p: '', t: false, v: 'not_prefix', i: [] },
        { p: '', t: false, v: 'esc\\\ncont', i: [] },
        { p: '', t: false, v: 'unclosed\\', i: [] },
      ],
    );
    // `ur` is not a valid Python 3 prefix, so it must remain an identifier before the string
    assert.ok(tokens.some((t) => t.type === 'ident' && t.value === 'ur'));
  });

  it('extracts f-string interpolations across braces, nested quotes, conversions, formats, and debug =', () => {
    assert.deepStrictEqual(extractFStringInterpolations('no braces'), []);
    assert.deepStrictEqual(extractFStringInterpolations('{{escaped}} {{{x}}}'), ['x']);
    assert.deepStrictEqual(
      extractFStringInterpolations("{d['a:b']!r:>10} {y!s} {z!a} {a=} {a = } {a==b} {a!=b} {a<=b} {a>=b}"),
      ["d['a:b']", 'y', 'z', 'a', 'a', 'a==b', 'a!=b', 'a<=b', 'a>=b'],
    );
    assert.deepStrictEqual(
      extractFStringInterpolations('{d["\\"}"]} {fn(1, 2):02d} {} { } {unclosed'),
      ['d["\\"}"]', 'fn(1, 2)'],
    );
    assert.deepStrictEqual(
      extractFStringInterpolations('outer {f"inner {x!r}"}'),
      ['f"inner {x!r}"'],
    );
  });

  it('lexes all 3-char and 2-char operators, Unicode idents, numbers, and semicolon logical lines', () => {
    const opsSrc = 'a //= b **= c >>= d <<= e; x = ...; y := z -> w\n'
      + 'p == q != r <= s >= t // u ** v += w -= x *= y /= z %= a &= b |= c ^= d << e >> f\n'
      + 'переменная = "привет 🚀"\n'
      + 'π_1 = 3.14_15 + 0xFF_aB + 0o77 + 1j\n';
    const tokens = tokenizePython(opsSrc);
    const ops = tokens.filter((t) => t.type === 'op').map((t) => t.value);
    assert.deepStrictEqual(ops, [
      '//=', '**=', '>>=', '<<=', '...', ':=', '->',
      '==', '!=', '<=', '>=', '//', '**', '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=', '<<', '>>',
    ]);
    assert.ok(tokens.some((t) => t.type === 'ident' && t.value === 'переменная'));
    assert.ok(tokens.some((t) => t.type === 'ident' && t.value === 'π_1'));
    assert.deepStrictEqual(
      tokens.filter((t) => t.type === 'number').map((t) => t.value),
      ['3.14_15', '0xFF_aB', '0o77', '1j'],
    );

    // Semicolon-separated statements inside an indented block retain the physical line indent
    const semiLines = splitLogicalLines(tokenizePython('def f():\n    a = 1; b = 2\n'));
    assert.strictEqual(semiLines.length, 3);
    assert.strictEqual(semiLines[1].indent, 4);
    assert.strictEqual(semiLines[2].indent, 4);

    // Truncated operators at EOF must not read out of bounds
    assert.deepStrictEqual(tokenizePython('a //').map((t) => [t.type, t.value]), [['ident', 'a'], ['op', '//']]);
    assert.deepStrictEqual(tokenizePython('a ..').map((t) => [t.type, t.value]), [['ident', 'a'], ['punct', '.'], ['punct', '.']]);
    assert.deepStrictEqual(tokenizePython('a =').map((t) => [t.type, t.value]), [['ident', 'a'], ['punct', '=']]);
  });

  it('control pair: catches tainted SQLi f-string while staying quiet on parameterized queries and comments', () => {
    const vulnerable = [
      'def fetch(cursor):',
      '    uid = request.args.get("id")',
      '    cursor.execute(f"SELECT * FROM users WHERE id = {uid!s}")',
    ].join('\n');
    const badRes = analyzePythonSecurity(vulnerable, 'bad.py');
    assert.strictEqual(badRes.ok, false);
    assert.strictEqual(badRes.findings.filter((f) => f.rule === 'python:taint-sqli').length, 1);

    const safe = [
      'def fetch_safe(cursor):',
      '    """cursor.execute(f"SELECT * FROM users WHERE id = {request.args[\'id\']}")"""',
      '    # cursor.execute(f"SELECT * FROM users WHERE id = {request.args[\'id\']}")',
      '    uid = request.args.get("id")',
      '    cursor.execute("SELECT * FROM users WHERE id = %s", (uid,))',
    ].join('\n');
    const safeRes = analyzePythonSecurity(safe, 'safe.py');
    assert.strictEqual(safeRes.ok, true, `unexpected findings: ${JSON.stringify(safeRes.findings)}`);
  });

  it('lexes 1 MB Python deterministically with linear-time CPU scaling', async () => {
    const chunk = [
      'def helper_fn(x, y):',
      '    """Docstring with triple quotes and # hash inside."""',
      '    val = f"prefix_{x}_{y}" # trailing comment',
      '    return val\n',
    ].join('\n');
    const oneMbRepeats = Math.ceil((1024 * 1024) / Buffer.byteLength(chunk, 'utf8'));
    const oneMbPy = chunk.repeat(oneMbRepeats);
    const tokens = tokenizePython(oneMbPy);
    const tokensRepeat = tokenizePython(oneMbPy);
    const lines = splitLogicalLines(tokens);
    assert.strictEqual(tokens.length, 133866);
    assert.strictEqual(lines.length, 29748);
    assert.deepStrictEqual(tokensRepeat, tokens);

    const smallRepeats = Math.floor(oneMbRepeats / 8);
    const largeRepeats = smallRepeats * 8;
    await assertGrowsLinearly(assert, 'tokenizePython 1 MB', (repeats) => {
      const src = chunk.repeat(repeats);
      return () => tokenizePython(src);
    }, { sizes: [smallRepeats, largeRepeats], maxEscalation: 1 });
  });
});
