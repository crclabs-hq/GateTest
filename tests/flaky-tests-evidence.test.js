// flaky-tests:evidence-never-asserted — a test collects evidence and never reads it.
// Shape taken from a real defect (issue 21430, item 5): a `stops` array pushed to from a
// hook handed to the code under test, with no expect ever reading it.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { makeTempDir } = require('./helpers/tmp-dir');
const { assertGrowsLinearly, HANG_GUARD_MS } = require('./helpers/growth-guard');
const { findUnassertedEvidence } = require('../src/modules/flaky-tests-evidence');
const { blankTypes } = require('../src/modules/flaky-tests-evidence-types');
const FlakyTestsModule = require('../src/modules/flaky-tests');

const names = (src, file = 'a.test.js') => findUnassertedEvidence(src, file).findings.map((f) => f.name);

const REAL_BEFORE = `
import { describe, expect, test } from "bun:test";
describe("a customer process starts in its own capped scope", () => {
  test("the spawn goes through the runner and shows the scope", async () => {
    const stops: string[] = [];
    __setScopeHooksForTest({
      settle: async () => ({ oomKilled: false, peakMb: null, result: "success" }),
      stop: async (unit) => {
        stops.push(unit);
        return { stopped: true, detail: null };
      },
    });
    const app = \`scope-\${crypto.randomUUID().slice(0, 8)}\`;
    startProcess(app, LONG_RUNNING, process.cwd(), {}, 18300, { memoryMb: 1536 });
    const row = listManagedProcesses().find((p) => p.appName === app);
    expect(row?.scope?.memoryMaxMb).toBe(1536);
  });
});
`;
const REAL_AFTER = REAL_BEFORE.replace('expect(row?.scope', 'expect(stops).toEqual([unit as string]);\n    expect(row?.scope');

const wrap = (body, pre = '') => `${pre}\ndescribe('d', () => {\n  it('t', async () => {\n${body}\n  });\n});\n`;

describe('flaky-tests:evidence-never-asserted — FIRES', () => {
  it('the real fixture (TypeScript, a hook pushing to an array nobody reads)', () => {
    const r = findUnassertedEvidence(REAL_BEFORE, 'x.test.ts');
    assert.strictEqual(r.checked, true);
    assert.deepStrictEqual(r.findings.map((f) => f.name), ['stops']);
  });
  it('a Set filled from a mock implementation and never read', () => {
    assert.deepStrictEqual(names(wrap('const seen = new Set();\nmock.fn(() => { seen.add(1); });\nexpect(1).toBe(1);')), ['seen']);
  });
  it('a boolean flag set in a callback and never read', () => {
    assert.deepStrictEqual(names(wrap('let called = false;\nrun(() => { called = true; });\nexpect(1).toBe(1);')), ['called']);
  });
  it('a describe-level array pushed from a beforeEach stub and read by no test', () => {
    const src = `describe('d', () => {\n  const calls = [];\n  beforeEach(() => { stub(() => { calls.push(1); }); });\n  it('a', () => { expect(1).toBe(1); });\n});\n`;
    assert.deepStrictEqual(names(src), ['calls']);
  });
  it('a counter incremented from a handler and never read', () => {
    assert.deepStrictEqual(names(wrap('let n = 0;\nrun(() => { n++; });')), ['n']);
  });
  it('a map written by index from a callback, and the push result discarded in a concise arrow', () => {
    assert.deepStrictEqual(names(wrap('const m = {};\nconst l = [];\nrun((k) => { m[k] = 1; });\nrun((u) => l.push(u));')).sort(), ['l', 'm']);
  });
  it('test.each, it.only and Deno.test bodies', () => {
    const body = 'const out = [];\nrun(() => { out.push(1); });';
    assert.deepStrictEqual(names(`test.each([1,2])('x %i', (i) => {\n${body}\n});`), ['out']);
    assert.deepStrictEqual(names(`it.only('x', () => {\n${body}\n});`), ['out']);
    assert.deepStrictEqual(names(`Deno.test('x', () => {\n${body}\n});`), ['out']);
    assert.deepStrictEqual(names(`t.test('x', (t2) => {\n${body}\n});`), ['out']);
  });
  it('an inner shadowing binding is a different one: the outer is still unread', () => {
    const src = wrap('const calls = [];\nrun(() => { calls.push(1); });\nrun(() => { const calls = []; calls.push(2); expect(calls).toEqual([2]); });');
    assert.deepStrictEqual(names(src), ['calls']);
  });
  it('a self-referencing write (n = n + 1) is not a read', () => {
    assert.deepStrictEqual(names(wrap('let n = 0;\nrun(() => { n = n + 1; });')), ['n']);
  });
});

