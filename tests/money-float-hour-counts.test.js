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
  // Writes are found by a token scan, not by matching statements: each shape below
  // hides the write inside a right side, an arrow body, an object literal or a
  // continued line. FIRES with money on the right; its twin with hours stays quiet.
  const HC = H + 'let cost = hours;\n';
  const NESTED = [
    ['comma declarator', (r) => `a = 1, cost = ${r};\n`, 'order.price'],
    ['parenthesised assign', (r) => `x = (cost = ${r});\n`, 'order.price'],
    ['object literal value', (r) => `const o = { v: (cost = ${r}) };\n`, 'order.price'],
    ['array literal element', (r) => `const arr = [a, cost = ${r}];\n`, 'order.price'],
    ['arrow expression body', (r) => `const f = (o) => cost = ${r};\n`, 'o.price'],
    ['arrow parenthesised body', (r) => `const f = (o) => (cost = ${r});\n`, 'o.price'],
    ['arrow block body', (r) => `const handler = (o) => { cost = ${r} };\n`, 'o.price'],
    ['function expression body', (r) => `const handler = function(o){ cost = ${r} }\n`, 'o.price'],
    ['object method body', (r) => `const o = { m(){ cost = ${r}; } };\n`, 'this.price'],
    ['operator at line end', (r) => `cost = hours +\n  ${r};\n`, 'order.price'],
    ['operator at next line start', (r) => `cost = hours\n  * ${r};\n`, 'rate'],
    ['chained assign', (r) => `a = cost = ${r};\n`, 'order.price'],
    ['chained declaration', (r) => `let a = cost = ${r};\n`, 'order.price'],
    ['label', (r) => `a: cost = ${r};\n`, 'order.price'],
  ];
  for (const [name, make, money] of NESTED) {
    it(`FIRES: a write nested as "${name}" takes the exemption away`, async () => {
      assert.deepStrictEqual(await fired(HC + make(money) + 'margin -= cost;\n'), ARITH, name);
    });
    it(`QUIET: the twin of "${name}" with an hours value keeps it`, async () => {
      assert.deepStrictEqual(await fired(HC + make('hours') + 'margin -= cost;\n'), [], name);
    });
  }
  it('FIRES: a judged compound statement continued on the next line sees the tax', async () => {
    assert.deepStrictEqual(await fired(H + 'let cost = hours;\nmargin -= cost\n  + order.tax;\n'), ARITH);
  });
  it('QUIET: the twin of the continued statement with an hours term', async () => {
    assert.deepStrictEqual(await fired(H + 'let cost = hours;\nmargin -= cost\n  + hours;\n'), []);
  });
  it('FIRES: ++/-- on the name, a property read named cost, a call result named cost', async () => {
    for (const extra of ['cost++;\n', '--cost;\n']) {
      assert.deepStrictEqual(await fired(HC + extra + 'margin -= cost;\n'), ARITH, extra);
    }
    assert.deepStrictEqual(await fired(HC + 'margin -= order.cost;\n'), ARITH);
    assert.deepStrictEqual(await fired(HC + 'margin -= getOrder().cost;\n'), ARITH);
  });
  it('FIRES: rate words (tariff, perMinute, perHour, perByte) make the initializer money', async () => {
    for (const e of ['hours * tariff', 'hours * plan.perMinute', 'hours * perHour', 'size * perByte']) {
      assert.deepStrictEqual(await fired(H + `const cost = ${e};\nmargin -= cost;\n`), ARITH, e);
    }
  });
  it('QUIET: the twin of the rate words, an integer constant', async () => {
    assert.deepStrictEqual(await fired(H + 'const cost = hours * 60;\nmargin -= cost;\n'), []);
  });
  it('FIRES: a masked string or template operand is unknown, never exempt', async () => {
    for (const e of ['hours * "$9.99"', 'hours * parseFloat("9.99")', 'hours * `${r}`', 'hours * 1e-2']) {
      assert.deepStrictEqual(await fired(H + `const cost = ${e};\nmargin -= cost;\n`), ARITH, e);
    }
  });
  it('QUIET: an untouched, never-reassigned hours name next to unrelated assignments', async () => {
    const src = H + 'const cost = Math.ceil(ms / HOUR_MS);\nlet a = 1, b = 2;\nconst o = { v: (a = b) };\nmargin -= cost;\n';
    assert.deepStrictEqual(await fired(src), []);
  });
  it('PERF: one megabyte of assignment lines is scanned in linear time (under 500 ms)', async () => {
    let src = H + 'let cost = hours;\n';
    for (let i = 0; src.length < 1000000; i += 1) src += `const w${i} = x${i} + y; cost = hours + a${i};\n`;
    const t = Date.now();
    await fired(src + 'margin -= cost;\n');
    assert.ok(Date.now() - t < 500, `took ${Date.now() - t} ms`);
  });
  it('PERF: a 200000-link assignment chain on one line is bounded', async () => {
    const t = Date.now();
    await fired(HC + 'a' + '= a'.repeat(200000) + ' = hours;\nmargin -= cost;\n');
    assert.ok(Date.now() - t < 500, `took ${Date.now() - t} ms`);
  });
  // The target of a write can be wrapped: parentheses, a non-null `!`, `as`/`satisfies`, a <T> cast.
  it('FIRES: a write whose target is wrapped still takes the exemption away', async () => {
    const wrapped = ['(cost) = order.price;', '((cost)) = order.price;', '(cost) += order.price;', 'x = ((cost) = order.price);',
      'for ((cost) of ps) {}', 'cost! = order.price;', '(cost!) = order.price;', '(cost as any) = order.price;', '(<any>cost) = order.price;',
      '(cost satisfies number) = order.price;', '++(cost);', '(cost)--;'];
    for (const w of wrapped) assert.deepStrictEqual(await fired(HC + w + '\nmargin -= cost;\n'), ARITH, w);
  });
  it('QUIET: the wrapped twins with an hours value, and a plain `as` read', async () => {
    for (const w of ['(cost) = hours;', '((cost)) = hours;', 'cost! = hours;', '(cost as any) = hours;', '(<any>cost) += hours;']) {
      assert.deepStrictEqual(await fired(HC + w + '\nmargin -= cost;\n'), [], w);
    }
    assert.deepStrictEqual(await fired(HC + 'margin -= cost as number;\n'), []);
  });
  // Every factor of a product must be positively unit-derived.
  it('FIRES: an integer literal multiplier that is not a conversion constant is an hourly rate', async () => {
    for (const e of ['hours * 19', 'hours * 20', 'hours * 100', 'hours * (19)', 'Math.round(hours * 29)', '19 * hours', '(19) * hours', 'items.length * 10']) {
      assert.deepStrictEqual(await fired(H + `const cost = ${e};\nmargin -= cost;\n`), ARITH, e);
    }
  });
  it('QUIET: conversion constants and their products are time/size scaling', async () => {
    for (const e of ['hours * 60', 'hours * 24 * 7', 'hours * 3600', 'hours * 1000', 'minutes * 60 * 1000', 'size * 1024', 'days * 86400', 'items.length * 1']) {
      assert.deepStrictEqual(await fired(H + `const cost = ${e};\nmargin -= cost;\n`), [], e);
    }
  });
  it('FIRES: billing is a money word, and an unknown factor is not unit-derived', async () => {
    for (const e of ['hours * plan.billing', 'duration * plan.billing', 'hours * multiplier']) {
      assert.deepStrictEqual(await fired(H + `const cost = ${e};\nmargin -= cost;\n`), ARITH, e);
    }
  });
  it('QUIET: the twins, a unit-word or exempt-name factor', async () => {
    for (const e of ['hours * slot.minutes', 'hours * slot.durationMs', 'Math.ceil(ms / HOUR_MS) * 60']) {
      assert.deepStrictEqual(await fired(H + `const cost = ${e};\nmargin -= cost;\n`), [], e);
    }
  });
});
