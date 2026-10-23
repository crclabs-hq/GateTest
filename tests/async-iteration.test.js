const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const os = require('os');

const AsyncIterationModule = require('../src/modules/async-iteration');

function makeResult() {
  return {
    checks: [],
    addCheck(name, passed, details = {}) {
      this.checks.push({ name, passed, ...details });
    },
  };
}

function run(projectRoot) {
  const mod = new AsyncIterationModule();
  const result = makeResult();
  return mod.run(result, { projectRoot }).then(() => result);
}

function write(root, rel, content) {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
}

describe('AsyncIterationModule — discovery', () => {
  let tmp;
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-ai-disc-')); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  it('no-op when nothing to scan', async () => {
    write(tmp, 'README.md', '# hi\n');
    const r = await run(tmp);
    assert.ok(r.checks.find((c) => c.name === 'async-iteration:no-files'));
  });

  it('scans JS/TS sources', async () => {
    write(tmp, 'src/a.ts', 'export const x = 1;\n');
    const r = await run(tmp);
    assert.ok(r.checks.find((c) => c.name === 'async-iteration:scanning'));
  });
});

describe('AsyncIterationModule — async reducer', () => {
  let tmp;
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-ai-red-')); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  it('errors on arr.reduce(async (acc, x) => ...)', async () => {
    write(tmp, 'src/a.ts', [
      'export async function sum(arr) {',
      '  return arr.reduce(async (acc, x) => {',
      '    return acc + (await load(x));', // acc is a Promise from the 2nd step on: never awaited
      '  }, 0);',
      '}',
      '',
    ].join('\n'));
    const r = await run(tmp);
    const hit = r.checks.find((c) => c.name && c.name.startsWith('async-iteration:async-reduce:'));
    assert.ok(hit);
    assert.strictEqual(hit.severity, 'error');
  });

  it('errors on arr.reduceRight(async ...)', async () => {
    write(tmp, 'src/a.ts', 'const r = arr.reduceRight(async (acc, x) => x, 0);\n');
    const r = await run(tmp);
    assert.ok(r.checks.find((c) => c.name && c.name.startsWith('async-iteration:async-reduce:')));
  });

  it('errors on arr.reduce(async function (acc, x) {...})', async () => {
    write(tmp, 'src/a.ts', 'const r = arr.reduce(async function (acc, x) { return acc; }, []);\n');
    const r = await run(tmp);
    assert.ok(r.checks.find((c) => c.name && c.name.startsWith('async-iteration:async-reduce:')));
  });

  it('downgrades to warning in test files', async () => {
    write(tmp, 'src/a.test.ts', 'arr.reduce(async (a, x) => a, 0);\n');
    const r = await run(tmp);
    const hit = r.checks.find((c) => c.name && c.name.startsWith('async-iteration:async-reduce:'));
    assert.ok(hit);
    assert.strictEqual(hit.severity, 'warning');
  });

  it('does NOT flag sync reduce', async () => {
    write(tmp, 'src/a.ts', 'const total = arr.reduce((acc, x) => acc + x, 0);\n');
    const r = await run(tmp);
    const hits = r.checks.filter(
      (c) => c.passed === false && c.name && c.name.startsWith('async-iteration:'),
    );
    assert.strictEqual(hits.length, 0);
  });
});

describe('AsyncIterationModule — async predicate', () => {
  let tmp;
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-ai-pred-')); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  it('errors on arr.filter(async x => ...)', async () => {
    write(tmp, 'src/a.ts', 'const allowed = arr.filter(async (x) => await check(x));\n');
    const r = await run(tmp);
    const hit = r.checks.find((c) => c.name && c.name.startsWith('async-iteration:async-predicate:'));
    assert.ok(hit);
    assert.strictEqual(hit.method, 'filter');
  });

  it('errors on arr.some(async ...)', async () => {
    write(tmp, 'src/a.ts', 'const any = arr.some(async (x) => await check(x));\n');
    const r = await run(tmp);
    assert.ok(r.checks.find((c) => c.name && c.name.startsWith('async-iteration:async-predicate:') && c.method === 'some'));
  });

  it('errors on arr.every(async ...)', async () => {
    write(tmp, 'src/a.ts', 'const all = arr.every(async (x) => await check(x));\n');
    const r = await run(tmp);
    assert.ok(r.checks.find((c) => c.name && c.name.startsWith('async-iteration:async-predicate:') && c.method === 'every'));
  });

  it('errors on arr.find(async ...)', async () => {
    write(tmp, 'src/a.ts', 'const hit = arr.find(async (x) => await check(x));\n');
    const r = await run(tmp);
    assert.ok(r.checks.find((c) => c.name && c.name.startsWith('async-iteration:async-predicate:') && c.method === 'find'));
  });

  it('does NOT flag sync filter', async () => {
    write(tmp, 'src/a.ts', 'const ok = arr.filter((x) => x > 0);\n');
    const r = await run(tmp);
    const hits = r.checks.filter(
      (c) => c.passed === false && c.name && c.name.startsWith('async-iteration:'),
    );
    assert.strictEqual(hits.length, 0);
  });
});

