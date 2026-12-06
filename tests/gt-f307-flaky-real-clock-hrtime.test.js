// [GT-F.307] / KI 250 — flaky-tests:real-clock control pairs:
// 1. Catch Node process.hrtime(t0) tight elapsed budgets (array, destructured, derived ms) at the assertion line.
// 2. Report Date.now()/performance.now() tight elapsed budgets at the assertion line, never double-flagging start lines.
// 3. Stay quiet on generous elapsed budgets (>= 10000 ms), shadowed vars, and non-budget diagnostic messages.
// 4. Preserve value-asserted Date.now()/new Date() positive controls.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { makeTempDir } = require('./helpers/tmp-dir');

const FlakyTestsModule = require('../src/modules/flaky-tests');

async function scanRealClock(body, rel = 'tests/sample.test.js') {
  const root = makeTempDir('gt-f307-');
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, body);
  const checks = [];
  await new FlakyTestsModule().run(
    { addCheck: (name, passed, details = {}) => checks.push({ name, passed, ...details }) },
    { projectRoot: root },
  );
  return checks.filter((c) => !c.passed && c.name.startsWith('flaky-tests:real-clock:'));
}

describe('GT-F.307 — flaky-tests:real-clock hrtime(t0) & assertion-line reporting', () => {
  it('POSITIVE: process.hrtime(t0) array form with tight ceiling fires ONLY at the assertion line', async () => {
    const hits = await scanRealClock([
      'it("hrtime array tight", () => {',
      '  const t0 = process.hrtime();',
      '  work();',
      '  const d = process.hrtime(t0);',
      '  assert.ok(d[0] * 1e3 + d[1] / 1e6 < 500);',
      '});',
      '',
    ].join('\n'));
    assert.deepStrictEqual(hits.map((h) => h.line), [5]);
    assert.match(hits[0].message, /tight wall-clock ceiling/);
  });

  it('POSITIVE: process.hrtime(t0) destructured [s, ns] form with tight ceiling fires ONLY at the assertion line', async () => {
    const hits = await scanRealClock([
      'it("hrtime tuple tight", () => {',
      '  const t0 = process.hrtime();',
      '  work();',
      '  const [s, ns] = process.hrtime(t0);',
      '  assert.ok(s * 1000 + ns / 1e6 < 200);',
      '});',
      '',
    ].join('\n'));
    assert.deepStrictEqual(hits.map((h) => h.line), [5]);
    assert.match(hits[0].message, /tight wall-clock ceiling/);
  });

  it('POSITIVE: derived ms variable from process.hrtime(t0) (array and destructured) fires at the assertion line', async () => {
    const hits = await scanRealClock([
      'it("hrtime derived ms", () => {',
      '  const t0 = process.hrtime();',
      '  const d = process.hrtime(t0);',
      '  const ms1 = d[0] * 1e3 + d[1] / 1e6;',
      '  assert.ok(ms1 < 500);',
      '  const [s, ns] = process.hrtime(t0);',
      '  const ms2 = s * 1000 + ns / 1e6;',
      '  expect(ms2).toBeLessThan(200);',
      '});',
      '',
    ].join('\n'));
    assert.deepStrictEqual(hits.map((h) => h.line), [5, 8]);
    assert.ok(hits.every((h) => /tight wall-clock ceiling/.test(h.message)));
  });

  it('POSITIVE: Date.now() elapsed variable fires ONLY at the assertion line (NOT at const t0 = Date.now())', async () => {
    const hits = await scanRealClock([
      'it("date now elapsed var", () => {',
      '  const t0 = Date.now();',
      '  work();',
      '  const ms = Date.now() - t0;',
      '  assert.ok(ms < 500);',
      '});',
      '',
    ].join('\n'));
    assert.deepStrictEqual(hits.map((h) => h.line), [5]);
    assert.match(hits[0].message, /tight wall-clock ceiling/);
  });

  it('POSITIVE: inline Date.now() - t0 fires ONLY at the assertion line (no double-flag on start line)', async () => {
    const hits = await scanRealClock([
      'it("date now inline diff", () => {',
      '  const t0 = Date.now();',
      '  work();',
      '  assert.ok(Date.now() - t0 < 500, `took ${Date.now() - t0} ms`);',
      '});',
      '',
    ].join('\n'));
    assert.deepStrictEqual(hits.map((h) => h.line), [4]);
    assert.match(hits[0].message, /tight wall-clock ceiling/);
  });

  it('POSITIVE: value-asserted Date.now() template and data-vs-clock assertions still fire', async () => {
    const hits = await scanRealClock([
      'it("value assertions", () => {',
      '  assert.equal(out, `r-${Date.now()}.json`);',
      '  expect(record.createdAt).toBeGreaterThan(Date.now() - 1000);',
      '  const t0 = Date.now();',
      '  expect(Date.parse(log.time) - t0).toBeLessThan(50);',
      '});',
      '',
    ].join('\n'));
    assert.deepStrictEqual(hits.map((h) => h.line), [2, 3, 4]);
    assert.ok(hits.every((h) => /real clock reading/.test(h.message)));
  });

  it('POSITIVE: earlier non-clock binding of t does not hide a later Date.now() tight ceiling', async () => {
    const hits = await scanRealClock([
      'function delay(ms) { const t = setTimeout(() => {}, ms).unref(); return t; }',
      'it("later t", () => {',
      '  const t = Date.now();',
      '  work();',
      '  assert.ok(Date.now() - t < 3000);',
      '});',
      '',
    ].join('\n'));
    assert.deepStrictEqual(hits.map((h) => h.line), [5]);
    assert.match(hits[0].message, /tight wall-clock ceiling/);
  });

  it('NEGATIVE: process.hrtime(t0) array, destructured, and derived forms with generous ceiling (>= 10000 ms) stay quiet', async () => {
    const hits = await scanRealClock([
      'it("hrtime loose", () => {',
      '  const t0 = process.hrtime();',
      '  work();',
      '  const d = process.hrtime(t0);',
      '  assert.ok(d[0] * 1e3 + d[1] / 1e6 < 30000);',
      '  const ms = d[0] * 1e3 + d[1] / 1e6;',
      '  assert.ok(ms < 30000);',
      '  const [s, ns] = process.hrtime(t0);',
      '  assert.ok(s * 1000 + ns / 1e6 < 30000);',
      '});',
      '',
    ].join('\n'));
    assert.deepStrictEqual(hits, []);
  });

  it('NEGATIVE: Date.now() elapsed variable and inline diff with generous ceiling (>= 10000 ms) stay quiet on all lines', async () => {
    const hits = await scanRealClock([
      'it("date now loose", () => {',
      '  const t0 = Date.now();',
      '  work();',
      '  const elapsed = Date.now() - t0;',
      '  assert.ok(elapsed < 30000);',
      '  assert.ok(Date.now() - t0 < 30000);',
      '});',
      '',
    ].join('\n'));
    assert.deepStrictEqual(hits, []);
  });

  it('NEGATIVE: shadowed var in a sibling test and elapsed only in diagnostic message stay quiet', async () => {
    const hits = await scanRealClock([
      'it("first", () => {',
      '  const t0 = process.hrtime();',
      '  const [s, ns] = process.hrtime(t0);',
      '  assert.ok(s * 1000 + ns / 1e6 < 30000);',
      '  const t1 = Date.now();',
      '  const elapsed = Date.now() - t1;',
      '  assert.ok(items.length < 5, `took ${elapsed}ms`);',
      '});',
      'it("second", () => {',
      '  const s = "hello";',
      '  assert.ok(s.length < 10);',
      '});',
      '',
    ].join('\n'));
    assert.deepStrictEqual(hits, []);
  });
});
