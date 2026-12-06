'use strict';

// GT-F.272 (2nd half, KI 210): display-only `cents / 100` quiet shapes vs real float arithmetic.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const MoneyFloatModule = require('../src/modules/money-float');
const { isFormattedHundredth, isDisplayDivision } = require('../src/modules/money-float-minor-units');
const { assertGrowsLinearly, HANG_GUARD_MS } = require('./helpers/growth-guard');

async function scanArith(code) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-f272-display-'));
  try {
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    fs.writeFileSync(path.join(root, 'src/sample.tsx'), `import Stripe from 'stripe';\n${code}\n`);
    const checks = [];
    await new MoneyFloatModule().run({ addCheck(name, passed, meta = {}) { checks.push({ name, passed, ...meta }); } }, { projectRoot: root });
    return checks.filter((c) => c.passed === false);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

describe('GT-F.272 (2nd half): display-only cents / 100 shapes (KI 210)', () => {
  it('QUIET: display-only hundredth formatting, Intl.NumberFormat (1-line & multiline), JSX child, template, display target', async () => {
    for (const code of [
      'export const s = (cents / 100).toFixed(2);', 'export const s = (cents / 100.0).toFixed(2);',
      'export const s = (price / 100 ) .toFixed( 2 );', 'export const s = (row.cents / 100).toFixed(2);',
      'export const s = "$" + (cents / 100).toFixed(2);', 'export const s = (cents / 100).toLocaleString("en-US", { style: "currency", currency: "USD" });',
      'export const s = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(cents / 100);',
      'export const s = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(price / 100);',
      'const fmt = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });\nexport const s = fmt.format(\n  cents / 100\n);',
      'export const s = formatCurrency(\n  price / 100\n);', 'export const s = `$${cents / 100}`;',
      'export const Price = ({ cents }) => <span>{cents / 100}</span>;', 'export const Cell = ({ cents }) => <td>€{cents / 100}</td>;',
      'export const Tag = ({ cents }) => <span>${(cents / 100).toFixed(2)}</span>;', 'export const label = cents / 100;',
    ]) assert.deepEqual((await scanArith(code)).map((h) => h.name), [], code);
  });

  it('MUST FIRE: stored float, bare return, arrow/if blocks, Number/parseFloat/unary+ coercion, chained JSX arithmetic, non-100 JSX, multiline non-display', async () => {
    for (const code of [
      'export const total = cents / 100;', 'export const dollars = price / 100;',
      'export function toDollars(cents) { return cents / 100; }', 'export const toDollars = (cents) => { return cents / 100; };',
      'export const fn = (price) => ({ dollars: price / 100 });', 'if (count > 0) { const total = cents / 100; }',
      'export const Bad = ({ cents }) => <span>{(cents / 100) * 1.15}</span>;', 'export const Bad2 = ({ cents }) => <span>{cents / 100 + tax}</span>;',
      'export const n = Number((cents / 100).toFixed(2));', 'export const n = parseFloat((cents / 100).toFixed(2));',
      'export const n = +(cents / 100).toFixed(2);', 'export const taxed = (cents / 100) * 1.15;',
      'export const total = (cents / 100) + fee;', 'export const Split = ({ price }) => <span>{price / 3}</span>;',
      'export const Tax = ({ price }) => <span>{price * 1.15}</span>;', 'export const Bar = ({ price }) => <rect height={price * 1.2} />;',
      'export const total = (\n  cents / 100\n);',
    ]) assert.ok((await scanArith(code)).some((h) => h.name.startsWith('money-float:arithmetic:')), code);
  });

  it('linear-time guard on numeric-coercion and JSX child display checks', async () => {
    const grew = await assertGrowsLinearly(assert, 'display-hundredth-parens', (n) => {
      const line = `${'('.repeat(n)}cents / 100${')'.repeat(n)}.toFixed(2)`;
      return () => { isFormattedHundredth(line.slice(n + 8), line.slice(0, n)); isDisplayDivision(line, { index: n, 1: 'cents', 2: '/' }, 'fmt.format('); };
    }, { sizes: [2000, 16000] });
    assert.ok(grew.tLarge < HANG_GUARD_MS, `took ${grew.tLarge.toFixed(0)} ms`);
  });
});
