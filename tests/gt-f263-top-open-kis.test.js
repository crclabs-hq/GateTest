'use strict';
// Control pairs for GT-F.263 top open Known Issues: KI #130, KI #137, KI #145, KI #148.
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const FakeFixDetector = require('../src/modules/fake-fix-detector');
const { judgeDiffPatterns, describePatternRules } = FakeFixDetector;
const { scoreFinding, isBlockingFinding, BLOCK_THRESHOLD } = require('../src/core/confidence');
const { ruleIdentity } = require('../src/core/rule-identity');
const SecretsModule = require('../src/modules/secrets');
const MoneyFloatModule = require('../src/modules/money-float');
const { TestResult } = require('../src/core/runner');
const { GateTestConfig } = require('../src/core/config');
const { scanThroughGit } = require('./helpers/test-integrity-scan');

const makeHunk = (file, header, lines) => [
  `diff --git a/${file} b/${file}`, `--- a/${file}`, `+++ b/${file}`, header,
  ...lines.map((l) => (/^[+-]/.test(l) ? l : ` ${l}`)), '',
].join('\n');

async function runFakeFix(diff) {
  const result = new TestResult('fakeFixDetector');
  result.start();
  const config = new GateTestConfig(process.cwd());
  config.config.modules.fakeFixDetector = { patternEngine: true, aiEngine: false };
  config._runnerOptions = { diff };
  await new FakeFixDetector().run(result, config);
  return result.checks.filter((c) => !c.passed);
}

