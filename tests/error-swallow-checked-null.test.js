const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const os = require('os');

const ErrorSwallowModule = require('../src/modules/error-swallow');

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
// `await res.json().catch(() => null)` whose null IS tested and drives an
// error state. The mechanism: the binding's FIRST reference after the catch is
// a test of it, inside the same function. Each quiet shape has a control beside
// it that must keep firing: the binding never tested, tested only in another
// function, or used unguarded before any test.
describe('errorSwallow — a sentinel the same function tests is quiet (issue #25404)', () => {
  let tmp;
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-es-checked-')); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  const write = (rel, lines) => {
    const full = path.join(tmp, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, lines.join('\n') + '\n');
  };

  const QUIET = {
    'if (!data) set error and return': ['async function f(res) {', '  const data = await res.json().catch(() => null);', '  if (!data) { setError("bad"); return; }', '  use(data);', '}'],
    'if (data === null) throw': ['async function f(res) {', '  const data = await res.json().catch(() => null);', '  if (data === null) throw new Error("bad");', '  use(data);', '}'],
    '.catch(() => undefined) then if (!x)': ['async function f(res) {', '  const x = await res.json().catch(() => undefined);', '  if (!x) { setError("bad"); return; }', '}'],
    '?? fallback then a check': ['async function f(res) {', '  const data = (await res.json().catch(() => null)) ?? {};', '  if (!data.ok) throw new Error("x");', '}'],
    '|| fallback then a check': ['async function f(res) {', '  const data = (await res.json().catch(() => null)) || {};', '  if (!data.ok) throw new Error("x");', '}'],
    'res.ok || !data guard': ['async function f(res) {', '  const data = await res.json().catch(() => null);', '  if (!res.ok || !data) {', '    setError(data?.message ?? "bad");', '    return;', '  }', '}'],
    'null-aware first read data?.error': ['async function f(res) {', '  const data: Foo | null = await res.json().catch(() => null);', '  if (!res.ok) { setError(data?.error || "x"); return; }', '}'],
    'ternary on the binding': ['async function f(res) {', '  const data = await res.json().catch(() => null);', '  setState(data ? "ok" : "err");', '}'],
    'multi-line chain': ['async function f(res) {', '  const data = await res', '    .json()', '    .catch(() => null);', '  if (data == null) return setError("x");', '}'],
  };

  for (const ext of ['ts', 'tsx', 'jsx']) {
    for (const [label, lines] of Object.entries(QUIET)) {
      it(`quiet (.${ext}): ${label}`, async () => {
        write(`src/a.${ext}`, lines);
        const found = await scan(tmp);
        assert.deepStrictEqual(found.map((c) => c.name), [], 'a tested sentinel reports nothing');
      });
    }
  }

  it('control: sentinel never used still blocks', async () => {
    write('src/a.ts', ['async function f(res) {', '  const data = await res.json().catch(() => null);', '  done();', '}']);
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
    const found = await scan(tmp);
    assert.strictEqual(found.length, 1, 'an unguarded read is not a test of the value');
  });

  it('control: a use before the test keeps the finding (the test is not the first reference)', async () => {
    write('src/a.ts', ['async function f(res) {', '  const data = await res.json().catch(() => null);', '  render(data.items);', '  if (!data) return;', '}']);
    assert.strictEqual((await scan(tmp)).length, 1);
  });

  it('control: a test in ANOTHER function does not count', async () => {
    write('src/a.ts', [
      'async function a(res) {',
      '  const data = await res.json().catch(() => null);',
      '  done();',
      '}',
      'function b(data) {',
      '  if (!data) return;',
      '}',
    ]);
    // Not quiet: the older read guard still reports it (as a warning).
    assert.strictEqual((await scan(tmp)).length, 1);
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

// Gluecron shapes (2026-10-02) whose binding's first reference tests it: they
// were pinned as consumed-sentinel warnings in error-swallow-consumed-sentinel
// and are quiet now. The fixtures are unchanged.
describe('errorSwallow — Gluecron shapes whose first read tests the sentinel are quiet', () => {
  let tmp;
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-es-gluecron-')); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  const SHAPES = [
    ['optional chain', ['  const body = await c.req.formData().catch(() => null);', '  const rawName = (body?.get("branchName"))?.trim();', '  return rawName;']],
    ['ternary', ['  const refWrite = await newestRefWriteAt(u, r).catch(() => null);', '  const at = Math.max(0, refWrite ? refWrite.getTime() : 0);', '  return at;']],
    ['right side of ||', ['  const viewerIsAdmin = await isSiteAdmin(id).catch(() => false);', '  const show = config.precisionPublic || viewerIsAdmin;', '  return show;']],
    ['multi-line call then if', ['  const headTip = await resolveRef(', '    o,', '    `refs/heads/${r}`', '  ).catch(() => null);', '  if (!headTip) return 0;', '  return headTip;']],
    ['continued chain', ['  const aiPaused = await getFlag(FLAG)', '    .then((v) => v === "1")', '    .catch(() => false);', '  return aiPaused || off;']],
  ];
  for (const [shape, body] of SHAPES) {
    it(`quiet: ${shape}`, async () => {
      fs.mkdirSync(path.join(tmp, 'src'), { recursive: true });
      fs.writeFileSync(path.join(tmp, 'src/g.ts'), ['export async function h(c, u, r, o, id, config, url, list, n, calc) {', ...body, '}'].join('\n') + '\n');
      assert.deepStrictEqual((await scan(tmp)).map((c) => c.name), []);
    });
  }
});
