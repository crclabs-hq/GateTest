const { describe, it, beforeEach, afterEach, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const os = require('os');

const ErrorSwallowModule = require('../src/modules/error-swallow');
const { assertGrowsLinearly } = require('./helpers/growth-guard');
const { makeTempDir, removeTempDir } = require('./helpers/tmp-dir');

function makeResult() {
  return {
    checks: [],
    addCheck(name, passed, details = {}) {
      this.checks.push({ name, passed, ...details });
    },
  };
}

async function scan(root) {
  const result = makeResult();
  await new ErrorSwallowModule().run(result, { projectRoot: root });
  return result.checks.filter((c) => c.name.startsWith('error-swallow:') && c.passed === false);
}

// Nyilo triage (issue #25404): 59 of 64 reported errorSwallow findings were
// `await res.json().catch(() => null)` whose null drives an error state. The
// stance is "downgrade; quiet only when the test visibly handles the failure":
// the binding's FIRST reference, in the same function scope, is `if (!x)` /
// `if (x == null)` and that branch throws, returns an error response, calls a
// logger or reporter, or returns from a function that is not a request
// handler. Every other shape stays a WARNING (the checked-return idiom).
describe('errorSwallow — a sentinel whose first test visibly handles the absence is quiet (issue #25404)', () => {
  let tmp;
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-es-checked-')); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  const write = (rel, lines) => {
    const full = path.join(tmp, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, lines.join('\n') + '\n');
  };

  const QUIET = {
    'if (!data) throw': ['async function f(res) {', '  const data = await res.json().catch(() => null);', '  if (!data) throw new Error("bad");', '  use(data);', '}'],
    'if (data === null) throw': ['async function f(res) {', '  const data = await res.json().catch(() => null);', '  if (data === null) throw new Error("bad");', '  use(data);', '}'],
    '.catch(() => undefined) then if (x == undefined) throw': ['async function f(res) {', '  const x = await res.json().catch(() => undefined);', '  if (x == undefined) { throw new Error("bad"); }', '}'],
    'handler returns res.status(404)': ['async function h(req, res) {', '  const u = await load().catch(() => null);', '  if (!u) return res.status(404).end();', '  res.json(u);', '}'],
    'route returns Response.json with an error status': ['export async function POST(request) {', '  const body = await request.json().catch(() => null);', '  if (!body) {', '    return Response.json({ message: "bad" }, { status: 400 });', '  }', '  return ok(body);', '}'],
    'returns an { error } value': ['async function f(res) {', '  const data = await res.json().catch(() => null);', '  if (!data) return { error: "bad body" };', '  return data;', '}'],
    'branch calls a logger': ['async function f(res) {', '  const data = await res.json().catch(() => null);', '  if (!data) {', '    logError("bad body");', '    setError("x");', '  }', '}'],
    'branch calls console.error': ['async function f(res) {', '  const data = await res.json().catch(() => null);', '  if (data === undefined) console.error("bad");', '}'],
    'branch calls captureException': ['async function f(res) {', '  const data = await res.json().catch(() => null);', '  if (!data) { captureException(new Error("x")); }', '}'],
    'non-handler returns from the function': ['async function f(source) {', '  const data = await source.json().catch(() => null);', '  if (!data) { setError("bad"); return; }', '  use(data);', '}'],
    'multi-line chain (non-handler return)': ['async function f(source) {', '  const data = await source', '    .json()', '    .catch(() => null);', '  if (data == null) return setError("x");', '}'],
  };

  // Not quiet: reported as the consumed-sentinel warning, never an error and never dropped.
  const WARNED = {
    'empty branch': ['async function f(res) {', '  const data = await res.json().catch(() => null);', '  if (!data) {}', '  use(data);', '}'],
    'handler `if (!user) return;` is a silent 200': ['async function h(req, res) {', '  const user = await load().catch(() => null);', '  if (!user) return;', '  res.json(user);', '}'],
    'return rows || []': ['async function f(db) {', '  const rows = await db.all().catch(() => null);', '  return rows || [];', '}'],
    'return ok || true': ['async function f(check) {', '  const ok = await check().catch(() => false);', '  return ok || true;', '}'],
    'x && x.go()': ['async function f(res) {', '  const x = await res.json().catch(() => null);', '  x && x.go();', '}'],
    'optional chain': ['async function f(res) {', '  const data = await res.json().catch(() => null);', '  if (!res.ok) { setError(data?.error || "x"); return; }', '}'],
    'ternary': ['async function f(res) {', '  const data = await res.json().catch(() => null);', '  setState(data ? "ok" : "err");', '}'],
    'typeof': ['async function f(res) {', '  const data = await res.json().catch(() => null);', '  if (typeof data === "object") use(data);', '}'],
    '?? fallback': ['async function f(res) {', '  const data = (await res.json().catch(() => null)) ?? {};', '  if (!data.ok) throw new Error("x");', '}'],
    'use(x) before the test': ['async function f(res) {', '  const x = await res.json().catch(() => null);', '  use(x);', '  if (!x) {}', '}'],
    'test inside a nested closure': ['async function f(res, items) {', '  const x = await res.json().catch(() => null);', '  items.forEach(() => { if (!x) {} });', '}'],
    'test of a shadowing inner binding': ['async function f(res) {', '  const x = await res.json().catch(() => null);', '  { const x = 1; if (!x) {} }', '}'],
    'the test only in another function': ['async function a(res) {', '  const data = await res.json().catch(() => null);', '  done();', '}', 'function b(data) {', '  if (!data) throw new Error("x");', '}'],
  };

  for (const ext of ['ts', 'tsx', 'jsx']) {
    for (const [label, lines] of Object.entries(QUIET)) {
      it(`quiet (.${ext}): ${label}`, async () => {
        write(`src/a.${ext}`, lines);
        assert.deepStrictEqual((await scan(tmp)).map((c) => c.name), [], 'a handled absence reports nothing');
      });
    }
    for (const [label, lines] of Object.entries(WARNED)) {
      it(`warning, not quiet (.${ext}): ${label}`, async () => {
        write(`src/a.${ext}`, lines);
        const found = await scan(tmp);
        assert.strictEqual(found.length, 1, 'reported');
        assert.strictEqual(found[0].severity, 'warning');
        assert.strictEqual(found[0].guarded, 'consumed-sentinel');
      });
    }
  }

  it('control: sentinel never used still blocks', async () => {
    write('src/a.ts', ['async function f(res) {', '  const data = await res.json().catch(() => null);', '  done();', '}']);
    const found = await scan(tmp);
    assert.strictEqual(found.length, 1);
    assert.strictEqual(found[0].severity, 'error');
  });

  it('control: destructuring the sentinel is still an error', async () => {
    write('src/a.ts', ['async function f(res) {', '  const { a } = await res.json().catch(() => null);', '  if (!a) throw new Error("x");', '}']);
    const found = await scan(tmp);
    assert.strictEqual(found.length, 1);
    assert.strictEqual(found[0].severity, 'error');
  });

  it('control: bare `.catch(() => {})` statement still blocks', async () => {
    write('src/a.ts', ['async function f() {', '  await save().catch(() => {});', '  done();', '}']);
    const found = await scan(tmp);
    assert.strictEqual(found.length, 1);
    assert.strictEqual(found[0].severity, 'error');
  });

  it('control: empty `catch (e) {}` still blocks', async () => {
    write('src/a.ts', ['function f() {', '  try { x(); } catch (e) {}', '}']);
    const found = await scan(tmp);
    assert.strictEqual(found.length, 1);
    assert.strictEqual(found[0].severity, 'error');
  });

  it('control: null passed straight into a sink with no guard still reports', async () => {
    write('src/a.ts', ['async function f(res) {', '  const data = await res.json().catch(() => null);', '  render(data.items);', '}']);
    assert.strictEqual((await scan(tmp)).length, 1);
  });
});