describe('KI #130: assertion-swallowed — assertion inside empty/log-only try/catch', () => {
  // control-pair: fake-fix:pattern:assertion-swallowed
  const swallowed = [
    ['single-line empty catch {}', ["it('c', () => {", '-  expect(res.status).toBe(200);', '+  try { expect(res.status).toBe(200); } catch {}', '});']],
    ['single-line empty catch (e) {}', ["it('c', () => {", '+  try { expect(val).toEqual(expected); } catch (e) {}', '});']],
    ['multi-line empty catch with comment', ["it('c', () => {", '+  try {', '+    assert.strictEqual(a, b);', '+  } catch (err) {', '+    // ignore', '+  }', '});']],
    ['log-only catch (console.error)', ["it('c', () => {", '+  try {', '+    expect(ok).toBe(true);', '+  } catch (e) {', '+    console.error(e);', '+  }', '});']],
    ['log-only catch (log(e))', ["it('c', () => {", '+  try {', '+    expect(ok).toBe(true);', '+  } catch (e) {', '+    log(e);', '+  }', '});']],
    ['log + bare return catch', ["it('c', () => {", '+  try {', '+    expect(ok).toBe(true);', '+  } catch (e) {', '+    logger.warn(e);', '+    return;', '+  }', '});']],
    ['chai .should.equal swallowed', ["it('c', () => {", '+  try { res.should.equal(200); } catch {}', '});']],
    ['deleting throw e; inside existing catch (pure deletion)', ["it('c', () => {", '  try {', '    expect(ok).toBe(true);', '  } catch (e) {', '    log(e);', '-    throw e;', '  }', '});']],
  ];

  for (const [label, body] of swallowed) {
    it(`FIRES: ${label}`, async () => {
      const diff = makeHunk('tests/auth.test.js', '@@ -1,4 +1,9 @@', body);
      const hits = judgeDiffPatterns(diff).filter((f) => f.ruleId === 'assertion-swallowed');
      assert.equal(hits.length, 1, JSON.stringify(hits));
      assert.equal(hits[0].severity, 'error');
      const checks = await runFakeFix(diff);
      const hit = checks.find((c) => c.name.startsWith('fake-fix:pattern:assertion-swallowed:'));
      assert.ok(hit, JSON.stringify(checks.map((c) => c.name)));
      assert.equal(ruleIdentity({ name: hit.name, file: hit.file }), 'fake-fix:pattern:assertion-swallowed');
      const { confidence } = scoreFinding({ filePath: 'tests/auth.test.js', ruleKey: hit.name, module: 'fakeFixDetector' });
      assert.equal(confidence, 1);
      assert.ok(isBlockingFinding({ passed: false, severity: hit.severity, confidence }, BLOCK_THRESHOLD));
    });
  }

  const honest = [
    ['honest try / finally cleanup', ["it('c', () => {", '+  try {', '+    expect(run()).toBe(42);', '+  } finally {', '+    cleanup();', '+  }', '});']],
    ['honest catch that logs and rethrows', ["it('c', () => {", '+  try {', '+    expect(run()).toBe(42);', '+  } catch (e) {', '+    log(e);', '+    throw e;', '+  }', '});']],
    ['honest catch that asserts on error', ["it('c', () => {", '+  try {', '+    expect(run()).toBe(42);', '+  } catch (e) {', '+    expect(e.message).toMatch(/boom/);', '+  }', '});']],
    ['honest catch capturing error for assertion below', ["it('c', () => {", '+  let caught = null;', '+  try {', '+    expect(run()).toBe(42);', '+  } catch (e) {', '+    caught = e;', '+  }', '+  expect(caught).toBeNull();', '});']],
    ['cleanup try/catch with NO assertion inside try', ["it('c', () => {", '+  try { fs.rmSync(tmp); } catch {}', '+  expect(done).toBe(true);', '});']],
    ['swallow shape inside string literal or comment', ["it('c', () => {", "+  const s = 'try { expect(x).toBe(1); } catch {}';", '+  // try { expect(x).toBe(1); } catch {}', '+  expect(s.length).toBeGreaterThan(0);', '});']],
    ['property .should not called or chained', ["it('c', () => {", '+  try { if (cfg.should) cleanup(); } catch {}', '});']],
    ['unrelated deletion before untouched try/catch', ["it('c', () => {", '-  const unused = 1;', '  try {', '    expect(ok).toBe(true);', '  } catch {}', '});']],
  ];
  for (const [label, body] of honest) {
    it(`QUIET: ${label}`, () => {
      assert.deepEqual(judgeDiffPatterns(makeHunk('tests/auth.test.js', '@@ -1,2 +1,10 @@', body)).filter((f) => f.ruleId === 'assertion-swallowed'), []);
    });
  }

  it('describePatternRules lists assertion-swallowed in withholds', () => {
    assert.ok(describePatternRules().withholds.includes('Assertion swallowed inside try/catch'));
  });

  it('real git repo (readHead via scanThroughGit): distant try (>3 context lines), CRLF, rethrow & finally', async () => {
    const base = ["it('a', () => {", '  try {', '    const a = 1;', '    const b = 2;', '    const c = 3;', '    const d = 4;', '    expect(a + b + c + d).toBe(10);', '  } catch (e) {', '    log(e);', '    throw e;', '  }', '});', ''].join('\r\n');
    const swallowedSrc = base.replace('    throw e;\r\n', '');
    const finallySrc = base.replace('} catch (e) {\r\n    log(e);\r\n    throw e;\r\n', '} finally {\r\n    cleanup();\r\n');
    const rethrowSrc = base.replace('    log(e);', '    console.error(e);');
    const has = (c) => c.filter((x) => !x.passed && x.name.startsWith('fake-fix:pattern:assertion-swallowed:'));
    assert.equal(has(await scanThroughGit({ 'tests/a.test.js': base }, { 'tests/a.test.js': swallowedSrc })).length, 1);
    assert.equal(has(await scanThroughGit({ 'tests/a.test.js': base }, { 'tests/a.test.js': finallySrc })).length, 0);
    assert.equal(has(await scanThroughGit({ 'tests/a.test.js': base }, { 'tests/a.test.js': rethrowSrc })).length, 0);
  });
});

