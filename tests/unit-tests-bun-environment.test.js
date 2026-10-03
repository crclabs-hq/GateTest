// unitTests — ENV 1 from the Gluecron scan (2026-10-03 triage): `npm test` is a
// bare `bun test --timeout 30000`; 291 of 7208 tests failed, ~270 of them
// cross-file mock pollution (`db.insert(...).returning is not a function`,
// because `mock.module()` is process-global in bun) and the rest sandbox
// symptoms (`posix_spawn 'git'` ENOENT, 401 `invalid x-api-key`). The module
// reported a blocking "Unit tests failed" with `failures: []` — bun's output
// was never parsed. Doctrine §1: that is "not checked".
//
// Control pair: a real TAP `not ok 1 - adds` still blocks; a bun run whose
// failures are real assertions (no environment signature) still blocks, with
// `failures` parsed and non-empty.
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const UnitTestsModule = require('../src/modules/unit-tests');

function makeResult() {
  return { checks: [], addCheck(name, passed, details = {}) { this.checks.push({ name, passed, ...details }); } };
}

// The shape of Gluecron's real failure blocks (see the triage's bun output).
function pollutionFailure(file, n) {
  return [
    `${file}:`,
    '128 |           username,',
    '129 |           email: `${username}@test.local`,',
    '132 |         })',
    '133 |         .returning();',
    '               ^',
    'TypeError: db.insert(users).values({',
    '      username,',
    '      passwordHash: "x"',
    "    }).returning is not a function. (In 'db.insert(users).values({",
    '      username,',
    "    }).returning()', 'db.insert(users).values({",
    "    }).returning' is undefined)",
    `      at <anonymous> (/work/${file}:133:10)`,
    `(fail) suite ${n} > case ${n} [1.33ms]`,
  ].join('\n');
}

function sandboxNoiseThenAssertion(file, n) {
  return [
    `${file}:`,
    '[merge] ancestry check could not run: ENOENT: no such file or directory, posix_spawn \'git\'',
    '  7 |   expect(res.status).toBe(200);',
    '                          ^',
    'error: expect(received).toBe(expected)',
    '',
    'Expected: 200',
    'Received: 404',
    `      at <anonymous> (/work/${file}:7:27)`,
    `(fail) web routes > page ${n} [6.55ms]`,
  ].join('\n');
}

function realAssertion(file, n) {
  return [
    `${file}:`,
    '  7 |   expect(add(1, 2)).toBe(3);',
    '                         ^',
    'error: expect(received).toBe(expected)',
    '',
    'Expected: 3',
    'Received: 2',
    `      at <anonymous> (/work/${file}:7:24)`,
    `(fail) math > adds ${n} [0.40ms]`,
  ].join('\n');
}

const PASS = (n) => `(pass) other > ok ${n} [0.10ms]`;
const SUMMARY = (pass, fail) => `\n ${pass} pass\n ${fail} fail\nRan ${pass + fail} tests across 3 files. [1.00s]`;

function bunOutput(...parts) { return ['bun test v1.3.11 (af24e281)', '', ...parts].join('\n') + '\n'; }

async function runWith(output, { mockers = 0 } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-ut-bun-'));
  try {
    fs.writeFileSync(path.join(root, 'bun-out.txt'), output);
    fs.writeFileSync(path.join(root, 'emit.js'), "process.stdout.write(require('fs').readFileSync(__dirname + '/bun-out.txt', 'utf8')); process.exit(1);\n");
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'x', scripts: { test: 'node emit.js' } }));
    for (let i = 0; i < mockers; i++) {
      fs.mkdirSync(path.join(root, 'src/__tests__'), { recursive: true });
      fs.writeFileSync(path.join(root, `src/__tests__/m${i}.test.ts`), 'mock.module("../db", () => ({ db: {} }));\n');
    }
    const result = makeResult();
    await new UnitTestsModule().run(result, { projectRoot: root, getModuleConfig() { return {}; } });
    return result.checks;
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

