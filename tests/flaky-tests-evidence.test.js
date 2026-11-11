// flaky-tests:evidence-never-asserted — a test collects evidence and never reads it.
// Shape taken from a real defect (issue 21430, item 5): a `stops` array pushed to from a
// hook handed to the code under test, with no expect ever reading it.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { makeTempDir } = require('./helpers/tmp-dir');
const { findUnassertedEvidence } = require('../src/modules/flaky-tests-evidence');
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
  it('a CRLF file keeps offsets aligned (caller-supplied mask is ignored when lengths differ)', () => {
    const src = wrap('const calls: string[] = [];\nrun(() => { calls.push(1); });').replace(/\n/g, '\r\n');
    const r = findUnassertedEvidence(src, 'a.test.ts', src.replace(/\r/g, ''));
    assert.deepStrictEqual(r.findings.map((f) => f.name), ['calls']);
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