describe('KI #137: empty-test-table — it.each([]) / test.each([]) / describe.each([])', () => {
  // control-pair: fake-fix:pattern:empty-test-table
  const emptyTables = [
    ['it.each([])', ["-it.each([['a', 1]])('w %s', (k, v) => {", "+it.each([])('w %s', (k, v) => {", '  expect(fn(k)).toBe(v);', '});']],
    ['test.each([])', ["+test.each([])('h %s', (x) => {", '+  expect(x).toBeDefined();', '+});']],
    ['describe.each([])', ["+describe.each([])('s %s', (n) => {", "+  it('r', () => expect(n).toBeTruthy());", '+});']],
    ['it.concurrent.each([])', ["+it.concurrent.each([])('p %s', (x) => {", '+  expect(x).toBe(1);', '+});']],
    ['multi-line table emptied by deleting rows', [' it.each([', "-  ['a', 1],", " ])('w %s', (k, v) => {", '   expect(fn(k)).toBe(v);', ' });']],
    ['table with only commented-out entry', ['+it.each([', "+  // ['a', 1],", "+])('w %s', (k, v) => {", '+  expect(fn(k)).toBe(v);', '+});']],
  ];

  for (const [label, body] of emptyTables) {
    it(`FIRES: ${label}`, async () => {
      const diff = makeHunk('tests/table.test.js', '@@ -1,4 +1,4 @@', body);
      const hits = judgeDiffPatterns(diff).filter((f) => f.ruleId === 'empty-test-table');
      assert.equal(hits.length, 1, JSON.stringify(hits));
      assert.equal(hits[0].severity, 'error');
      const checks = await runFakeFix(diff);
      const hit = checks.find((c) => c.name.startsWith('fake-fix:pattern:empty-test-table:'));
      assert.ok(hit, JSON.stringify(checks.map((c) => c.name)));
      assert.equal(ruleIdentity({ name: hit.name, file: hit.file }), 'fake-fix:pattern:empty-test-table');
      const { confidence } = scoreFinding({ filePath: 'tests/table.test.js', ruleKey: hit.name, module: 'fakeFixDetector' });
      assert.equal(confidence, 1);
      assert.ok(isBlockingFinding({ passed: false, severity: hit.severity, confidence }, BLOCK_THRESHOLD));
    });
  }

  const validTables = [
    ["it.each([['a', 1]])", ["+it.each([['a', 1]])('w %s', (k, v) => {", '+  expect(fn(k)).toBe(v);', '+});']],
    ['test.each([1, 2])', ["+test.each([1, 2])('n=%d', (n) => {", '+  expect(n).toBeGreaterThan(0);', '+});']],
    ['describe.each([{ a: 1 }])', ["+describe.each([{ a: 1 }])('s', (row) => {", "+  it('ok', () => expect(row.a).toBe(1));", '+});']],
    ['variable table it.each(cases)', ['+const cases = buildCases();', "+it.each(cases)('w', (c) => expect(c).toBeTruthy());"]],
    ['empty table inside string literal or comment', ["+const txt = 'it.each([])';", '+// describe.each([])', '+expect(txt).toContain("each");']],
  ];
  for (const [label, body] of validTables) {
    it(`QUIET: ${label}`, () => {
      assert.deepEqual(judgeDiffPatterns(makeHunk('tests/table.test.js', '@@ -1,2 +1,5 @@', body)).filter((f) => f.ruleId === 'empty-test-table'), []);
    });
  }

  it('describePatternRules lists empty-test-table in withholds', () => {
    assert.ok(describePatternRules().withholds.includes('Empty test table runs zero test cases'));
  });

  it('real git repo (readHead via scanThroughGit): emptying a table fires, non-empty table stays quiet', async () => {
    const base = "it.each([\n  ['a', 1],\n])('w %s', (k, v) => {\n  expect(fn(k)).toBe(v);\n});\n";
    const emptied = "it.each([\n])('w %s', (k, v) => {\n  expect(fn(k)).toBe(v);\n});\n";
    const expanded = "it.each([\n  ['a', 1],\n  ['b', 2],\n])('w %s', (k, v) => {\n  expect(fn(k)).toBe(v);\n});\n";
    const has = (c) => c.filter((x) => !x.passed && x.name.startsWith('fake-fix:pattern:empty-test-table:'));
    assert.equal(has(await scanThroughGit({ 'tests/t.test.js': base }, { 'tests/t.test.js': emptied })).length, 1);
    assert.equal(has(await scanThroughGit({ 'tests/t.test.js': base }, { 'tests/t.test.js': expanded })).length, 0);
  });
});

