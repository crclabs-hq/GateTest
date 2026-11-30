// Failure class from CI, 2026-11-23: a wall-clock budget asserted in a test
// flakes on a loaded runner. The rule (flaky-tests:real-clock, tight ceiling)
// already exists; this file pins the quiet half of its control pair and the
// brief's spellings (the firing half is in tests/flaky-tests.test.js).
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { makeTempDir } = require('./helpers/tmp-dir');

const FlakyTestsModule = require('../src/modules/flaky-tests');

async function scan(files) {
  const root = makeTempDir('gt-wallclock-');
  for (const [rel, body] of Object.entries(files)) {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, body);
  }
  const checks = [];
  await new FlakyTestsModule().run({ addCheck: (name, passed, d = {}) => checks.push({ name, passed, ...d }) }, { projectRoot: root });
  return checks.filter((c) => c.name.startsWith('flaky-tests:real-clock:'));
}

describe('flaky-tests real-clock: tight wall-clock budget control pair', () => {
  it('FIRES on a wall-clock elapsed budget in a test file, assert and expect spellings', async () => {
    const hits = await scan({
      'tests/a.test.js': [
        'it("a", () => {',
        '  const t = Date.now();',
        '  work();',
        '  assert.ok(Date.now() - t < 1000);',
        '  const p = performance.now();',
        '  work();',
        '  expect(performance.now() - p).toBeLessThan(500);',
        '});',
        '',
      ].join('\n'),
    });
    const lines = hits.map((h) => h.line);
    assert.ok(lines.includes(4) && lines.includes(7), lines.join(', '));
    assert.ok(hits.every((h) => h.severity === 'warning'));
  });

  it('QUIET on CPU time, a timeout option, a logged elapsed time, and a non-test file', async () => {
    const hits = await scan({
      'tests/b.test.js': [
        'it("cpu", () => {',
        '  const s = process.cpuUsage();',
        '  work();',
        '  const u = process.cpuUsage(s);',
        '  assert.ok(u.user < 1000);',
        '});',
        'it("option", async () => {',
        '  await run({ timeout: 1000 });',
        '});',
        'it("logged", () => {',
        '  const t = Date.now();',
        '  work();',
        '  console.log(`took ${Date.now() - t}ms`);',
        '  assert.ok(true);',
        '});',
        '',
      ].join('\n'),
      'src/bench.js': 'const t = Date.now();\nwork();\nassert.ok(Date.now() - t < 1000);\n',
    });
    assert.deepStrictEqual(hits.map((h) => h.name), []);
  });
});
