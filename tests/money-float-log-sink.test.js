// Control pair: money arithmetic formatted only into a log line is info;
// the same arithmetic assigned, returned, passed or sent keeps its error.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const os = require('os');

const MoneyFloatModule = require('../src/modules/money-float');

async function sevs(src) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-mf-log-'));
  try {
    fs.mkdirSync(path.join(root, 'src'));
    fs.writeFileSync(path.join(root, 'src', 'a.js'), `const stripe = require('stripe');\n${src}\n`);
    const out = [];
    await new MoneyFloatModule().run({
      addCheck(n, passed, d = {}) { if (passed === false && n.startsWith('money-float:arithmetic')) out.push(d.severity); },
    }, { projectRoot: root });
    return out;
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

describe('money-float: arithmetic formatted into a log line', () => {
  it('QUIET (info): console.log template', async () => {
    assert.deepStrictEqual(await sevs('console.log(`refund ${charge.amount_refunded / 100}`);'), ['info']);
  });
  it('QUIET (info): logger.warn template', async () => {
    assert.deepStrictEqual(await sevs('logger.warn(`refund ${charge.amount_refunded / 100}`);'), ['info']);
  });
  it('FIRES: assigned then charged', async () => {
    assert.deepStrictEqual(await sevs('const usd = charge.amount_refunded / 100; charge(usd);'), ['error']);
  });
  it('FIRES: template in a non-log call', async () => {
    assert.deepStrictEqual(await sevs('res.json({ msg: `${charge.amount / 100}` });'), ['error']);
  });
  it('FIRES: assigned template', async () => {
    assert.deepStrictEqual(await sevs('const s = `${charge.amount_refunded / 100}`;'), ['error']);
  });
});
