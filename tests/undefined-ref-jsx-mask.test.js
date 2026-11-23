// undefinedRef reads code through ONE regex-start decision (source-strip.js:
// REGEX_PRECEDERS + isJsxSlash). Its private copy read a JSX self-close `/>`
// or a closing tag `</X>` as the start of a regex literal, so the rest of the
// line left the code stream. Control pairs: JSX slashes keep the code after
// them visible; real regex literals and divisions behave as before.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const UndefinedRef = require('../src/modules/undefined-ref');
const strip = require('../src/core/source-strip');

function codeOf(src) {
  let out = '';
  UndefinedRef._walkCode(src, (ch) => { out += ch; });
  return out;
}
async function flagged(src) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-uref-jsx-'));
  try {
    fs.mkdirSync(path.join(root, 'src'));
    fs.writeFileSync(path.join(root, 'src/page.tsx'), src);
    const checks = [];
    await new UndefinedRef().run({ addCheck(n, p) { checks.push({ n, p }); } }, { projectRoot: root });
    return checks.filter((c) => !c.p && c.n.startsWith('undefined-ref:')).map((c) => c.n.split(':')[1]);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

describe('undefinedRef — one regex-start decision (shared with source-strip)', () => {
  it('does not keep a second preceder list', () => {
    assert.strictEqual(typeof strip.isJsxSlash, 'function');
    assert.ok(strip.REGEX_PRECEDERS instanceof RegExp);
    const src = fs.readFileSync(path.join(__dirname, '../src/modules/undefined-ref.js'), 'utf8');
    assert.ok(!/const REGEX_PRECEDERS\s*=/.test(src), 'undefined-ref.js redefines REGEX_PRECEDERS');
  });
  it('code after a JSX self-close stays in the code stream', () => {
    assert.ok(codeOf('const x = <A b={1} />; go({q: 1}); <B c={2} />;').includes('go({q: 1});'));
  });
  it('code after a closing tag stays in the code stream', () => {
    assert.ok(codeOf('const x = <a>t</a>; go({q: 1}); <b>u</b>;').includes('go({q: 1});'));
  });
  it('end to end (a; passes on base too, other harvesters back it): an undefined reference after `/>` fires', async () => {
    assert.deepStrictEqual(await flagged('const x = <A b={1} />; export const o = { key: missingThing };\n'), ['missingThing']);
  });
  it('end to end (a; passes on base too, other harvesters back it): an undefined reference after `</X>` fires', async () => {
    assert.deepStrictEqual(await flagged('const x = <a>t</a>; const { one = <A b={1} />, two } = o; <B />; export const p = { k: missingThing, j: two };\n'), ['missingThing']);
  });
  it('end to end (b; passes on base too, other harvesters back it): a name declared after `/>` on the same line is not reported', async () => {
    assert.deepStrictEqual(await flagged('const x = <A b={1} />; const decl = 1; export const o = { key: decl };\n'), []);
  });
  it('end to end (b; passes on base too, other harvesters back it): a parameter listed beside a `/>` default is not reported undefined', async () => {
    assert.deepStrictEqual(await flagged('const f = (one = <A b={1} />, two) => 1; <B />;\nexport const p = { k: two };\n'), []);
  });
  it('end to end (b; passes on base too, other harvesters back it): a name destructured beside a `/>` default is not reported undefined', async () => {
    assert.deepStrictEqual(await flagged('const { one = <A b={1} />, two } = o; <B />;\nexport const p = { k: two };\n'), []);
  });
  it('control: a regex after `=` is still skipped whole', () => {
    assert.ok(!codeOf('const r = /[(]x/g; go(1);').includes('[(]'));
  });
  it('control: a regex after `(` and `,` is still skipped', () => {
    assert.ok(!codeOf('f(/[(]x/, /[{]/);').includes('[('));
  });
  it('control: a regex after `return` is still skipped', () => {
    assert.ok(!codeOf('function f(v){ return /[(]/.test(v); }').includes('[('));
  });
  it('control: a division is not a regex', () => {
    assert.ok(codeOf('const q = a / b / c; go({k: 1});').includes('go({k: 1});'));
  });
  it('control: `a < /re/.test(b)` keeps its regex', () => {
    assert.ok(!codeOf('x = a < /[(]/.test(b);').includes('[('));
  });
});

describe('undefinedRef — the walk is linear', () => {
  const cost = (src) => { const t = process.cpuUsage(); UndefinedRef._walkCode(src, () => true); const d = process.cpuUsage(t); return (d.user + d.system) / 1000; };
  for (const [name, unit] of [['<Foo />', '<Foo />'], ['</a>', '</a>'], ['unterminated regex', 'x = /abc\n']]) {
    it(`${name}: 1 MB costs at most ~4x 250 KB (+ slack)`, () => {
      const mk = (n) => unit.repeat(Math.ceil(n / unit.length));
      cost(mk(50000)); // warm up
      const a = Math.max(cost(mk(250000)), 5);
      const c = cost(mk(1000000));
      assert.ok(c < a * 12, `${name}: 250K ${a}ms vs 1M ${c}ms`);
    });
  }
});