// An adversarial line must not cost super-linear time: `.cancel(` is read with
// indexOf and trims, never a regex that backtracks over the caller's text. Growth
// at 8x the line (12.5 KB -> 100 KB) is the judge, with a hang guard, never milliseconds.
describe('errorSwallow — the stream-cancel read is linear', () => {
  const dirs = [];
  after(() => { for (const d of dirs) removeTempDir(d); });
  const LINES = {
    'whitespace run after a.cancel(': (n) => `a.cancel(${' '.repeat(n)}x`,
    'whitespace run then a bad char': (n) => `a.cancel(${' '.repeat(n)}!)`,
    'identifier run then .cancel(x': (n) => `${'a'.repeat(n)}.cancel(x`,
    'whitespace before the dot': (n) => `a${' '.repeat(n)}.cancel(x`,
    'question marks': (n) => `a${'?'.repeat(n)}.cancel(`,
  };
  for (const [label, make] of Object.entries(LINES)) {
    it(`grows linearly: ${label}`, async () => {
      await assertGrowsLinearly(assert, label, (n) => {
        const tmp = makeTempDir('gt-es-linear-');
        dirs.push(tmp);
        fs.mkdirSync(path.join(tmp, 'src'), { recursive: true });
        fs.writeFileSync(path.join(tmp, 'src/a.ts'), `async function f(a, x) {\n  ${make(n)}).catch(() => {});\n}\n`);
        return () => scan(tmp);
      }, { sizes: [12800, 102400] });
    });
  }
  it('control: a real stream cancel with a reason is still teardown', () => {
    // Positive control for the timing probes: the linear reader still answers.
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-es-linear-'));
    try {
      fs.mkdirSync(path.join(tmp, 'src'), { recursive: true });
      fs.writeFileSync(path.join(tmp, 'src/a.ts'), 'async function f(reader, e) {\n  reader?.cancel( e ).catch(() => undefined);\n  done();\n}\n');
      return scan(tmp).then((found) => {
        assert.strictEqual(found[0].severity, 'warning');
        assert.strictEqual(found[0].guarded, 'cleanup');
      });
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  });
});

// Tallrig triage (main 5d3f8302b): four more shapes whose own evidence shows
// the rejection is observed. Non-blocking (a warning with a reason), never
// dropped; each beside the control that stays at error.
describe('errorSwallow — observed-rejection shapes from the Tallrig triage', () => {
  let tmp;
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-es-observed-')); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  const severityOf = async (lines) => {
    fs.mkdirSync(path.join(tmp, 'src'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'src/a.ts'), lines.join('\n') + '\n');
    const found = await scan(tmp);
    assert.strictEqual(found.length, 1);
    return found[0];
  };

  it('reader.cancel(e).catch(noop) then controller.error(e) is teardown, warning', async () => {
    const f = await severityOf(['async function f(reader, controller, e) {', '  try { await reader.read(); } catch (e) {', '    reader.cancel(e).catch(() => undefined);', '    controller.error(e);', '  }', '}']);
    assert.strictEqual(f.severity, 'warning');
    assert.strictEqual(f.guarded, 'cleanup');
  });
  it('control: order.cancel(e).catch(noop) is not a stream, still error', async () => {
    const f = await severityOf(['async function f(order, e) {', '  order.cancel(e).catch(() => undefined);', '  done();', '}']);
    assert.strictEqual(f.severity, 'error');
  });

  it('p.catch(noop) with p raced later in the function is stored-reference, warning', async () => {
    const f = await severityOf(['async function f(work, deadline) {', '  const run = work();', '  run.catch(() => {});', '  try {', '    return await Promise.race([run, deadline]);', '  } finally { stop(); }', '}']);
    assert.strictEqual(f.severity, 'warning');
    assert.strictEqual(f.guarded, 'stored-reference');
  });
  it('control: p.catch(noop) with p never awaited or raced is still error', async () => {
    const f = await severityOf(['async function f(work) {', '  const run = work();', '  run.catch(() => {});', '  return 1;', '}']);
    assert.strictEqual(f.severity, 'error');
  });

  it('discarded body drain `await res.arrayBuffer().catch(noop)` is a drain, warning', async () => {
    const f = await severityOf(['async function f(res) {', '  await res.arrayBuffer().catch(() => {});', '  return { status: res.status };', '}']);
    assert.strictEqual(f.severity, 'warning');
    assert.strictEqual(f.guarded, 'body-drain');
  });
  it('control: a discarded save().catch(noop) is not a drain, still error', async () => {
    const f = await severityOf(['async function f() {', '  await save().catch(() => {});', '  return 1;', '}']);
    assert.strictEqual(f.severity, 'error');
  });

  it('.catch(() => false) mapped into Promise.all and the verdict read is consumed, warning', async () => {
    const f = await severityOf(['async function f(checks) {', '  const results = await Promise.all(', '    checks.map((c) =>', '      c.run().catch(() => false),', '    ),', '  );', '  return results.every(Boolean);', '}']);
    assert.strictEqual(f.severity, 'warning');
    assert.strictEqual(f.guarded, 'consumed-sentinel');
  });
  it('control: the same map whose results are never read is still error', async () => {
    const f = await severityOf(['async function f(checks) {', '  const results = await Promise.all(', '    checks.map((c) =>', '      c.run().catch(() => false),', '    ),', '  );', '  return 1;', '}']);
    assert.strictEqual(f.severity, 'error');
  });
});

