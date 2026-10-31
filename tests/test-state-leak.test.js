'use strict';
// testStateLeak (flaky-tests rule 7, issue #17804): module-scope mutable state
// shared by two or more test files with nothing resetting it. The fixtures are
// the shape of the Tallrig fault: a registry Map in a source module, mutated by
// its own functions, imported by two test files.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const FlakyTestsModule = require('../src/modules/flaky-tests');
const { makeTempDir } = require('./helpers/tmp-dir');

const REGISTRY = `const handlers = new Map();
function register(k, v) { handlers.set(k, v); }
function lookup(k) { return handlers.get(k); }
module.exports = { register, lookup };
`;
const T1 = (extra = '') => `const { test } = require('node:test');
const r = require('../src/registry');
${extra}
test('a', () => { r.register('a', 1); });
`;

function project(files) {
  const root = makeTempDir('gt-tsl-');
  for (const [rel, body] of Object.entries(files)) {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, body);
  }
  return root;
}

async function leaks(files) {
  const checks = [];
  const result = { addCheck: (name, passed, d = {}) => checks.push({ name, passed, ...d }) };
  await new FlakyTestsModule().run(result, { projectRoot: project(files) });
  return checks.filter((c) => c.name.startsWith('flaky-tests:test-state-leak') && c.passed === false);
}

describe('testStateLeak', () => {
  it('fires: mutated module Map imported by two tests that never reset it', async () => {
    const f = await leaks({ 'src/registry.js': REGISTRY, 'tests/a.test.js': T1(), 'tests/b.test.js': T1() });
    assert.strictEqual(f.length, 1);
    assert.strictEqual(f[0].severity, 'warning');
    assert.strictEqual(f[0].file, 'src/registry.js');
    assert.match(f[0].name, /:handlers$/);
  });

  it('control: a reset function one test calls keeps it quiet', async () => {
    const src = REGISTRY.replace('module.exports = {', 'function resetRegistry() { handlers.clear(); }\nmodule.exports = { resetRegistry,');
    const f = await leaks({
      'src/registry.js': src,
      'tests/a.test.js': T1('const { beforeEach } = require("node:test"); beforeEach(() => r.resetRegistry());'),
      'tests/b.test.js': T1(),
    });
    assert.deepStrictEqual(f, []);
  });

  it('control: a test clearing the exported state itself is quiet', async () => {
    const src = REGISTRY.replace('module.exports = {', 'module.exports = { handlers,');
    const f = await leaks({
      'src/registry.js': src,
      'tests/a.test.js': T1('const { afterEach } = require("node:test"); afterEach(() => r.handlers.clear());'),
      'tests/b.test.js': T1(),
    });
    assert.deepStrictEqual(f, []);
  });

  it('control: only one test file imports the module', async () => {
    assert.deepStrictEqual(await leaks({ 'src/registry.js': REGISTRY, 'tests/a.test.js': T1() }), []);
  });

  it('control: a collection that is only read is not state', async () => {
    const src = `const TABLE = new Map([['a', 1]]);\nconst EMPTY = [];\nfunction get(k) { return TABLE.get(k) || EMPTY.length; }\nmodule.exports = { get };\n`;
    const t = "const r = require('../src/registry');\nr.get('a');\n";
    assert.deepStrictEqual(await leaks({ 'src/registry.js': src, 'tests/a.test.js': t, 'tests/b.test.js': t }), []);
  });

  it('control: state declared inside a function is per call', async () => {
    const src = `function make() { const m = new Map(); m.set('a', 1); return m; }\nmodule.exports = { make };\n`;
    const t = "const r = require('../src/registry');\nr.make();\n";
    assert.deepStrictEqual(await leaks({ 'src/registry.js': src, 'tests/a.test.js': t, 'tests/b.test.js': t }), []);
  });

  it('control: a lookup table filled once at load time is a constant', async () => {
    const src = "const BY_KEY = {};\nfor (const k of ['a', 'b']) {\n  BY_KEY[k] = k.toUpperCase();\n}\nfunction get(k) { return BY_KEY[k]; }\nmodule.exports = { get };\n";
    const t = "const r = require('../src/registry');\nr.get('a');\n";
    assert.deepStrictEqual(await leaks({ 'src/registry.js': src, 'tests/a.test.js': t, 'tests/b.test.js': t }), []);
  });
});
