'use strict';
// Item 3: datetimeBug fires on evidence of a 1-based month, not on every valid 0..11 literal.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const os = require('os');
const DatetimeBug = require('../src/modules/datetime-bug');

async function monthRules(code) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-rcr-dt-'));
  try {
    fs.mkdirSync(path.join(root, 'src'));
    fs.writeFileSync(path.join(root, 'src/a.js'), code);
    const names = [];
    await new DatetimeBug().run({ addCheck: (n, p) => { if (p === false) names.push(n.split(':')[1]); } }, { projectRoot: root });
    return names.filter((n) => n.endsWith('one-based-month'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

describe('datetimeBug month evidence (item 3)', () => {
  it('stays quiet on valid 0-based literals', async () => {
    for (const src of [
      'const t = Date.UTC(2024, 11, 1);',
      'const d = new Date(2024, 5, 15);',
      'const march = new Date(2024, 2, 1);',
      'const december = new Date(2024, 11, 1); // December',
      'const d = new Date(2024, 3, 1); // start of the quarter',
    ]) {
      assert.deepStrictEqual(await monthRules(`${src}\n`), [], src);
    }
  });

  it('fires on month 12', async () => {
    assert.deepStrictEqual(await monthRules('const d = new Date(2024, 12, 1);\n'), ['one-based-month']);
    assert.deepStrictEqual(await monthRules('const t = Date.UTC(2024, 12, 1);\n'), ['utc-one-based-month']);
  });

  it('fires when the literal is one past a named month (variable, key, comment)', async () => {
    assert.deepStrictEqual(await monthRules('const december = new Date(2024, 12, 1);\n'), ['one-based-month']);
    assert.deepStrictEqual(await monthRules('const march = new Date(2024, 3, 1);\n'), ['one-based-month']);
    assert.deepStrictEqual(await monthRules('const o = { june: Date.UTC(2024, 6, 1) };\n'), ['utc-one-based-month']);
    assert.deepStrictEqual(await monthRules('const d = new Date(2024, 3, 1); // March\n'), ['one-based-month']);
  });

  it('honours // datetime-ok', async () => {
    assert.deepStrictEqual(await monthRules('const march = new Date(2024, 3, 1); // datetime-ok\n'), []);
  });
});
