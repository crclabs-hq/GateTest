// Control pair (sazvy #9003): a count leaf under a money-word parent
// (`totals.sent`) is a count; every other leaf keeps firing as on main.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const os = require('os');

const MoneyFloatModule = require('../src/modules/money-float');

async function count(src) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-mf-seg-'));
  try {
    fs.mkdirSync(path.join(root, 'src'));
    fs.writeFileSync(path.join(root, 'src', 'a.js'), `const stripe = require('stripe');\n${src}\n`);
    let n = 0;
    await new MoneyFloatModule().run({
      addCheck(name, passed) { if (passed === false && name.startsWith('money-float:arithmetic')) n++; },
    }, { projectRoot: root });
    return n;
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

describe('money-float: count leaf under a money-word parent', () => {
  for (const src of [
    'const r = totals.sent / totals.deferred;',
    'const o = totals.opened * 2;',
    'const c = metrics.totals.clicks * 2;',
    'const n = stats.totals.count * 2;',
  ]) it(`QUIET: ${src}`, async () => assert.strictEqual(await count(src), 0));
  for (const e of [
    'totals.net * 1.2', 'totals.gross * 0.8', 'totals.due * 1.05', 'totals.paid * 1.1',
    'totals.refunded * rate', 'balances.available * fx', 'balances.pending * 0.5',
    'cart.totals.shipping * 1.2', 'payout.totals.sum * 0.97',
    'totals.price * 1.1', 'invoice.amountDue * 0.9',
    'totals.items * 9.99', 'balances.events * fx', 'cart.totals.rows * unitPrice',
  ]) it(`FIRES: ${e}`, async () => assert.ok(await count(`const x = ${e};`) >= 1));
});