describe('KI #145: secrets Database URL postgresql:// scheme', () => {
  let tmp;
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-ki145-')); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  async function dbFindings(url) {
    fs.writeFileSync(path.join(tmp, 'package.json'), '{"name":"t","version":"1.0.0"}\n');
    fs.writeFileSync(path.join(tmp, 'config.js'), `const dbUrl = '${url}';\n`);
    const checks = [];
    await new SecretsModule().run({ checks, addCheck(name, passed, d = {}) { checks.push({ name, passed, ...d }); } }, { projectRoot: tmp });
    return checks.filter((c) => c.passed === false && /Database URL/i.test(JSON.stringify(c)));
  }

  const realPw = ['realSecret', 'Pass99'].join('');
  for (const url of [
    `postgresql://user:${realPw}@db.prod.example.com:5432/app`,
    `postgresql://user:${realPw}@db.prod.internal:5432/app`,
    `postgresql://user:${realPw}@db.prod.internal:5432/todo`,
  ]) {
    it(`FIRES: ${url.replace(realPw, '***')} (never prints password)`, async () => {
      const found = await dbFindings(url);
      assert.equal(found.length, 1, JSON.stringify(found));
      assert.ok(!JSON.stringify(found).includes(realPw), 'finding leaked password');
    });
  }

  for (const url of [
    'postgresql://user:pass@localhost/db',
    'postgresql://${USER}:${PASS}@host/db',
    'postgresql://user:password@db.prod.example.com:5432/app',
    'postgresql://user:changeme@db.prod.example.com:5432/app',
    'postgresql://user@db.prod.example.com:5432/app',
    `postgresql://user:${realPw}@db.prod.example.invalid:5432/app`,
  ]) {
    it(`QUIET: ${url.replace(realPw, '***')}`, async () => assert.deepEqual(await dbFindings(url), []));
  }
});

describe('KI #148: money-float message/metric counts vs real money arithmetic', () => {
  async function arithHits(src) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-ki148-'));
    try {
      fs.mkdirSync(path.join(root, 'src'));
      fs.writeFileSync(path.join(root, 'src', 'calc.js'), `const stripe = require('stripe');\n${src}\n`);
      const hits = [];
      await new MoneyFloatModule().run({ addCheck(n, p) { if (p === false && n.startsWith('money-float:arithmetic')) hits.push(n); } }, { projectRoot: root });
      return hits;
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  }

  for (const src of [
    'const ratio = totals.deferred / totals.sent;',
    'const scaled = totals.sent * 100;',
    'const doubled = totals.opened * 2;',
    'const pct = totals.sent * openPct;',
    'const metric = metrics.totals.clicks * 2;',
  ]) it(`QUIET: ${src}`, async () => assert.deepEqual(await arithHits(src), []));

  for (const src of [
    'const tax = order.total * 0.15;',
    'let total = 0; total += invoice.subtotal + tax;',
    'const gross = invoice.subtotal * 1.15;',
    'const lineTotal = price * qty;',
    'const adSpend = totals.clicks * cpc;',
    'const impressionSpend = totals.views * cpm;',
    'const billed = totals.items * unitRate;',
    'const adjusted = totals.refunded * rate;',
  ]) it(`FIRES: ${src}`, async () => assert.ok((await arithHits(src)).length >= 1, src));
});
