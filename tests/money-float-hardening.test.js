'use strict';

// Hardening & precision regression suite for moneyFloat (GT-F.272 / issue #31737):
// 1. KI 210 neutral-allowance deny list control pairs
// 2. Linear-time guards against ReDoS / exponential backtracking (Python cast, display-div, conversion constants, SQL alias)
// 3. Three-state honesty on URL-only, unreadable, and per-file faulted inputs (never crashes module, never fakes pass)
// 4. Hosted runFullEngine control pair verifying ModuleResultEnvelope shape
const { describe, it, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { assertGrowsLinearly, HANG_GUARD_MS } = require('./helpers/growth-guard');

const MoneyFloatModule = require('../src/modules/money-float');
const { isConversionConstant, matchPyAssignFloat } = require('../src/modules/money-float-minor-units');
const { runFullEngine, translateResult } = require('../website/app/lib/cli-engine-runner');

const scratchRoots = [];
after(() => {
  for (const r of scratchRoots) fs.rmSync(r, { recursive: true, force: true });
});

function makeRoot(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-mf-hard-'));
  scratchRoots.push(root);
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
  return root;
}

async function scanFiles(files, configOverride) {
  const root = makeRoot(files);
  const checks = [];
  const mod = new MoneyFloatModule();
  await mod.run(
    { addCheck(name, passed, details = {}) { checks.push({ name, passed, ...details }); } },
    configOverride || { projectRoot: root },
  );
  return { root, checks };
}

describe('money-float: KI 210 neutral-allowance deny list (GT-F.272)', () => {
  const denyWords = [
    'payout', 'vat', 'earnings', 'commission', 'budget', 'spend', 'deposit',
    'due', 'owed', 'gross', 'net', 'income', 'bonus', 'fine', 'premium',
    'royalty', 'allowance', 'payroll', 'stipend', 'settlement', 'withdrawal',
    'dues', 'surcharge', 'netSpend', 'totalPayout',
  ];

  for (const word of denyWords) {
    it(`FIRES: generic accumulator subtracting money-like neutral "${word}"`, async () => {
      const src = [
        `let margin = b.hours - ${word};`,
        'const cost = Math.ceil(j.runMs / HOUR_MS);',
        'margin -= cost;',
      ].join('\n');
      const { checks } = await scanFiles({ 'src/a.ts': src });
      const hits = checks.filter((c) => !c.passed && c.name.startsWith('money-float:arithmetic:'));
      assert.strictEqual(hits.length, 1, `expected "${word}" to disqualify unit exemption`);
    });
  }

  it('QUIET (negative control): ordinary non-money neutral subtraction stays exempt', async () => {
    const src = [
      'let margin = b.hours - used;',
      'const cost = Math.ceil(j.runMs / HOUR_MS);',
      'margin -= cost;',
    ].join('\n');
    const { checks } = await scanFiles({ 'src/a.ts': src });
    const hits = checks.filter((c) => !c.passed && c.name.startsWith('money-float:arithmetic:'));
    assert.deepStrictEqual(hits, []);
  });
});

describe('money-float: linear-time Python cast & ReDoS/backtracking hardening', () => {
  it('POSITIVE & NEGATIVE control pair for matchPyAssignFloat', async () => {
    const positives = [
      ['price = float(raw)', 'price'],
      ['self.total = float(x)', 'total'],
      ['price: float = float(raw)', 'price'],
      ['self.amount: Optional[float] = float(raw)', 'amount'],
      ['if ok: price = float(raw)', 'price'],
      ['if ok: price: float = float(raw)', 'price'],
      ['if ok: self.price: Optional[float] = float(raw)', 'price'],
      ['case x: price = float(raw)', 'price'],
      ['case _: price: float = float(raw)', 'price'],
      ['price:\tfloat = float(raw)', 'price'],
      ['if ok: price:\tOptional[float] = float(raw)', 'price'],
      ['if arr[1:2]: price = float(raw)', 'price'],
    ];
    for (const [line, expectedVar] of positives) {
      const m = matchPyAssignFloat(line);
      assert.ok(m, `expected match on: ${line}`);
      assert.strictEqual(m[1], expectedVar, `expected variable "${expectedVar}" on: ${line}, got "${m[1]}"`);
    }
    for (const line of [
      'if price == float(raw):',
      'if price != float(raw):',
      'price = float_helper(raw)',
      'price = 100',
    ]) {
      assert.strictEqual(matchPyAssignFloat(line), null, `expected no match on: ${line}`);
    }
    const { checks } = await scanFiles({
      'src/edge.py': [
        'if ok: price: float = float(raw)',
        'case x: total = float(raw)',
        'amount:\tfloat = float(raw)',
      ].join('\n') + '\n',
    });
    const pyHits = checks.filter((c) => !c.passed && c.name.startsWith('money-float:py-float-cast:'));
    assert.deepStrictEqual(pyHits.map((c) => c.variable), ['price', 'total', 'amount']);
  });

  it('isConversionConstant: rejects non-safe ints and composite non-constants without exponential blowup', () => {
    assert.strictEqual(isConversionConstant(86400), true);
    assert.strictEqual(isConversionConstant(3600000), true);
    assert.strictEqual(isConversionConstant(1024 * 1024), true);
    assert.strictEqual(isConversionConstant(0), false);
    assert.strictEqual(isConversionConstant(-60), false);
    assert.strictEqual(isConversionConstant(Number.MAX_SAFE_INTEGER + 100), false);
    assert.strictEqual(isConversionConstant(Infinity), false);
    const t0 = performance.now();
    assert.strictEqual(isConversionConstant(86400 * 3600 * 60 * 24 * 11), false);
    assert.ok(performance.now() - t0 < 50, 'composite non-constant must finish in < 50 ms');
  });

  it('PERF: Python type-annotation whitespace scales linearly (no cubic ReDoS)', async () => {
    const grew = await assertGrowsLinearly(assert, 'py-assign-spaces', (n) => {
      const root = makeRoot({ 'src/a.py': `price: ${' '.repeat(n)}= float(x)\n` });
      return () => new MoneyFloatModule().run({ addCheck() {} }, { projectRoot: root });
    }, { sizes: [8000, 64000] });
    assert.ok(grew.tLarge < HANG_GUARD_MS, `py-assign-spaces took ${grew.tLarge.toFixed(0)} ms`);
  });

  it('PERF: display-division arrow & open-brace chains scale linearly', async () => {
    const grew1 = await assertGrowsLinearly(assert, 'display-div-arrows', (n) => {
      const root = makeRoot({ 'src/a.js': `const currency = 1;\n${'a => '.repeat(n)}price / 2;\n` });
      return () => new MoneyFloatModule().run({ addCheck() {} }, { projectRoot: root });
    }, { sizes: [2000, 16000] });
    assert.ok(grew1.tLarge < HANG_GUARD_MS, `display-div-arrows took ${grew1.tLarge.toFixed(0)} ms`);

    const grew2 = await assertGrowsLinearly(assert, 'display-div-braces', (n) => {
      const root = makeRoot({ 'src/a.js': `const currency = 1;\n${'({'.repeat(n)}price / 2;\n` });
      return () => new MoneyFloatModule().run({ addCheck() {} }, { projectRoot: root });
    }, { sizes: [2000, 16000] });
    assert.ok(grew2.tLarge < HANG_GUARD_MS, `display-div-braces took ${grew2.tLarge.toFixed(0)} ms`);
  });

  it('PERF: SQL_INT_ALIAS_RE repeated ::int scales linearly', async () => {
    const grew = await assertGrowsLinearly(assert, 'sql-int-alias', (n) => {
      const root = makeRoot({ 'src/a.js': `${'::int '.repeat(n)}\n` });
      return () => new MoneyFloatModule().run({ addCheck() {} }, { projectRoot: root });
    }, { sizes: [2000, 16000] });
    assert.ok(grew.tLarge < HANG_GUARD_MS, `sql-int-alias took ${grew.tLarge.toFixed(0)} ms`);
  });
});

describe('money-float: three-state honesty and fault isolation', () => {
  it('URL-only hosted scan reports moneyFloat:not-checked (never fakes a pass)', async () => {
    const { checks } = await scanFiles({}, { targetUrl: 'https://example.com' });
    const nc = checks.find((c) => c.name === 'moneyFloat:not-checked');
    assert.ok(nc, 'expected moneyFloat:not-checked on URL-only scan');
    assert.strictEqual(nc.passed, false);
    assert.strictEqual(nc.notChecked, true);
    assert.strictEqual(nc.severity, 'info');
  });

  it('unreadable file is recorded as notChecked while sibling bugs still fire', async () => {
    const root = makeRoot({
      'src/bad.js': 'const price = parseFloat(input);\n',
      'src/unreadable.js': 'const x = 1;\n',
    });
    // Force stat/read failure on one file via a broken symlink or chmod-000.
    const target = path.join(root, 'src/unreadable.js');
    fs.chmodSync(target, 0o000);
    try {
      const checks = [];
      await new MoneyFloatModule().run(
        { addCheck(name, passed, details = {}) { checks.push({ name, passed, ...details }); } },
        { projectRoot: root },
      );
      const hit = checks.find((c) => !c.passed && c.name.startsWith('money-float:js-parse-float:'));
      assert.ok(hit, 'sibling file defect must still fire');
      // On root-owned containers chmod 000 may still be readable; assert not-checked only when unreadable.
      let readable = false;
      try { fs.readFileSync(target, 'utf8'); readable = true; } catch { readable = false; }
      if (!readable) {
        const nc = checks.find((c) => c.name === 'moneyFloat:not-checked');
        assert.ok(nc && nc.notChecked === true, 'unreadable file must be recorded as notChecked');
      }
    } finally {
      fs.chmodSync(target, 0o644);
    }
  });

  it('per-file unexpected throw records notChecked with diagnostic and continues scanning remaining files', async () => {
    const root = makeRoot({
      'src/a_boom.js': 'const a = 1;\n',
      'src/b_real.js': 'const price = parseFloat(input);\n',
    });
    const mod = new MoneyFloatModule();
    const origScanJs = mod._scanJs.bind(mod);
    mod._scanJs = (rel, text, result, hasLibrary) => {
      if (rel.includes('a_boom')) throw new TypeError('synthetic internal fault');
      return origScanJs(rel, text, result, hasLibrary);
    };
    const checks = [];
    await mod.run(
      { addCheck(name, passed, details = {}) { checks.push({ name, passed, ...details }); } },
      { projectRoot: root },
    );
    const nc = checks.find((c) => c.name === 'moneyFloat:not-checked');
    assert.ok(nc && nc.notChecked === true, 'faulted file must emit moneyFloat:not-checked');
    assert.strictEqual(nc.severity, 'info');
    assert.ok(!String(nc.message || '').includes('synthetic internal fault'), 'raw error stays in diagnostic');
    assert.ok(String(nc.diagnostic || '').includes('synthetic internal fault'), 'diagnostic preserves fault detail');
    const hit = checks.find((c) => !c.passed && c.name.startsWith('money-float:js-parse-float:'));
    assert.ok(hit, 'remaining files must still be scanned after one file faults');
  });

  it('malformed JS/TS/Python with NUL, lone surrogates, deep brackets and BigInt never crashes', async () => {
    const { checks } = await scanFiles({
      'src/weird.ts': `const arr = [,,,]; const x = a?.b?.c; const big = 99999999999999999999999n;\nconst s = "\u0000\uD800"; /* unclosed\n${'('.repeat(300)}price / 2\n`,
      'src/weird.py': '"""unclosed docstring\nprice = float(x)\n\u0000\n',
      'src/clean.ts': 'export const label = (cents / 100).toFixed(2);\n',
    });
    assert.ok(checks.find((c) => c.name === 'money-float:summary'));
    assert.strictEqual(checks.filter((c) => c.name === 'moneyFloat:not-checked').length, 0);
  });

  it('hosted runFullEngine control pair: default advisory standing, blocking verdict path, and crash envelope', async () => {
    const clean = await runFullEngine({
      fileContents: [{ path: 'src/ok.ts', content: 'export const label = (cents: number) => (cents / 100).toFixed(2);\n' }],
      modules: ['moneyFloat'],
      deadlineMs: Date.now() + 20000,
    });
    const cleanMod = clean.modules.find((m) => m.name === 'moneyFloat');
    assert.ok(cleanMod);
    assert.strictEqual(cleanMod.status, 'passed');
    assert.strictEqual(cleanMod.issues, 0);
    assert.strictEqual(cleanMod.crashed, undefined);

    const buggyFiles = [{ path: 'src/cart.ts', content: 'export const withTax = (price: number) => price * 1.15;\n' }];

    // Default hosted run (standing enforced per #10843): unproven rule emits advisory warning without failing module.
    const buggy = await runFullEngine({
      fileContents: buggyFiles,
      modules: ['moneyFloat'],
      deadlineMs: Date.now() + 20000,
    });
    const buggyMod = buggy.modules.find((m) => m.name === 'moneyFloat');
    assert.ok(buggyMod);
    assert.strictEqual(buggyMod.status, 'passed');
    assert.strictEqual(typeof buggyMod.issues, 'number');
    assert.ok(buggyMod.issues >= 1);
    assert.ok(Array.isArray(buggyMod.findings) && buggyMod.findings.length >= 1);
    assert.strictEqual(buggyMod.findings[0].severity, 'warning');
    assert.strictEqual(buggyMod.crashed, undefined);

    // Blocking verdict path (standing enforcement disabled): rule emits error and fails module.
    const prevStanding = process.env.GATETEST_ENFORCE_STANDING;
    try {
      process.env.GATETEST_ENFORCE_STANDING = '0';
      const blocking = await runFullEngine({
        fileContents: buggyFiles,
        modules: ['moneyFloat'],
        deadlineMs: Date.now() + 20000,
      });
      const blockingMod = blocking.modules.find((m) => m.name === 'moneyFloat');
      assert.ok(blockingMod);
      assert.strictEqual(blockingMod.status, 'failed');
      assert.strictEqual(typeof blockingMod.issues, 'number');
      assert.ok(blockingMod.issues >= 1);
      assert.ok(Array.isArray(blockingMod.findings) && blockingMod.findings.length >= 1);
      assert.strictEqual(blockingMod.findings[0].severity, 'error');
      assert.strictEqual(blockingMod.crashed, undefined);
    } finally {
      if (prevStanding === undefined) delete process.env.GATETEST_ENFORCE_STANDING;
      else process.env.GATETEST_ENFORCE_STANDING = prevStanding;
    }

    // Real engine crash envelope stamps `crashed` explicitly.
    const crashedEnv = translateResult({
      module: 'moneyFloat',
      status: 'failed',
      errors: 0,
      warnings: 0,
      passedChecks: 1,
      infoFindings: 0,
      checks: [],
      error: 'TypeError: boom',
      duration: 5,
    });
    assert.strictEqual(typeof crashedEnv.crashed, 'string');
    assert.ok(crashedEnv.crashed.includes('TypeError'));
  });
});
