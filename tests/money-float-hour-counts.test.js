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
});
