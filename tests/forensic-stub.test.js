const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { makeTempDir } = require('./helpers/tmp-dir');

const ForensicStubModule = require('../src/modules/forensic-stub');

function makeResult() {
  return {
    checks: [],
    addCheck(name, passed, details = {}) { this.checks.push({ name, passed, ...details }); },
  };
}

async function run(projectRoot) {
  const result = makeResult();
  await new ForensicStubModule().run(result, { projectRoot });
  return result;
}

function write(root, rel, content) {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
}

/** Findings of one rule for a single file's content. */
async function rule(tmp, id, rel, content) {
  write(tmp, rel, content);
  const r = await run(tmp);
  return r.checks.filter((c) => c.name.startsWith(`forensicStub:${id}:${rel}:`));
}

let tmp;
beforeEach(() => { tmp = makeTempDir('gt-fstub-'); });
afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

describe('forensicStub - mock-fallback', () => {
  it('fires: missing env guard returns a mock-named value', async () => {
    const f = await rule(tmp, 'mock-fallback', 'src/pay.js', [
      'export async function charge(amount) {',
      '  if (!process.env.STRIPE_KEY) {',
      '    return { id: "mock_charge_1", amount };',
      '  }',
      '  return stripe.charges.create({ amount });',
      '}', ''].join('\n'));
    assert.strictEqual(f.length, 1);
    assert.strictEqual(f[0].severity, 'error');
    assert.strictEqual(f[0].line, 2);
  });
  it('fires: credential guard answers success: true with no work', async () => {
    const f = await rule(tmp, 'mock-fallback', 'src/mail.js', [
      'function send(apiKey, msg) {',
      '  if (!apiKey) return { success: true };',
      '  return client.send(msg);',
      '}', ''].join('\n'));
    assert.strictEqual(f.length, 1);
  });
  it('fires: env value falls back to a fake', async () => {
    const f = await rule(tmp, 'mock-fallback', 'src/cfg.js', 'const key = process.env.API_KEY ?? "fake-key";\n');
    assert.strictEqual(f.length, 1);
  });
  it('quiet: the same guard throws', async () => {
    const f = await rule(tmp, 'mock-fallback', 'src/pay.js', [
      'function charge() {',
      '  if (!process.env.STRIPE_KEY) {',
      '    throw new Error("STRIPE_KEY missing; not a mock");',
      '  }',
      '}', ''].join('\n'));
    assert.strictEqual(f.length, 0);
  });
  it('quiet: the same guard answers an error status', async () => {
    const f = await rule(tmp, 'mock-fallback', 'src/a.js', [
      'function h() {',
      '  if (!apiKey) return Response.json({ error: "no key", simulated: false }, { status: 503 });',
      '}', ''].join('\n'));
    assert.strictEqual(f.length, 0);
  });
  it('quiet: the same guard returns null / false', async () => {
    const f = await rule(tmp, 'mock-fallback', 'src/a.js', [
      'function a(token) { if (!token) return null; }',
      'function b(token) { if (!token) { return false; } }', ''].join('\n'));
    assert.strictEqual(f.length, 0);
  });
  it('quiet: `mockingbird` and `stubborn` are not mock / stub (segments, not substrings)', async () => {
    const f = await rule(tmp, 'mock-fallback', 'src/a.js', [
      'function a(apiKey) { if (!apiKey) return { bird: "mockingbird", trait: "stubborn" }; }',
      'const k = process.env.K ?? "stubborn";', ''].join('\n'));
    assert.strictEqual(f.length, 0);
  });
  it('quiet: a test file may mock', async () => {
    const f = await rule(tmp, 'mock-fallback', 'tests/a.test.js', 'if (!process.env.K) { module.exports = { mock: true }; }\n');
    assert.strictEqual(f.length, 0);
  });
});

describe('forensicStub - hollow-route', () => {
  it('fires: app-router handler returns a hardcoded literal with no work', async () => {
    const f = await rule(tmp, 'hollow-route', 'app/api/orders/route.ts',
      'export async function POST() {\n  return Response.json({ ok: true });\n}\n');
    assert.strictEqual(f.length, 1);
  });
  it('fires: express handler with TODO', async () => {
    const f = await rule(tmp, 'hollow-route', 'src/server.js',
      'app.post("/refund", async (req, res) => {\n  // TODO: really refund\n  await db.log(req.body);\n  res.json({ done: true });\n});\n');
    assert.strictEqual(f.length, 1);
  });
  it('fires: handler that fakes latency with a timer', async () => {
    const f = await rule(tmp, 'hollow-route', 'app/api/scan/route.ts',
      'export async function POST() {\n  await new Promise((r) => setTimeout(r, 2000));\n  return Response.json({ status: "pending" });\n}\n');
    assert.strictEqual(f.length, 1);
  });
  it('quiet: handler awaits a db call, then returns ok: true', async () => {
    const f = await rule(tmp, 'hollow-route', 'app/api/fixes/route.ts',
      'export async function POST(req) {\n  const row = await db.insert(await req.json());\n  return Response.json({ ok: true, id: row.id });\n}\n');
    assert.strictEqual(f.length, 0);
  });
  it('quiet: an honest 405 hint and a health route', async () => {
    const a = await rule(tmp, 'hollow-route', 'app/api/x/route.ts',
      'export async function GET() {\n  return Response.json({ ok: false, hint: "use POST" }, { status: 405 });\n}\n');
    const b = await rule(tmp, 'hollow-route', 'app/api/health/route.ts',
      'export async function GET() {\n  return Response.json({ ok: true });\n}\n');
    assert.strictEqual(a.length + b.length, 0);
  });
  it('quiet: a handler whose leading comment calls it a health shim', async () => {
    const f = await rule(tmp, 'hollow-route', 'app/api/hook/route.ts',
      '// GET health shim: lets ops confirm the hook is live.\nexport async function GET() {\n  return Response.json({ status: "ok" });\n}\n');
    assert.strictEqual(f.length, 0);
  });
});