describe('AsyncIterationModule — async forEach', () => {
  let tmp;
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-ai-fe-')); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  it('warns on arr.forEach(async ...)', async () => {
    write(tmp, 'src/a.ts', 'arr.forEach(async (x) => { await save(x); });\n');
    const r = await run(tmp);
    const hit = r.checks.find((c) => c.name && c.name.startsWith('async-iteration:async-foreach:'));
    assert.ok(hit);
    assert.strictEqual(hit.severity, 'warning');
  });

  it('does NOT flag sync forEach', async () => {
    write(tmp, 'src/a.ts', 'arr.forEach((x) => console.log(x));\n');
    const r = await run(tmp);
    const hits = r.checks.filter(
      (c) => c.passed === false && c.name && c.name.startsWith('async-iteration:'),
    );
    assert.strictEqual(hits.length, 0);
  });
});

describe('AsyncIterationModule — unwrapped map', () => {
  let tmp;
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-ai-map-')); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  it('warns on bare arr.map(async ...)', async () => {
    write(tmp, 'src/a.ts', 'const out = arr.map(async (x) => await fetch(x));\n');
    const r = await run(tmp);
    const hit = r.checks.find((c) => c.name && c.name.startsWith('async-iteration:unwrapped-map:'));
    assert.ok(hit);
    assert.strictEqual(hit.severity, 'warning');
  });

  it('does NOT flag arr.map inside Promise.all(...)', async () => {
    write(tmp, 'src/a.ts', 'const out = await Promise.all(arr.map(async (x) => await fetch(x)));\n');
    const r = await run(tmp);
    const hits = r.checks.filter(
      (c) => c.passed === false && c.name && c.name.startsWith('async-iteration:'),
    );
    assert.strictEqual(hits.length, 0);
  });

  it('does NOT flag arr.map inside Promise.allSettled(...)', async () => {
    write(tmp, 'src/a.ts', 'const out = await Promise.allSettled(arr.map(async (x) => fetch(x)));\n');
    const r = await run(tmp);
    const hits = r.checks.filter(
      (c) => c.passed === false && c.name && c.name.startsWith('async-iteration:'),
    );
    assert.strictEqual(hits.length, 0);
  });

  it('does NOT flag arr.map().then(...)', async () => {
    write(tmp, 'src/a.ts', 'arr.map(async (x) => fetch(x)).then((r) => console.log(r));\n');
    const r = await run(tmp);
    const hits = r.checks.filter(
      (c) => c.passed === false && c.name && c.name.startsWith('async-iteration:'),
    );
    assert.strictEqual(hits.length, 0);
  });

  it('warns on arr.flatMap(async ...) bare', async () => {
    write(tmp, 'src/a.ts', 'const out = arr.flatMap(async (x) => [x, x]);\n');
    const r = await run(tmp);
    assert.ok(r.checks.find((c) => c.name && c.name.startsWith('async-iteration:unwrapped-map:')));
  });
});

describe('AsyncIterationModule — suppressions', () => {
  let tmp;
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-ai-supp-')); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  it('skips string-context hits', async () => {
    write(tmp, 'src/a.ts', 'const doc = "arr.reduce(async (a, x) => ...)";\n');
    const r = await run(tmp);
    const hits = r.checks.filter(
      (c) => c.passed === false && c.name && c.name.startsWith('async-iteration:'),
    );
    assert.strictEqual(hits.length, 0);
  });

  it('skips block-comment hits', async () => {
    write(tmp, 'src/a.ts', [
      '/**',
      ' * Example: arr.reduce(async (a, x) => x, 0)',
      ' */',
      'export const y = 1;',
      '',
    ].join('\n'));
    const r = await run(tmp);
    const hits = r.checks.filter(
      (c) => c.passed === false && c.name && c.name.startsWith('async-iteration:'),
    );
    assert.strictEqual(hits.length, 0);
  });

  it('respects async-iteration-ok marker on same line', async () => {
    write(tmp, 'src/a.ts', 'arr.forEach(async (x) => await log(x)); // async-iteration-ok\n');
    const r = await run(tmp);
    const hits = r.checks.filter(
      (c) => c.passed === false && c.name && c.name.startsWith('async-iteration:'),
    );
    assert.strictEqual(hits.length, 0);
  });

  it('respects async-iteration-ok marker on preceding line', async () => {
    write(tmp, 'src/a.ts', [
      '// async-iteration-ok',
      'arr.forEach(async (x) => await log(x));',
      '',
    ].join('\n'));
    const r = await run(tmp);
    const hits = r.checks.filter(
      (c) => c.passed === false && c.name && c.name.startsWith('async-iteration:'),
    );
    assert.strictEqual(hits.length, 0);
  });
});

