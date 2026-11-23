'use strict';

// Defect 2026-11-21 (Nyilo merge-gate run 264): GateTest's own half-written
// report (`gatetest --json > gatetest-full.json`) was scanned as repo source
// and blocked the gate with a JSON syntax error. The one definition of "files
// a module sees" (BaseModule._collectFiles) now skips GateTest's own output
// (src/core/report-paths.js `isGateTestOutputFile`). Control pair: a file of
// ANY OTHER name that is equally truncated is still a real syntax error.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { makeTempDir } = require('./helpers/tmp-dir');
const { TestResult } = require('../src/core/runner');
const { GateTestConfig } = require('../src/core/config');
const { isGateTestOutputFile } = require('../src/core/report-paths');
const SyntaxModule = require('../src/modules/syntax');

const TRUNCATED = '{"modules":[{"name":"syntax","checks":[';

function repo(files) {
  const dir = makeTempDir('gt-own-report-');
  for (const [rel, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), body);
  }
  return dir;
}

async function jsonFindings(dir) {
  const result = new TestResult('syntax');
  await new SyntaxModule().run(result, new GateTestConfig(dir));
  return result.checks.filter((c) => c.passed === false).map((c) => c.file);
}

test('a truncated gatetest-full.json at the repo root is not reported', async () => {
  const dir = repo({ 'package.json': '{"name":"x"}', 'gatetest-full.json': TRUNCATED });
  assert.deepEqual(await jsonFindings(dir), []);
});

test('every real report name at the root is skipped', async () => {
  for (const name of ['gatetest-report-latest.json', 'gatetest-results.sarif', 'gatetest-report.json', 'gatetest-quick.json', 'gatetest-nuclear.json', 'gatetest-no-slop.json']) {
    const dir = repo({ [name]: TRUNCATED });
    assert.equal(isGateTestOutputFile(dir, path.join(dir, name)), true, name);
  }
});

test('control: a truncated config.json or data.json still fires a syntax error', async () => {
  const dir = repo({ 'config.json': TRUNCATED, 'data.json': TRUNCATED, 'gatetest-full.json': TRUNCATED });
  assert.deepEqual((await jsonFindings(dir)).sort(), ['config.json', 'data.json']);
});

test('control: the name is matched whole and at the root, not as a substring or in a subdirectory', async () => {
  const dir = repo({
    'my-gatetest-full.json': TRUNCATED,
    'gatetest-patch-floors.json': TRUNCATED,
    'sub/gatetest-full.json': TRUNCATED,
  });
  assert.deepEqual((await jsonFindings(dir)).sort(), ['gatetest-patch-floors.json', 'my-gatetest-full.json', 'sub/gatetest-full.json']);
});

test('a configured reporting.outputDir (and GATETEST_REPORT_DIR) subdirectory is skipped; its siblings are not', async () => {
  const dir = repo({
    '.gatetest.json': JSON.stringify({ reporting: { outputDir: 'out-reports' } }),
    'out-reports/anything.json': TRUNCATED,
    'other/anything.json': TRUNCATED,
  });
  assert.deepEqual(await jsonFindings(dir), ['other/anything.json']);
  const prev = process.env.GATETEST_REPORT_DIR;
  process.env.GATETEST_REPORT_DIR = 'env-reports';
  try {
    const d2 = repo({ 'env-reports/x.json': TRUNCATED, 'y.json': TRUNCATED });
    assert.deepEqual(await jsonFindings(d2), ['y.json']);
  } finally {
    if (prev === undefined) delete process.env.GATETEST_REPORT_DIR; else process.env.GATETEST_REPORT_DIR = prev;
  }
});

test('a report dir of "." never hides the whole repository', async () => {
  const dir = repo({ '.gatetest.json': JSON.stringify({ reporting: { outputDir: '.' } }), 'data.json': TRUNCATED });
  assert.deepEqual(await jsonFindings(dir), ['data.json']);
});

test('the suite words in report-paths are exactly the engine\'s suite names', () => {
  const { DEFAULT_CONFIG } = require('../src/core/config');
  const dir = makeTempDir('gt-own-report-suites-');
  for (const suite of Object.keys(DEFAULT_CONFIG.suites)) {
    assert.equal(isGateTestOutputFile(dir, path.join(dir, `gatetest-${suite}.json`)), true, suite);
  }
});