describe('flaky-tests:evidence-never-asserted — QUIET', () => {
  const quiet = (label, body, pre) => it(label, () => assert.deepStrictEqual(names(wrap(body, pre)), []));
  quiet('asserted with toEqual', 'const calls = [];\nrun(() => { calls.push(1); });\nexpect(calls).toEqual([1]);');
  quiet('asserted through length', 'const calls = [];\nrun(() => { calls.push(1); });\nexpect(calls.length).toBe(1);');
  quiet('asserted through an index', 'const calls = [];\nrun(() => { calls.push(1); });\nassert.strictEqual(calls[0], 1);');
  quiet('passed to a helper', 'const calls = [];\nrun(() => { calls.push(1); });\nassertCalls(calls);');
  quiet('read in a waitFor', 'const calls = [];\nrun(() => { calls.push(1); });\nawait waitFor(() => calls.length > 0);');
  quiet('a counter returned by the stub itself', 'let n = 0;\nrun(() => { return ++n; });');
  quiet('a counter read after a plain increment', 'let n = 0;\nrun(() => { n++; });\nexpect(n).toBe(1);');
  quiet('written only at the top level of the test and unused', 'const calls = [];\ncalls.push(1);\nlet n = 0;\nn++;');
  quiet('an underscore name', 'const _calls = [];\nrun(() => { _calls.push(1); });');
  quiet('read in a template', 'const calls = [];\nrun(() => { calls.push(1); });\nlog(`got ${calls}`);');
  quiet('returned', 'const calls = [];\nrun(() => { calls.push(1); });\nreturn calls;');
  quiet('read in a condition', 'let hit = false;\nrun(() => { hit = true; });\nif (hit) { done(); }');
  quiet('spread into an argument', 'const calls = [];\nrun(() => { calls.push(1); });\nexpect([...calls]).toHaveLength(1);');
  quiet('a nested function reads it', 'const calls = [];\nrun(() => { calls.push(1); });\nfinish(() => expect(calls).toEqual([1]));');
  quiet('an inner binding of the same name is asserted, the outer never written from a callback', 'const calls = [];\nrun(() => { const calls = []; calls.push(2); expect(calls).toEqual([2]); });');
  quiet('a non-empty initial value is not opened empty', 'const calls = [0];\nrun(() => { calls.push(1); });');
  it('a describe-level array asserted in a different it of the same describe', () => {
    const src = `describe('d', () => {\n  const calls = [];\n  beforeEach(() => { stub(() => { calls.push(1); }); });\n  it('a', () => { expect(calls).toEqual([1]); });\n});\n`;
    assert.deepStrictEqual(names(src), []);
  });
  it('the real fixture once the assertion is added', () => {
    const r = findUnassertedEvidence(REAL_AFTER, 'x.test.ts');
    assert.strictEqual(r.checked, true);
    assert.deepStrictEqual(r.findings, []);
  });
  it('a module-scope (not test) binding is another rule\'s business', () => {
    assert.deepStrictEqual(names('const calls = [];\nfoo(() => { calls.push(1); });\n'), []);
  });
  it('honours the suppression comment', () => {
    assert.deepStrictEqual(names(wrap('// gatetest-ok: evidence-never-asserted covered elsewhere\nconst calls = [];\nrun(() => { calls.push(1); });')), []);
  });
});

describe('flaky-tests:evidence-never-asserted — not checked, never a pass', () => {
  it('a file that does not parse says so', () => {
    const r = findUnassertedEvidence(wrap('const calls = [];\nrun(() => { calls.push(1); });\nenum {{{'), 'a.test.js');
    assert.strictEqual(r.checked, false);
    assert.ok(r.reason);
  });
  it('a file with nothing candidate-shaped is not parsed and not "not checked"', () => {
    assert.deepStrictEqual(findUnassertedEvidence('this is not ( valid', 'a.test.js'), { checked: true, findings: [] });
  });
});


