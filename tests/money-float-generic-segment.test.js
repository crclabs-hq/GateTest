// Control pair (sazvy #9003): a generic money word in a parent segment
// (`totals.sent`) is a count, not money; a real money word still fires.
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

describe('money-float: generic parent segment', () => {
  for (const src of [
    'const r = totals.sent / totals.deferred;',
    'const n = stats.totals.count * 2;',
  ]) it(`QUIET: ${src}`, async () => assert.strictEqual(await count(src), 0));
  for (const src of [
    'const a = invoice.total * 1.15;',
    'const b = invoice.amountDue * 0.9;',
    'const c = totals.price * 1.1;',
  ]) it(`FIRES: ${src}`, async () => assert.ok(await count(src) >= 1));
});
