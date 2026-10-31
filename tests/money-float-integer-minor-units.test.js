// Control pairs: integer minor units, capacity maths and layout maths are not
// currency floats; `parseFloat(price)` and `price * qty` on dollar floats are.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const os = require('os');

const MoneyFloatModule = require('../src/modules/money-float');

async function fired(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-mf-int-'));
  try {
    for (const [rel, text] of Object.entries(files)) {
      const full = path.join(root, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, text);
    }
    const checks = [];
    await new MoneyFloatModule().run({ addCheck(n, passed, d = {}) { checks.push({ name: n, passed, ...d }); } }, { projectRoot: root });
    return checks.filter((c) => c.passed === false).map((c) => c.name.replace(/:\d+$/, ''));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

describe('money-float: integer columns and minor units', () => {
  it('QUIET: Number(row.total) where the SQL aliases sum(x)::int AS total', async () => {
    const src = [
      'export async function usage(db) {',
      '  const rows = await db.query("SELECT sum(units)::int AS total FROM usage");',
      '  const total = Number(rows[0].total);',
      '  return total;',
      '}',
    ].join('\n');
    assert.deepStrictEqual(await fired({ 'src/usage.ts': src }), []);
  });
  it('FIRES: Number(row.total) with no integer cast on the column', async () => {
    const src = [
      'export async function usage(db) {',
      '  const rows = await db.query("SELECT sum(units) AS total FROM usage");',
      '  const total = Number(rows[0].total);',
      '  return total;',
      '}',
    ].join('\n');
    assert.deepStrictEqual(await fired({ 'src/usage.ts': src }), ['money-float:js-parse-float:src/usage.ts']);
  });
  it('QUIET: Number() into a cents-named binding', async () => {
    assert.deepStrictEqual(await fired({ 'src/b.ts': 'export const read = (row) => { const cents = Number(row.cents); return cents; };\n' }), []);
  });
  it('QUIET: += of integer cents (both sides cents-named)', async () => {
    const src = ['let cents = 0;', 'for (const r of rows) {', '  cents += r.priceCents;', '}'].join('\n');
    assert.deepStrictEqual(await fired({ 'src/c.ts': src }), []);
  });
  it('QUIET: total += row.amount_cents', async () => {
    const src = ['let total = 0;', 'for (const r of rows) {', '  total += r.price.cents;', '}'].join('\n');
    assert.deepStrictEqual(await fired({ 'src/c2.ts': src }), []);
  });
  it('FIRES: price accumulated with a dollar-float, and parseFloat(price)', async () => {
    const src = ['let price = 0;', 'for (const r of rows) {', '  price += r.unit * r.qty;', '}', 'const amount = parseFloat(input.amount);'].join('\n');
    assert.deepStrictEqual(await fired({ 'src/d.ts': src }), ['money-float:arithmetic:src/d.ts', 'money-float:js-parse-float:src/d.ts']);
  });
  it('FIRES: cents scaled by a fractional rate is still float maths', async () => {
    const src = ['const fee = 5;', 'let cents = 0;', 'cents *= 1.15;'].join('\n');
    assert.deepStrictEqual(await fired({ 'src/e.ts': src }), ['money-float:arithmetic:src/e.ts']);
  });
});

describe('money-float: capacity and layout maths', () => {
  it('QUIET: cost * n in a capacity projection (no strong money word)', async () => {
    const src = ['export function project(runners, cost) {', '  const need = cost * runners.length;', '  const total = need + runners.length; const balance = total;', '  return capacity - need; // cpu capacity', '}'].join('\n');
    assert.deepStrictEqual(await fired({ 'src/scaler.ts': src }), []);
  });
  it('FIRES: the same shape in a file that names a price', async () => {
    const src = ['export function project(items, price, tax) {', '  const need = price * items.length;', '  return need;', '}'].join('\n');
    assert.deepStrictEqual(await fired({ 'src/cart.ts': src }), ['money-float:arithmetic:src/cart.ts']);
  });
  it('QUIET: a bar height computed from a cents series', async () => {
    const src = ['// draws an <svg> bar chart', 'export function bars(series, max) {', '  return series.map((s) => {', '    const height = (s.cents / max) * 100;', '    return height;', '  });', '}'].join('\n');
    assert.deepStrictEqual(await fired({ 'src/chart.tsx': src }), []);
  });
  it('QUIET: a cents ratio inside an SVG coordinate attribute', async () => {
    const src = ['export const Bar = ({ s, max }) => (', '  <rect height={(s.cents / max) * 100} />', ');'].join('\n');
    assert.deepStrictEqual(await fired({ 'src/chart2.tsx': src }), []);
  });
  it('FIRES: cents divided into a stored total', async () => {
    const src = ['export function f(s, invoice) {', '  const total = invoice.price + (s.cents / 7);', '  return total;', '}'].join('\n');
    assert.ok((await fired({ 'src/g.ts': src })).length >= 1);
  });
  const money = [
    ["x = price * qty in a file with a payment SDK", "import Stripe from 'stripe';\nexport function f(price, qty) {\n  const x = price * qty;\n  return x;\n}\n"],
    ["h = amount * 0.2 in a file naming price and fee", "export function f(amount, price, fee) {\n  const h = amount * 0.2;\n  return h;\n}\n"],
    ["pct = total * tax (corroborated generic name)", "export function f(total, tax) {\n  const pct = total * tax;\n  return pct;\n}\n"],
    ["h = amount * 0.2 even inside an SVG chart file", "// <svg> chart\nexport function f(amount, price) {\n  const h = amount * 0.2;\n  return h;\n}\n"],
    ["a rate (not a ratio) in an attribute position", "export const R = ({ price }) => (\n  <rect height={price * 1.2} />\n);\n"],
    ["a ratio whose denominator is also money", "// <svg> chart\nexport function f(cents, total, price) {\n  const h = (cents / total) * 100;\n  return h;\n}\n"],
  ];
  money.forEach(([name, src], k) => {
    it(`FIRES: ${name}`, async () => {
      const out = await fired({ [`src/m${k}.tsx`]: src });
      assert.ok(out.some((n) => n.startsWith('money-float:arithmetic:')), JSON.stringify(out));
    });
  });
});
