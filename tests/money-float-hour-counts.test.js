// Control pairs (merjax issue gatetest#26391): `margin -= cost` where both are
// machine-hour counts is not currency; the same line with money-derived operands is.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const os = require('os');

const MoneyFloatModule = require('../src/modules/money-float');

async function fired(src) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-mf-hours-'));
  try {
    fs.mkdirSync(path.join(root, 'src'));
    fs.writeFileSync(path.join(root, 'src/a.ts'), src);
    const checks = [];
    await new MoneyFloatModule().run({ addCheck(n, p) { checks.push({ n, p }); } }, { projectRoot: root });
    return checks.filter((c) => c.p === false).map((c) => c.n.replace(/:\d+$/, '').replace('src/a.ts', 'a'));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}
const ARITH = ['money-float:arithmetic:a'];

describe('money-float: hour and count quantities named cost/margin', () => {
  it('QUIET: Merjax shape, cost from Math.ceil(ms / HOUR_MS), margin from hours', async () => {
    const src = ['const HOUR_MS = 3600000;', 'export function burst(b: Budget, jobs: Job[]) {',
      '  let margin = b.hours - used;', '  for (const j of jobs) {',
      '    const cost = Math.ceil(j.runMs / HOUR_MS);', '    margin -= cost;', '  }', '  return margin;', '}'].join('\n');
    assert.deepStrictEqual(await fired(src), []);
  });
  it('QUIET: typed margin from hours fields, duration-derived cost', async () => {
    const src = ['let margin: number = b.hoursLeft - b.hoursUsed;', 'const cost = durationMs / 3600000;', 'margin -= cost;'].join('\n');
    assert.deepStrictEqual(await fired(src), []);
  });
  it('FIRES: total -= price * qty with a float price', async () => {
    assert.deepStrictEqual(await fired('let total = 0;\nconst price = 19.99;\ntotal -= price * qty;\n'), ARITH);
  });
  it('FIRES: cost = item.amount * 1.15', async () => {
    assert.deepStrictEqual(await fired('const cost = item.amount * 1.15;\n'), ARITH);
  });
  it('FIRES: cost read from a *Usd field', async () => {
    assert.deepStrictEqual(await fired('const cost = row.costUsd;\nlet margin = 100;\nmargin -= cost;\n'), ARITH);
  });
  it('FIRES: cost from an amount field even through Math.ceil', async () => {
    assert.deepStrictEqual(await fired('const cost = Math.ceil(row.amount);\nlet margin = 100.5;\nmargin -= cost;\n'), ARITH);
  });
  it('FIRES: hours times a rate is money', async () => {
    assert.deepStrictEqual(await fired('const cost = Math.ceil(hours / 2) * rate;\nlet margin = 100;\nmargin -= cost;\n'), ARITH);
  });
  it('FIRES: margin from hours but cost from an invoice amount', async () => {
    assert.deepStrictEqual(await fired('let margin = b.hours - used;\nconst cost = invoice.amount;\nmargin -= cost;\n'), ARITH);
  });
  it('FIRES: a name declared once as hours and once as money is not exempt', async () => {
    const src = ['const cost = Math.ceil(ms / HOUR_MS);', 'function g() { const cost = order.price; let margin = 1; margin -= cost; }'].join('\n');
    assert.deepStrictEqual(await fired(src), ARITH);
  });
  const H = 'let margin = b.hours - used;\n';
  it('FIRES: length times a float literal is a price, not a count', async () => {
    assert.deepStrictEqual(await fired(H + 'const cost = items.length * 9.99;\nmargin -= cost;\n'), ARITH);
  });
  it('FIRES: Math.ceil of a float-rate product is not unit evidence', async () => {
    assert.deepStrictEqual(await fired(H + 'const cost = Math.ceil(order.sub * 1.15);\nmargin -= cost;\n'), ARITH);
    assert.deepStrictEqual(await fired(H + 'const cost = Math.ceil(x * 0.0725);\nmargin -= cost;\n'), ARITH);
  });
  it('FIRES: a parameter named cost elsewhere makes the name unprovable', async () => {
    const src = H + 'const cost = Math.ceil(ms / HOUR_MS);\nfunction g(cost) { margin -= cost; }\n';
    assert.deepStrictEqual(await fired(src), ARITH);
  });
  it('FIRES: arrow param, for-of, destructured and catch bindings named cost', async () => {
    const base = 'const cost = Math.ceil(ms / HOUR_MS);\n';
    for (const extra of ['const f = (cost) => { margin -= cost; };\n', 'for (const cost of order.amounts) { margin -= cost; }\n',
      'const { cost: c2, cost } = order;\nmargin -= cost;\n', 'try { f(); } catch (cost) { margin -= cost; }\n']) {
      assert.deepStrictEqual(await fired(H + base + extra), ARITH, extra);
    }
  });
  // A later bare assignment of money to a unit-derived name takes the exemption away.
  it('FIRES: three reviewer shapes, a later bare assignment of money', async () => {
    const shapes = [
      'let margin = b.hours - used;\nlet cost = hours;\ncost = order.price;\nmargin -= cost;\n',
      'let margin = b.hours - used;\nlet cost = Math.ceil(ms / HOUR_MS);\nfunction pay(invoice) {\n  cost = invoice.amount;\n}\nmargin -= cost;\n',
      'let cost = hours;\ncost = order.price;\nlet margin = 1;\nmargin -= cost;\n',
    ];
    for (const src of shapes) assert.deepStrictEqual(await fired(src), ARITH, src);
  });
  it('FIRES: assignment variants (logical, compound, destructuring, for-of head)', async () => {
    const base = H + 'let cost = Math.ceil(ms / HOUR_MS);\n';
    for (const extra of ['cost ||= order.price;\n', 'cost ??= order.price;\n', 'cost &&= order.price;\n',
      'cost += invoice.total;\n', 'cost *= 1.15;\n', '({ cost } = order);\n', '({ amount: cost } = order);\n',
      '[cost] = prices;\n', 'for (cost of order.amounts) { f(); }\n']) {
      const got = await fired(base + extra + 'margin -= cost;\n');
      assert.ok(got.length > 0 && got.every((n) => n === ARITH[0]), extra);
    }
  });
  it('QUIET: a later assignment that is also unit-derived keeps the exemption', async () => {
    const base = H + 'let cost = hours;\n';
    for (const extra of ['cost = Math.ceil(ms / HOUR_MS);\n', 'cost += durationMs / 3600000;\n']) {
      assert.deepStrictEqual(await fired(base + extra + 'margin -= cost;\n'), [], extra);
    }
  });
  it('QUIET: ==, ===, =>, <=, >=, property writes and object keys are not assignments', async () => {
    const base = H + 'const cost = Math.ceil(ms / HOUR_MS);\n';
    for (const extra of ['if (cost == 1 || cost === 2 || cost <= 3 || cost >= 4) { f(); }\n',
      'order.cost = invoice.amount;\n', 'const o = { cost: 1 };\n']) {
      assert.deepStrictEqual(await fired(base + extra + 'margin -= cost;\n'), [], extra);
    }
  });
});