// Handler detection is structural, not a naming convention: a function
// registered on a router, or one whose second parameter is used as a response,
// is a request handler however its parameters are spelled, so its bare
// `return;` on the failed test is a silent 200 and stays reported.
describe('errorSwallow — a request handler is recognised by shape, not by parameter names', () => {
  let tmp;
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-es-shape-')); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  const put = (rel, lines) => {
    fs.mkdirSync(path.join(tmp, 'src'), { recursive: true });
    fs.writeFileSync(path.join(tmp, rel), lines.join('\n') + '\n');
  };

  it('(rq, rs) handler whose body answers with rs.status(...) and bare-returns on the failed test is a warning', async () => {
    put('src/h.js', [
      'async function h(rq, rs) {',
      '  const x = await load().catch(() => null);',
      '  if (!x) { return; }',
      '  rs.status(200).json(x);',
      '}',
    ]);
    const found = await scan(tmp);
    assert.strictEqual(found.length, 1);
    assert.strictEqual(found[0].severity, 'warning');
  });

  it('a callback passed to app.get(path, ...) is a handler whatever its parameters are called', async () => {
    put('src/r.js', [
      "app.get('/a', async (rq, rs) => {",
      '  const x = await load().catch(() => null);',
      '  if (!x) { return; }',
      '  rs.sendStatus(204);',
      '});',
    ]);
    const found = await scan(tmp);
    assert.strictEqual(found.length, 1);
    assert.strictEqual(found[0].severity, 'warning');
  });

  it('a multi-line router.post(path, async (a, b) => {...}) registration is a handler too', async () => {
    put('src/m.js', [
      "router.post('/a',",
      '  async (a, b) => {',
      '    const x = await load().catch(() => null);',
      '    if (!x) { return; }',
      '    b.end();',
      '  });',
    ]);
    const found = await scan(tmp);
    assert.strictEqual(found.length, 1);
    assert.strictEqual(found[0].severity, 'warning');
  });

  it('control: a plain two-parameter function that returns early and never answers a response stays quiet', async () => {
    put('src/p.js', [
      'async function pick(rq, rs) {',
      '  const x = await load().catch(() => null);',
      '  if (!x) { return; }',
      '  return merge(rq, rs, x);',
      '}',
      '',
      'function wire(app) { app.get("/z", pick); }',
      'async function other(a, b) {',
      '  const y = await load().catch(() => null);',
      '  if (!y) { return; }',
      '  return a + b;',
      '}',
    ]);
    assert.deepStrictEqual(await scan(tmp), []);
  });
});
