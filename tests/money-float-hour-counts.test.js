// Control pairs (merjax issue gatetest#26391): `margin -= cost` where both are
// machine-hour counts is not currency; the same line with money-derived operands is.
const { describe, it, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { assertGrowsLinearly, HANG_GUARD_MS } = require('./helpers/growth-guard');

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
// The module run alone, as a thunk (growth is judged by tests/helpers/growth-guard.js, never an absolute CPU ceiling): the scratch repo is
// written before the clock starts and removed when the file ends.
const scratchRoots = [];
after(() => { for (const r of scratchRoots) fs.rmSync(r, { recursive: true, force: true }); });
function workOf(src) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-mf-hours-'));
  scratchRoots.push(root);
  fs.mkdirSync(path.join(root, 'src'));
  fs.writeFileSync(path.join(root, 'src/a.ts'), src);
  return () => new MoneyFloatModule().run({ addCheck() {} }, { projectRoot: root });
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
  it('FIRES: any later plain assignment of the name, even an hours value, takes the exemption away', async () => {
    const base = H + 'let cost = hours;\n';
    for (const extra of ['cost = Math.ceil(ms / HOUR_MS);\n', 'cost = hours;\n']) {
      assert.deepStrictEqual(await fired(base + extra + 'margin -= cost;\n'), ARITH, extra);
    }
  });
  it('QUIET: ==, ===, =>, <=, >=, property writes and object keys are not assignments', async () => {
    const base = H + 'const cost = Math.ceil(ms / HOUR_MS);\n';
    for (const extra of ['if (cost == 1 || cost === 2 || cost <= 3 || cost >= 4) { f(); }\n',
      'order.cost = invoice.amount;\n', 'const o = { cost: 1 };\n']) {
      assert.deepStrictEqual(await fired(base + extra + 'margin -= cost;\n'), [], extra);
    }
  });
  // Proof A: after its one declaration every later occurrence of the name must be positively a read.
  // Each shape hides a write in a form a statement matcher misses; the twin is the same text on a
  // name that is not the exempt one, so the shape itself stays quiet.
  const HC = H + 'let cost = hours;\n';
  const NESTED = [
    ['comma declarator', (n, r) => `a = 1, ${n} = ${r};\n`, 'order.price'],
    ['parenthesised assign', (n, r) => `x = (${n} = ${r});\n`, 'order.price'],
    ['object literal value', (n, r) => `const o = { v: (${n} = ${r}) };\n`, 'order.price'],
    ['array literal element', (n, r) => `const arr = [a, ${n} = ${r}];\n`, 'order.price'],
    ['arrow expression body', (n, r) => `const f = (o) => ${n} = ${r};\n`, 'o.price'],
    ['arrow parenthesised body', (n, r) => `const f = (o) => (${n} = ${r});\n`, 'o.price'],
    ['arrow block body', (n, r) => `const handler = (o) => { ${n} = ${r} };\n`, 'o.price'],
    ['function expression body', (n, r) => `const handler = function(o){ ${n} = ${r} }\n`, 'o.price'],
    ['object method body', (n, r) => `const o = { m(){ ${n} = ${r}; } };\n`, 'this.price'],
    ['operator at line end', (n, r) => `${n} = hours +\n  ${r};\n`, 'order.price'],
    ['operator at next line start', (n, r) => `${n} = hours\n  * ${r};\n`, 'rate'],
    ['chained assign', (n, r) => `a = ${n} = ${r};\n`, 'order.price'],
    ['chained declaration', (n, r) => `let a = ${n} = ${r};\n`, 'order.price'],
    ['label', (n, r) => `a: ${n} = ${r};\n`, 'order.price'],
    ['parenthesised target', (n, r) => `(${n}) = ${r};\n`, 'order.price'],
    ['double parenthesised target', (n, r) => `((${n})) = ${r};\n`, 'order.price'],
    ['parenthesised compound', (n, r) => `(${n}) += ${r};\n`, 'order.price'],
    ['nested parenthesised', (n, r) => `x = ((${n}) = ${r});\n`, 'order.price'],
    ['for-of wrapped head', (n) => `for ((${n}) of ps) {}\n`, 'x'],
    ['non-null target', (n, r) => `${n}! = ${r};\n`, 'order.price'],
    ['non-null in parens', (n, r) => `(${n}!) = ${r};\n`, 'order.price'],
    ['as-cast target', (n, r) => `(${n} as any) = ${r};\n`, 'order.price'],
    ['angle-cast target', (n, r) => `(<any>${n}) = ${r};\n`, 'order.price'],
    ['satisfies target', (n, r) => `(${n} satisfies number) = ${r};\n`, 'order.price'],
    ['pre-increment in parens', (n) => `++(${n});\n`, 'x'],
    ['post-decrement in parens', (n) => `(${n})--;\n`, 'x'],
  ];
  for (const [name, make, money] of NESTED) {
    it(`FIRES: "${name}" takes the exemption away`, async () => {
      assert.deepStrictEqual(await fired(HC + make('cost', money) + 'margin -= cost;\n'), ARITH, name);
    });
    it(`QUIET: the twin of "${name}" on another name`, async () => {
      assert.deepStrictEqual(await fired(HC + make('other', 'hours') + 'margin -= cost;\n'), [], name);
    });
  }
  it('FIRES: the cap shapes, a long, union, tuple or function type on an as-cast target', async () => {
    const big = Array.from({ length: 45 }, (_, i) => `a${i}: number`).join(', ');
    for (const w of [`(cost as { ${big} }) = order.price;`, `(cost satisfies { ${big} }) = order.price;`,
      '(cost as number | string | null) = order.price;', '(cost as [number, string]) = order.price;',
      '(cost as (a: number) => void) = order.price;', '(cost as number)++;', '(cost, other) = [order.price, 1];', '(cost as unknown as number) = order.price;']) {
      assert.deepStrictEqual(await fired(HC + w + '\nmargin -= cost;\n'), ARITH, w);
    }
  });
  it('FIRES: a judged compound statement continued on the next line sees the tax', async () => {
    assert.deepStrictEqual(await fired(H + 'let cost = hours;\nmargin -= cost\n  + order.tax;\n'), ARITH);
  });
  it('QUIET: the twin of the continued statement with an hours term', async () => {
    assert.deepStrictEqual(await fired(H + 'let cost = hours;\nmargin -= cost\n  + hours;\n'), []);
  });
  it('FIRES: ++/--, a typed read, a property read named cost, a call result named cost', async () => {
    for (const extra of ['cost++;\n', '--cost;\n']) {
      assert.deepStrictEqual(await fired(HC + extra + 'margin -= cost;\n'), ARITH, extra);
    }
    for (const stmt of ['margin -= cost as number;', 'margin -= order.cost;', 'margin -= getOrder().cost;', 'margin -= cost!;', 'margin -= <number>cost;']) {
      assert.deepStrictEqual(await fired(HC + stmt + '\n'), ARITH, stmt);
    }
  });
  it('QUIET: plain reads of the exempt name', async () => {
    for (const r of ['margin -= cost;', 'margin -= Math.ceil(cost);', 'const z = cost + hours;', 'if (cost > 3 && cost !== 5) { f(cost); }', 'return cost;', 'const o = { cost: 1 };', 'order.cost = 4;']) {
      assert.deepStrictEqual(await fired(H + 'const cost = Math.ceil(ms / HOUR_MS);\n' + r + '\nmargin -= cost;\n'), [], r);
    }
  });
  // Proof B: the declaration's right side is a closed grammar; everything outside it fires.
  const decl = async (e, left = 'cost') => fired(H + `const ${left} = ${e};\nmargin -= ${left};\n`);
  const GRAMMAR_MISSES = [
    'hours * -19', 'hours * lookup(plan)', 'hours * getMultiplier()', '(multiplier) * hours', '(x + 1) * hours', 'f(1) * hours',
    'a[0] * hours', 'x! * hours', 'hours * (60 + 19)', 'hours * (1 + x)', 'hours || 19', 'hours + 19', 'hours + x', 'hours / x',
    'Math.max(hours, 19)', 'hours * hourMultiplier', 'hours * dayFactor', 'minutes * 60', 'billedMinutes * 60', 'billableHours * 1000',
    'users.length * 49', 'seatCount * 60', 'hours * 19', 'hours * 100', 'hours * (19)', 'Math.round(hours * 29)', 'items.length * 10',
    'Math.ceil(count * 7)', 'hours * plan.billing', 'hours * multiplier', 'hours * tariff', 'hours * plan.perMinute', 'hours * perHour',
    'size * perByte', 'hours * "$9.99"', 'hours * parseFloat("9.99")', 'hours * `${r}`', 'hours * 1e-2', '-hours', 'hours ? 1 : 2',
    'hours / 0x3c', 'hours / 1_000', 'hours / 7.5', 'price.hours', 'hours * 60',
  ];
  for (const e of GRAMMAR_MISSES) {
    it(`FIRES: const cost = ${e}`, async () => { assert.deepStrictEqual(await decl(e), ARITH, e); });
  }
  const GRAMMAR_QUIET = [
    'hours', 'slot.minutes', 'x.length', 'Math.ceil(ms / HOUR_MS)', 'durationMs / 3600000', 'ms / MS_PER_HOUR', 'Math.max(hours, minutes)',
    'Math.floor(ms / 1000 / 60)', '(hours - minutes) / 24', 'size / 1024', 'days / 7', 'a.b.hours + c.minutes', 'Math.ceil(seatCount / 60)',
  ];
  for (const e of GRAMMAR_QUIET) {
    it(`QUIET: const cost = ${e}`, async () => { assert.deepStrictEqual(await decl(e), [], e); });
  }
  it('QUIET: neutral names multiplying are not money-named, so they are never judged', async () => {
    assert.deepStrictEqual(await fired(H + 'const durationMs = minutes * 60 * 1000;\nconst cost = durationMs / 3600000;\nmargin -= cost;\n'), []);
  });
  it('PERF: assignment lines are scanned in linear time (growth, 60 KB to 480 KB)', async () => {
    const grew1 = await assertGrowsLinearly(assert, 'assignment lines', (n) => {
      let src = H + 'let cost = hours;\n';
      for (let i = 0; src.length < n; i += 1) src += `const w${i} = x${i} + y; cost = hours + a${i};\n`;
      return workOf(src + 'margin -= cost;\n');
    }, { sizes: [60000, 480000] });
    assert.ok(grew1.tLarge < HANG_GUARD_MS, `growth run ended in ${grew1.tLarge.toFixed(0)} ms of CPU (hang guard)`);
  });
  it('PERF: long cast and wrapped-target lines stay linear', async () => {
    const big = Array.from({ length: 45 }, (_, i) => `a${i}: number`).join(', ');
    const grew2 = await assertGrowsLinearly(assert, 'cast and wrapped-target lines', (n) => {
      let src = H + 'let cost = hours;\n';
      for (let i = 0; src.length < n; i += 1) src += `(cost as { ${big} }) = q${i}; ((((cost)))) ;\n`;
      return workOf(src + 'margin -= cost;\n');
    }, { sizes: [60000, 480000] });
    assert.ok(grew2.tLarge < HANG_GUARD_MS, `growth run ended in ${grew2.tLarge.toFixed(0)} ms of CPU (hang guard)`);
  });
  it('PERF: a long assignment chain on one line is linear', async () => {
    const grew3 = await assertGrowsLinearly(assert, 'assignment chain', (n) => workOf(HC + 'a' + '= a'.repeat(n) + ' = hours;\nmargin -= cost;\n'), { sizes: [12500, 100000] });
    assert.ok(grew3.tLarge < HANG_GUARD_MS, `growth run ended in ${grew3.tLarge.toFixed(0)} ms of CPU (hang guard)`);
  });
});