describe('AsyncIterationModule — summary', () => {
  let tmp;
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-ai-sum-')); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  it('records a summary', async () => {
    write(tmp, 'src/a.ts', 'export const x = 1;\n');
    const r = await run(tmp);
    const s = r.checks.find((c) => c.name === 'async-iteration:summary');
    assert.ok(s);
    assert.match(s.message, /file\(s\).*issue\(s\)/);
  });
});

// ── the one stripper (2026-09-05, Doctrine §4): the private per-line quote
// counter this module carried could not see a template continuation line or a
// block comment that opened earlier, and read comment text as code ──
describe('AsyncIterationModule — matches on the masked line', () => {
  let tmp;
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-ai-strip-')); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  it('an async callback inside a string, a template or a comment is not an async iteration; the real one beside them is (2026-09-05)', async () => {
    write(tmp, 'src/a.ts', [
      'const doc = "items.forEach(async (x) => { await x; });";', // 1 string
      'const tpl = `',                                             // 2
      '  items.filter(async (x) => x.ok);',                        // 3 template continuation
      '`;',                                                        // 4
      '/* pattern to avoid:',                                      // 5
      '   items.reduce(async (acc, x) => acc + x, 0);',            // 6 block comment
      ' */',                                                       // 7
      'async function go(items) {',
      '  items.forEach(async (x) => { await x; });',               // 9 real
      '}',
    ].join('\n'));
    const r = await run(tmp);
    const names = r.checks.filter((c) => c.passed === false).map((c) => c.name);
    assert.deepStrictEqual(names, ['async-iteration:async-foreach:src/a.ts:9']);
  });
});

// ---------------------------------------------------------------------------
// A reducer that AWAITS its accumulator is the sequential idiom, not the bug
// (2026-10-21). nest integration/microservices/src/app.controller.ts:77 —
//   data.map(async tab => send(tab)).reduce(async (a, b) => (await a) && b)
// The defect the rule names is an accumulator nobody unwraps (`acc + x` on a
// Promise); here `a` is awaited on every step, so the Promise chain is the
// point. The previous positive control awaited `acc` too and so pinned the
// idiom as an error — it now fails to await it.
// ---------------------------------------------------------------------------

describe('AsyncIterationModule — async reducer that awaits its accumulator', () => {
  let tmp;
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-ai-red-await-')); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });
  const hits = (r) => r.checks.filter((c) => c.name && c.name.startsWith('async-iteration:async-reduce:') && !c.passed);

  it('silent: (await a) && b, block form with `await acc`, async function form', async () => {
    write(tmp, 'src/app.controller.ts', [
      'function all(data, send) {',
      '  return data',
      '    .map(async tab => send(tab))',
      '    .reduce(async (a, b) => (await a) && b);',
      '}',
      'async function sum(arr) {',
      '  return arr.reduce(async (acc, x) => {',
      '    const prev = await acc;',
      '    return prev + x;',
      '  }, 0);',
      '}',
      'const r = arr.reduce(async function (acc, x) { return (await acc).concat(x); }, []);',
      '',
    ].join('\n'));
    assert.deepStrictEqual(hits(await run(tmp)), []);
  });

  it('still fires: the accumulator is never awaited, or a different name is', async () => {
    write(tmp, 'src/a.ts', [
      'const a = arr.reduce(async (acc, x) => acc + (await load(x)), 0);',            // 1
      'const b = arr.reduce(async (acc, x) => { return acc.concat(await f(x)); }, []);', // 2
      'const c = arr.reduce(async (acc, x) => (await other) && x, true);',            // 3
      'const d = arr.reduce(async (acc, x) => await check(acc, x), true);',           // 4 acc passed, not awaited
      'const e = arr.reduce(async (accumulator, x) => (await acc) && x, true);',      // 5
      "const f = arr.reduce(async (acc, x) => { log('await acc'); return acc; }, 0);", // 6 inside a string
      '',
    ].join('\n'));
    assert.deepStrictEqual(hits(await run(tmp)).map((h) => h.line), [1, 2, 3, 4, 5, 6]);
  });
});
