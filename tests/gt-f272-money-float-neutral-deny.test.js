'use strict';

// Control pairs for [GT-F.272] / KI 210:
// A generic accumulator (margin, total, balance, credit) may add or subtract a
// neutral identifier when initialized from a time/count unit, but money-like
// words missing from MONEY_NAME_RE must NOT earn that neutral allowance.
// Matching is strictly by camelCase / snake_case token segments — never blind
// substrings (network, define, refine, cabinet, magnet, schedule, private, ...).
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const os = require('os');

const MoneyFloatModule = require('../src/modules/money-float');

const ARITH = ['money-float:arithmetic:a'];

async function fired(src) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-f272-'));
  try {
    fs.mkdirSync(path.join(root, 'src'));
    fs.writeFileSync(path.join(root, 'src/a.ts'), src);
    const checks = [];
    await new MoneyFloatModule().run(
      { addCheck(n, p) { checks.push({ n, p }); } },
      { projectRoot: root },
    );
    return checks
      .filter((c) => c.p === false)
      .map((c) => c.n.replace(/:\d+$/, '').replace('src/a.ts', 'a'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const DENY_WORDS = [
  'payout', 'vat', 'earnings', 'commission', 'budget', 'spend', 'deposit',
  'due', 'owed', 'gross', 'net', 'income', 'bonus', 'fine', 'premium',
  'royalty', 'allowance', 'payroll', 'stipend', 'settlement', 'withdrawal',
  'dues', 'surcharge',
];

const COMPOUND_DENY_FORMS = [
  'partnerCommission',
  'netPayout',
  'partner_commission',
  'VATCode',
  'GROSS_VALUE',
  '$commission',
  'order.payout',
  'payout.value',
  'commissions',
  'royalties',
  'bonuses',
  'surcharges',
  'withdrawals',
];

const SUBSTRING_TRAPS = [
  'networkLatency',
  'definedLimit',
  'refinedOffset',
  'magnetForce',
  'privateKeyLen',
  'scheduleOffset',
  'cabinetWidth',
  'moduleIndex',
  'spendable',
  'allowed',
  'borrowed',
  'learningStep',
  'engrossed',
  'affineStep',
];

describe('money-float [GT-F.272]: neutral allowance deny list (KI 210)', () => {
  for (const word of DENY_WORDS) {
    it(`FIRES: margin = hours - ${word} is not exempted as neutral`, async () => {
      const src = [
        'const HOUR_MS = 3600000;',
        `let margin = b.hours - ${word};`,
        'const cost = Math.ceil(j.runMs / HOUR_MS);',
        'margin -= cost;',
      ].join('\n');
      assert.deepStrictEqual(await fired(src), ARITH, word);
    });
  }

  it('FIRES: all four generic accumulators (margin, total, balance, credit) with - and +', async () => {
    const cases = [
      'let margin = hours - commission;\nconst cost = Math.ceil(ms / HOUR_MS);\nmargin -= cost;\n',
      'let total = hours - payout;\nconst cost = Math.ceil(ms / HOUR_MS);\ntotal -= cost;\n',
      'let balance = count - vat;\nconst cost = count;\nbalance -= cost;\n',
      'let credit = hours + bonus;\nconst cost = Math.ceil(ms / HOUR_MS);\ncredit -= cost;\n',
      'let total = hours + surcharge;\nconst cost = hours;\ntotal += cost;\n',
      'let balance = (hours - settlement) / 24;\nconst cost = hours;\nbalance -= cost;\n',
      'let margin = Math.max(hours, royalty);\nconst cost = hours;\nmargin -= cost;\n',
      'let margin = b.hours - used;\nconst cost = Math.ceil(ms / HOUR_MS);\nmargin -= cost + commission;\n',
    ];
    for (const src of cases) {
      assert.deepStrictEqual(await fired(src), ARITH, src);
    }
  });

  for (const form of COMPOUND_DENY_FORMS) {
    it(`FIRES: camelCase/snake_case/dotted/plural deny form "${form}"`, async () => {
      const src = [
        `let total = hours - ${form};`,
        'const cost = Math.ceil(ms / HOUR_MS);',
        'total -= cost;',
      ].join('\n');
      assert.deepStrictEqual(await fired(src), ARITH, form);
    });
  }

  it('QUIET: genuinely neutral non-money names across generic accumulators', async () => {
    const cases = [
      'let margin = hours - width;\nconst cost = Math.ceil(ms / HOUR_MS);\nmargin -= cost;\n',
      'let total = items.length - offset;\nconst cost = count;\ntotal -= cost;\n',
      'let balance = count - used;\nconst cost = count;\nbalance -= cost;\n',
      'let credit = hours - spent;\nconst cost = Math.ceil(ms / HOUR_MS);\ncredit -= cost;\n',
      'let margin = budget.hours - used;\nconst cost = Math.ceil(ms / HOUR_MS);\nmargin -= cost;\n',
      'let margin = netDuration - used;\nconst cost = Math.ceil(ms / HOUR_MS);\nmargin -= cost;\n',
    ];
    for (const src of cases) {
      assert.deepStrictEqual(await fired(src), [], src);
    }
  });

  for (const trap of SUBSTRING_TRAPS) {
    it(`QUIET: substring-trap word "${trap}" is NOT matched by token-segment deny list`, async () => {
      const src = [
        `let margin = hours - ${trap};`,
        'const cost = Math.ceil(ms / HOUR_MS);',
        'margin -= cost;',
      ].join('\n');
      assert.deepStrictEqual(await fired(src), [], trap);
    });
  }
});