describe('UnitTestsModule — bun runs that are the environment failing are "not checked" (Gluecron ENV 1)', () => {
  it('NEGATIVE: cross-file mock pollution across many files → warning "not checked", never a block', async () => {
    const parts = [];
    for (let i = 0; i < 6; i++) parts.push(pollutionFailure(`src/__tests__/p${i}.test.ts`, i));
    // downstream cascade: assertion failures that carry no signature of their own
    parts.push(realAssertion('src/__tests__/cascade.test.ts', 1));
    parts.push(PASS(1), SUMMARY(40, 7));
    const checks = await runWith(bunOutput(...parts), { mockers: 2 });
    assert.strictEqual(checks.find((c) => c.name === 'unit-tests:run'), undefined, JSON.stringify(checks.map((c) => c.name)));
    const nc = checks.find((c) => c.name === 'unit-tests:environment-not-checked');
    assert.ok(nc, JSON.stringify(checks.map((c) => c.name)));
    assert.strictEqual(nc.passed, false);
    assert.strictEqual(nc.severity, 'warning');
    assert.match(nc.message, /6 cross-file mock-pollution failures in 6 files/);
    assert.match(nc.message, /cannot be attributed to the code/);
    assert.match(nc.message, /not checked$/);
    assert.ok(nc.details.failures.length === 7, 'failures are parsed, not []');
  });

  it('NEGATIVE: sandbox symptoms (posix_spawn git ENOENT before a 404 assertion; 401 invalid x-api-key) → not checked', async () => {
    const checks = await runWith(bunOutput(
      sandboxNoiseThenAssertion('src/__tests__/web-routes.test.ts', 1),
      sandboxNoiseThenAssertion('src/__tests__/web-routes.test.ts', 2),
      [
        'src/__tests__/mcp.test.ts:',
        '37 |         const type = error?.[\'error\']?.[\'type\'];',
        '                        ^',
        'error: 401 {"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"},"request_id":"req_1"}',
        '(fail) mcp > explains [3.00ms]',
      ].join('\n'),
      SUMMARY(100, 3),
    ));
    assert.strictEqual(checks.find((c) => c.name === 'unit-tests:run'), undefined);
    const nc = checks.find((c) => c.name === 'unit-tests:environment-not-checked');
    assert.ok(nc, JSON.stringify(checks.map((c) => c.name)));
    assert.match(nc.message, /sandbox failure/);
  });

  it('CONTROL: a real TAP `not ok 1 - adds` still blocks, not reclassified', async () => {
    const checks = await runWith('TAP version 13\nnot ok 1 - adds\n');
    const run = checks.find((c) => c.name === 'unit-tests:run');
    assert.ok(run && run.passed === false && run.severity === 'error', JSON.stringify(checks.map((c) => c.name)));
    assert.strictEqual(checks.find((c) => c.name === 'unit-tests:environment-not-checked'), undefined);
  });

  it('CONTROL: a bun run of REAL assertion failures still blocks, and `failures` is parsed (not [])', async () => {
    const checks = await runWith(bunOutput(PASS(1), realAssertion('src/__tests__/math.test.ts', 1), realAssertion('src/__tests__/math2.test.ts', 2), SUMMARY(1, 2)));
    const run = checks.find((c) => c.name === 'unit-tests:run');
    assert.ok(run && run.passed === false && run.severity === 'error', JSON.stringify(checks.map((c) => c.name)));
    assert.strictEqual(checks.find((c) => c.name === 'unit-tests:environment-not-checked'), undefined);
    assert.strictEqual(run.details.failures.length, 2);
    const first = run.details.failures[0];
    assert.deepStrictEqual(
      { name: first.name, line: first.line, expected: first.expected, actual: first.actual },
      { name: 'math > adds 1', line: 7, expected: '3', actual: '2' },
    );
    assert.match(first.file, /src\/__tests__\/math\.test\.ts$/);
    assert.match(run.message, /^Unit test failed: math > adds 1/);
  });

  it('CONTROL: `db.x is not a function` in ONE file, with no shared mock.module() in the project, still blocks', async () => {
    const checks = await runWith(bunOutput(pollutionFailure('src/__tests__/only.test.ts', 1), SUMMARY(10, 1)), { mockers: 0 });
    const run = checks.find((c) => c.name === 'unit-tests:run');
    assert.ok(run && run.passed === false && run.severity === 'error', JSON.stringify(checks.map((c) => c.name)));
  });

  it('CONTROL: pollution in many files but NO project mock.module() (a real regression) still blocks', async () => {
    const parts = [];
    for (let i = 0; i < 6; i++) parts.push(pollutionFailure(`src/__tests__/q${i}.test.ts`, i));
    parts.push(SUMMARY(40, 6));
    const checks = await runWith(bunOutput(...parts), { mockers: 1 });
    const run = checks.find((c) => c.name === 'unit-tests:run');
    assert.ok(run && run.passed === false && run.severity === 'error', JSON.stringify(checks.map((c) => c.name)));
  });

  it('CONTROL: a PASSING test that prints a 401 `invalid x-api-key` does not hide real failures elsewhere in the run', async () => {
    const checks = await runWith(bunOutput(
      'src/__tests__/auth.test.ts:',
      'error: 401 {"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"}}',
      '(pass) auth > maps a 401 to a sign-in prompt [0.20ms]',
      realAssertion('src/__tests__/math.test.ts', 1),
      SUMMARY(1, 1),
    ));
    const run = checks.find((c) => c.name === 'unit-tests:run');
    assert.ok(run && run.passed === false && run.severity === 'error', JSON.stringify(checks.map((c) => c.name)));
    assert.strictEqual(checks.find((c) => c.name === 'unit-tests:environment-not-checked'), undefined);
  });
});