describe('flaky-tests:evidence-never-asserted — TypeScript tests are read, not skipped', () => {
  const ts = (body, pre = '') => findUnassertedEvidence(wrap(body, pre), 'a.test.ts');
  it('reads annotations, generics, casts, non-null, type-only imports and class fields', () => {
    const pre = 'import type { Foo } from "./foo";\nimport { type Bar, baz } from "./bar";\ninterface Row { id: string }\ntype Hook = (u: string) => Promise<void>;\nclass Fake<T> implements Hook2 {\n  private readonly rows: Row[] = [];\n  static readonly N = 0;\n  constructor(private readonly x: T) {}\n}\n';
    const body = 'const seen = new Set<string>();\nconst out: Array<{ a: number }> = [];\nconst hook = async (u: string, n?: number): Promise<void> => { seen.add(u as string); };\nrun<Foo>(hook, out!.length as number);\nexpect(out).toEqual([]);';
    const r = ts(body, pre);
    assert.strictEqual(r.checked, true);
    assert.deepStrictEqual(r.findings.map((f) => f.name), ['seen']);
  });
  it('keeps the line number of the declaration after blanking a multi-line return type', () => {
    const body = 'const calls: string[] = [];\nconst make = (): {\n  a: string;\n} => {\n  return { a: "x" };\n};\nrun(() => { calls.push("x"); });';
    const r = ts(body);
    assert.strictEqual(r.checked, true);
    assert.deepStrictEqual(r.findings, [{ line: 4, name: 'calls' }]);
  });
  it('a ternary with a call in it is not mistaken for a return type', () => {
    const r = ts('const calls = [];\nrun(() => { calls.push(1); });\nconst v = cond ? f(x) : g(y);\nexpect(calls.length).toBe(v);');
    assert.strictEqual(r.checked, true);
    assert.deepStrictEqual(r.findings, []);
  });
  it('reads a multi-line generic call and a `readonly {..}[]` return type (both left prisma tests unparsed once)', () => {
    const r = ts("const calls: string[] = [];\nconst M = blindCast<\n  Issue,\n  'why'\n>({ a: 1 });\nfunction f(): readonly { readonly a?: { readonly b: string } }[] {\n  return [];\n}\nrun(() => { calls.push(M); });\nuse(f);");
    assert.strictEqual(r.checked, true, r.reason);
    assert.deepStrictEqual(r.findings.map((f) => f.name), ['calls']);
  });
  it('a CRLF file keeps offsets aligned (caller-supplied mask is ignored when lengths differ)', () => {
    const src = wrap('const calls: string[] = [];\nrun(() => { calls.push(1); });').replace(/\n/g, '\r\n');
    const r = findUnassertedEvidence(src, 'a.test.ts', src.replace(/\r/g, ''));
    assert.deepStrictEqual(r.findings.map((f) => f.name), ['calls']);
  });
});


// The analyser on its own: the text pre-filter is bypassed, so a quiet answer here is the analyser's.
const direct = (body, file = 'a.test.ts') => findUnassertedEvidence(wrap(`const calls: string[] = [];\nstub(() => { calls.push("x"); });\n${body}`), file, undefined, { prefilter: false });