describe('forensicStub - dead-ui-wire', () => {
  const fire = [
    ['empty arrow', '<button onClick={() => {}}>Go</button>'],
    ['null arrow', '<button onClick={() => null}>Go</button>'],
    ['local noop', 'const noop = () => {};\nconst B = () => <button onClick={noop}>Go</button>;'],
    ['console.log', '<button onClick={() => console.log("clicked")}>Go</button>'],
    ['onSubmit empty', '<form onSubmit={() => {}}></form>'],
  ];
  for (const [name, body] of fire) {
    it(`fires: ${name}`, async () => {
      const f = await rule(tmp, 'dead-ui-wire', 'src/C.tsx', `${body}\n`);
      assert.strictEqual(f.length, 1);
    });
  }
  it('quiet: real handlers', async () => {
    const f = await rule(tmp, 'dead-ui-wire', 'src/C.tsx', [
      '<button onClick={() => setOpen(true)}>Go</button>',
      '<form onSubmit={handleSubmit}></form>',
      '<button onClick={() => { console.log("x"); save(); }}>Go</button>', ''].join('\n'));
    assert.strictEqual(f.length, 0);
  });
  it('quiet: href="#" is the links module\'s', async () => {
    const f = await rule(tmp, 'dead-ui-wire', 'src/C.tsx', '<a href="#">x</a>\n');
    assert.strictEqual(f.length, 0);
  });
});

describe('forensicStub - drift-bypass', () => {
  it('fires (error): .only in a test file', async () => {
    const f = await rule(tmp, 'drift-bypass', 'tests/a.test.js', 'describe.only("x", () => { it("y", () => {}); });\n');
    assert.strictEqual(f.length, 1);
    assert.strictEqual(f[0].severity, 'error');
  });
  it('quiet: .only inside a string, and no focus', async () => {
    const f = await rule(tmp, 'drift-bypass', 'tests/a.test.js', 'const s = "describe.only(";\nit("y", () => {});\n');
    assert.strictEqual(f.length, 0);
  });
  it('warns: a skipped test with a title; quiet: a runtime test.skip(cond, reason)', async () => {
    const f = await rule(tmp, 'drift-bypass', 'tests/a.test.js',
      'it.skip("later", () => {});\ntest("b", () => { test.skip(process.platform === "win32", "posix only"); });\n');
    assert.strictEqual(f.length, 1);
    assert.strictEqual(f[0].severity, 'warning');
  });
  it('fires: a CI script subtracts a known-failures list to pass', async () => {
    const f = await rule(tmp, 'drift-bypass', 'scripts/gate.sh',
      '#!/bin/sh\nnpm test 2>&1 | grep FAIL | sort > failing.txt\ncomm -13 known-failures.txt failing.txt > new.txt\n[ -s new.txt ] && exit 1\nexit 0\n');
    assert.strictEqual(f.length, 1);
  });
  it('fires: a workflow and a package.json script do the same', async () => {
    const a = await rule(tmp, 'drift-bypass', '.gluecron/workflows/ci.yml',
      'steps:\n  - run: diff baseline-failures.txt current.txt\n');
    assert.strictEqual(a.length, 1);
    const b = await rule(tmp, 'drift-bypass', 'package.json',
      JSON.stringify({ scripts: { gate: 'node run.js | grep -vFf known_failures.txt' } }));
    assert.strictEqual(b.length, 1);
  });
  it('quiet: the words in a comment, or no subtraction', async () => {
    const a = await rule(tmp, 'drift-bypass', 'scripts/a.sh', '# we removed the known-failures list; diff is fine\necho ok\n');
    const b = await rule(tmp, 'drift-bypass', 'scripts/b.sh', 'echo "known-failures: none"\n');
    assert.strictEqual(a.length + b.length, 0);
  });
});

describe('forensicStub - scope and marker', () => {
  it('honours // forensic-ok on the line above', async () => {
    const f = await rule(tmp, 'dead-ui-wire', 'src/C.tsx', '// forensic-ok placeholder demo\n<button onClick={() => {}}>Go</button>\n');
    assert.strictEqual(f.length, 0);
  });
  it('production rules do not read tests', async () => {
    const f = await rule(tmp, 'dead-ui-wire', 'src/C.test.tsx', '<button onClick={() => {}}>Go</button>\n');
    assert.strictEqual(f.length, 0);
  });
  it('always reports its not-checked scope in the summary', async () => {
    write(tmp, 'src/a.js', 'module.exports = 1;\n');
    const r = await run(tmp);
    const s = r.checks.find((c) => c.name === 'forensicStub:summary');
    assert.ok(/Not checked/.test(s.message));
  });
});

describe('forensicStub - registry', () => {
  it('is registered and in standard, full and nuclear but not quick', () => {
    const { DEFAULT_CONFIG } = require('../src/core/config');
    const suites = DEFAULT_CONFIG.suites;
    for (const s of ['standard', 'full', 'nuclear']) assert.ok(suites[s].includes('forensicStub'), s);
    assert.ok(!suites.quick.includes('forensicStub'));
  });
});
