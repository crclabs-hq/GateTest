'use strict';

// integrationTests and e2e run the scanned project's own test command. They used
// to run it with the scanner's whole environment (no `env` option), so the
// scanner's GATETEST_* variables and git repo locators leaked into a stranger's
// code. unitTests uses customerSuiteEnv(); these two now use the same one
// definition (src/core/suite-env.js). Control pair: the variable that must go,
// and PATH plus the documented pass-through identity variable that must stay.

const { test, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { makeTempDir } = require('./helpers/tmp-dir');

const IntegrationTestsModule = require('../src/modules/integration-tests');
const E2eModule = require('../src/modules/e2e');

const DUMP = `node -e "require('fs').writeFileSync('env-dump.json', JSON.stringify(process.env))"`;

function project(scripts) {
  const dir = makeTempDir('gt-nc-env-');
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'fx', version: '1.0.0', scripts }));
  fs.mkdirSync(path.join(dir, 'node_modules'));
  return dir;
}
const dumped = (dir) => JSON.parse(fs.readFileSync(path.join(dir, 'env-dump.json'), 'utf8'));

const SET = {
  GATETEST_NC_SENTINEL: 'leak-me',
  GATETEST_REPORT_DIR: '/scanner/reports',
  GIT_DIR: '/scanner/.git',
  GIT_AUTHOR_NAME: 'ci-identity',
};
const saved = {};
for (const k of Object.keys(SET)) saved[k] = process.env[k];
afterEach(() => {
  for (const k of Object.keys(SET)) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
});

function assertScrubbed(env) {
  assert.equal(env.GATETEST_NC_SENTINEL, undefined, 'the scanner\'s GATETEST_* variable must not reach the project\'s command');
  assert.equal(env.GATETEST_REPORT_DIR, undefined);
  assert.equal(env.GIT_DIR, undefined, 'a repo-locating git variable must not reach the project\'s command');
  assert.ok(env.PATH, 'PATH is kept');
  assert.equal(env.GIT_AUTHOR_NAME, 'ci-identity', 'the documented pass-through identity variable is kept');
}

test('integrationTests: the project test command does not inherit the scanner\'s variables', async () => {
  Object.assign(process.env, SET);
  const dir = project({ 'test:integration': DUMP });
  const result = { checks: [], addCheck(n, p, m) { this.checks.push({ n, p, ...(m || {}) }); } };
  const m = new IntegrationTestsModule();
  await m._runTests(dir, { testDir: null, testFiles: [] }, result, {});
  assert.ok(result.checks.some((c) => c.n === 'integration-tests:run' && c.p === true), JSON.stringify(result.checks));
  assertScrubbed(dumped(dir));
});

test('e2e: the project test command does not inherit the scanner\'s variables', async () => {
  Object.assign(process.env, SET);
  const dir = project({ 'test:e2e': DUMP });
  const result = { checks: [], addCheck(n, p, m) { this.checks.push({ n, p, ...(m || {}) }); } };
  await new E2eModule().run(result, { projectRoot: dir });
  assert.ok(result.checks.some((c) => c.n === 'e2e:run' && c.p === true), JSON.stringify(result.checks));
  assertScrubbed(dumped(dir));
});

test('control: the dump itself sees the sentinel when nothing scrubs (the probe can fail)', () => {
  Object.assign(process.env, SET);
  const dir = project({});
  new E2eModule()._exec(DUMP, { cwd: dir }); // no env option: the old behaviour
  assert.equal(dumped(dir).GATETEST_NC_SENTINEL, 'leak-me');
});