describe('flaky-tests:evidence-never-asserted — a blanked-away read is never reported (pre-filter bypassed)', () => {
  const shapes = [
    'const ok = i<calls.length ? a > (b) : c;',
    'const ok = i<calls.length || a > (b);',
    'const total = base as number + calls.length;',
    'const arr = list as string[] || calls;',
    'const arr = list as string[] ?? calls;',
    'expect(x as number === calls.length).toBe(true);',
    'const v = a as number > calls.length;',
    'const v = a as Foo\n      ? calls : [];',
    'const v = x as typeof calls;',
    'const z = lo<calls.length, hi>(1);',
    'const z = lo<calls.length; const q = hi>(1); use(z,q);',
    'const z = lo<calls.length ? 1 : 2; const q = hi>(1); use(z,q);',
    'const z = lo<calls.length;\n const q = hi>(1); use(z,q);',
    'for (let i = 0; i<calls.length; i++) { if (a>(b)) {} }',
    'while (i<calls.length) { x = y>(z); }',
    'const z = x<calls.length>(y);',
    'const z = x<(calls.length)>(y);',
  ];
  for (const b of shapes) {
    it(`quiet: ${b.replace(/\n/g, ' ')}`, () => {
      const r = direct(b);
      assert.strictEqual(r.checked, true, r.reason);
      assert.deepStrictEqual(r.findings, []);
    });
  }
  it('control: the same collector with no such read fires through the same entry point', () => {
    assert.deepStrictEqual(direct('use(1);').findings.map((f) => f.name), ['calls']);
  });
});

describe('flaky-tests:evidence-never-asserted — exemptions pinned in the analyser itself', () => {
  it('an underscore name is quiet; the same collector without it fires', () => {
    const src = (n) => wrap(`const ${n} = [];\nstub(() => { ${n}.push(1); });`);
    assert.deepStrictEqual(findUnassertedEvidence(src('_c'), 'a.test.js', undefined, { prefilter: false }).findings, []);
    assert.deepStrictEqual(findUnassertedEvidence(src('c'), 'a.test.js', undefined, { prefilter: false }).findings.map((f) => f.name), ['c']);
  });
  it('a write only at the top level of the test is quiet; from a callback it fires', () => {
    const top = wrap('const c = [];\nc.push(1);\nlet n = 0;\nn++;');
    assert.deepStrictEqual(findUnassertedEvidence(top, 'a.test.js', undefined, { prefilter: false }).findings, []);
    const nested = wrap('const c = [];\nstub(() => { c.push(1); });');
    assert.strictEqual(findUnassertedEvidence(nested, 'a.test.js', undefined, { prefilter: false }).findings.length, 1);
  });
});

describe('flaky-tests:evidence-never-asserted — a reset is not a read', () => {
  const full = (body) => findUnassertedEvidence(wrap(body), 'a.test.js').findings.map((f) => f.name);
  it('FIRES: pushed from a stub and reset in afterEach, never otherwise read', () => {
    assert.deepStrictEqual(full('const stops = [];\nafterEach(() => { stops.length = 0; });\nstub(() => { stops.push(1); });'), ['stops']);
    assert.deepStrictEqual(full('let stops = [];\nafterEach(() => { stops = []; });\nstub(() => { stops.push(1); });'), ['stops']);
    assert.deepStrictEqual(full('const seen = new Set();\nafterEach(() => { seen.clear(); });\nstub(() => { seen.add(1); });'), ['seen']);
    assert.deepStrictEqual(full('let n = 0;\nafterEach(() => { n = 0; });\nstub(() => { n++; });'), ['n']);
  });
  it('QUIET: reset AND asserted', () => {
    assert.deepStrictEqual(full('const stops = [];\nafterEach(() => { stops.length = 0; });\nstub(() => { stops.push(1); });\nexpect(stops).toEqual([1]);'), []);
    assert.deepStrictEqual(full('const seen = new Set();\nafterEach(() => { seen.clear(); });\nstub(() => { seen.add(1); });\nexpect(seen.size).toBe(1);'), []);
  });
});

describe('flaky-tests:evidence-never-asserted — bounded cost on hostile input', () => {
  // Growth at 8x the input plus a hang guard, never a millisecond ceiling (tests/helpers/growth-guard.js).
  const mk = (body) => `describe('d', () => { it('t', () => { const calls = [];\nstub(() => { calls.push(1); });\n${body}\n}); });\n`;
  it('a 1 MB one-line .ts file is not analysed, says why, and is fast', async () => {
    const make = (n) => mk('x(' + 'a as number;'.repeat(n));
    const src = make(90000);
    assert.ok(src.length > 1000000);
    const grew1 = await assertGrowsLinearly(assert, '1 MB one-line .ts', (n) => { const s = make(n); return () => findUnassertedEvidence(s, 'a.test.ts'); }, { sizes: [11250, 90000] });
    assert.ok(grew1.tLarge < HANG_GUARD_MS, `growth run ended in ${grew1.tLarge.toFixed(0)} ms of CPU (hang guard)`);
    const out = findUnassertedEvidence(src, 'a.test.ts');
    assert.strictEqual(out.checked, false);
    assert.match(out.reason, /generated or minified/);
  });
  it('a file with one very long line is not analysed', () => {
    const r = findUnassertedEvidence(mk('x'.repeat(10001)), 'a.test.js');
    assert.strictEqual(r.checked, false);
    assert.match(r.reason, /generated or minified/);
  });
  it('the blanker alone is linear on 100 KB of unclosed parentheses, an angle run, and f<a>( repeated', async () => {
    const shapes = [['(', 100000], ['a<b<b<b', 14000], ['f<a>(', 20000], ['interface a', 9000], ['class ', 16000]];
    for (const [unit, large] of shapes) {
      const grew2 = await assertGrowsLinearly(assert, `blankTypes ${unit}`, (n) => { const body = unit.repeat(n); return () => { try { blankTypes(body); } catch { /* the step budget refuses hostile input by throwing: that refusal is the bounded outcome */ } }; }, { sizes: [Math.ceil(large / 8), large] });
      assert.ok(grew2.tLarge < HANG_GUARD_MS, `growth run ended in ${grew2.tLarge.toFixed(0)} ms of CPU (hang guard)`);
    }
  });
  it('the same inputs wrapped in short lines (under the size caps) stay linear end to end', async () => {
    for (const unit of ['(\n', 'a<b<b<b\n', 'f<a>(\n', 'interface a\n', 'class \n']) {
      const grew3 = await assertGrowsLinearly(assert, JSON.stringify(unit), (n) => { const src = mk(unit.repeat(n)); return () => { try { findUnassertedEvidence(src, 'a.test.ts'); } catch { /* budget refusal */ } }; }, { sizes: [2500, 20000] });
      assert.ok(grew3.tLarge < HANG_GUARD_MS, `growth run ended in ${grew3.tLarge.toFixed(0)} ms of CPU (hang guard)`);
      let out;
      try { out = findUnassertedEvidence(mk(unit.repeat(20000)), 'a.test.ts'); } catch (e) { out = e; }
      assert.ok(out instanceof Error || out.checked === false || out.findings !== undefined);
    }
  });
});

describe('flaky-tests module wiring', () => {
  async function run(files) {
    const root = makeTempDir('gt-evidence-');
    for (const [rel, src] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
      fs.writeFileSync(path.join(root, rel), src);
    }
    const checks = [];
    const result = { addCheck(id, passed, meta) { checks.push({ id, passed, meta: meta || {} }); }, addInfo() {} };
    await new FlakyTestsModule().run(result, { projectRoot: root });
    return checks;
  }
  it('flags the real shape in a .ts test with the module id and warning severity', async () => {
    const checks = await run({ 'src/a.test.ts': REAL_BEFORE });
    const f = checks.filter((c) => c.id.startsWith('flaky-tests:evidence-never-asserted:') && !c.passed);
    assert.strictEqual(f.length, 1);
    assert.match(f[0].id, /^flaky-tests:evidence-never-asserted:src\/a\.test\.ts:5$/);
    assert.strictEqual(f[0].meta.severity, 'warning');
    assert.match(f[0].meta.message, /`stops` is filled from a callback and never read, so nothing checks what it recorded\./);
  });
  it('stays quiet once asserted, and does not read non-test files', async () => {
    const checks = await run({ 'src/a.test.ts': REAL_AFTER, 'src/b.ts': REAL_BEFORE });
    assert.deepStrictEqual(checks.filter((c) => c.id.startsWith('flaky-tests:evidence-never-asserted') && !c.passed), []);
  });
  it('reports an unparsable candidate file as not checked', async () => {
    const checks = await run({ 'tests/a.test.js': wrap('const calls = [];\nrun(() => { calls.push(1); });\nenum {{{') });
    const nc = checks.filter((c) => c.id === 'flaky-tests:evidence-never-asserted:not-checked');
    assert.strictEqual(nc.length, 1);
    assert.match(nc[0].meta.message, /NOT CHECKED/);
  });
});
