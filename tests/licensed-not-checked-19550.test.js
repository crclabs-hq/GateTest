'use strict';
/**
 * Gluecron #19550: an unentitled licensed module (noSlop, ADR-011) must never
 * read as a pass. Measured before the fix, on a deliberately sloppy file with
 * no key: MCP run_module "PASSED", CLI --module "GATE: PASSED" exit 0.
 * Every surface now says NOT CHECKED; the control pair is the same fixture
 * with the entitlement, which finds the slop.
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { makeTempDir } = require('./helpers/tmp-dir');
const { GateTest } = require('../src/index');
const { scanExitCode } = require('../src/core/json-output');
const { NOT_CHECKED_EXIT_CODE } = require('../src/core/report-schema');
const { FIRST_PARTY_OWNER } = require('../src/core/admin-override');
const FP = require('../src/core/licensed-modules');
const lm = require('../src/core/licensed-modules');

const SLOPPY = [
  '// TODO: fix',
  'export default () => <div><h1>Unlock Your Potential with Seamless Solutions</h1>',
  '<p>Lorem ipsum dolor sit amet</p><button onClick={() => {}}>Go</button>',
  '<a href="#">Instagram</a><img src="https://via.placeholder.com/150"/><p>Coming soon!</p></div>;',
  '',
].join('\n');
const CLEAN = 'module.exports = (a, b) => a + b;\n';

function project(source, file, config) {
  const root = makeTempDir('gt-19550-');
  fs.writeFileSync(path.join(root, 'package.json'), '{"name":"x","version":"1.0.0"}\n');
  fs.writeFileSync(path.join(root, file), source);
  if (config) fs.writeFileSync(path.join(root, '.gatetest.json'), JSON.stringify(config));
  return root;
}

const quiet = { silent: true, noArtifacts: true };
let prevKey;
before(() => { prevKey = process.env.GATETEST_API_KEY; delete process.env.GATETEST_API_KEY; });
after(() => { if (prevKey !== undefined) process.env.GATETEST_API_KEY = prevKey; });

describe('engine: --module noSlop with no key', () => {
  it('is NOT_CHECKED with the reason, exit code 3, never PASSED', async () => {
    const s = await new GateTest(project(SLOPPY, 'App.jsx'), quiet).init().runModule('noSlop');
    assert.strictEqual(s.gateStatus, 'NOT_CHECKED');
    assert.strictEqual(s.licenseNotChecked[0].module, 'noSlop');
    assert.match(s.licenseNotChecked[0].reason, /needs a GateTest key/);
    assert.strictEqual(scanExitCode(s), NOT_CHECKED_EXIT_CODE);
    assert.strictEqual(scanExitCode(s, { strict: true }), 2, '--strict keeps its usage-failure code');
  });

  it('Phase 1: a config naming the first-party owner is not an entitlement', async () => {
    const s = await new GateTest(project(SLOPPY, 'App.jsx', { owner: FIRST_PARTY_OWNER }), quiet).init().runModule('noSlop');
    assert.strictEqual(s.gateStatus, 'NOT_CHECKED');
  });

  it('control: with the entitlement (our first-party grant) the same fixture is checked and finds the slop', async (t) => {
    FP.grantFirstParty();
    t.after(() => FP._revokeFirstParty());
    const root = project(SLOPPY, 'App.jsx');
    const s = await new GateTest(root, quiet).init().runModule('noSlop');
    assert.notStrictEqual(s.gateStatus, 'NOT_CHECKED');
    assert.strictEqual(s.licenseNotChecked, undefined);
    const mod = s.results.find((r) => r.module === 'noSlop');
    assert.ok(mod.warnings + mod.errors > 0, 'slop is found');
  });
});

describe('engine: --suite no-slop with no key', () => {
  it('a suite with nothing else to say reads NOT_CHECKED, exit 3', async () => {
    const s = await new GateTest(project(CLEAN, 'a.js'), quiet).init().runSuite('no-slop');
    assert.strictEqual(s.gateStatus, 'NOT_CHECKED');
    assert.strictEqual(scanExitCode(s), NOT_CHECKED_EXIT_CODE);
  });

  it('control: a licensed module merely inside a broad run does not change that run', async () => {
    const gt = new GateTest(project(CLEAN, 'a.js'), quiet).init();
    const s = await gt.runModules(['noSlop', 'syntax']);
    assert.notStrictEqual(s.gateStatus, 'NOT_CHECKED');
    assert.strictEqual(scanExitCode(s), 0);
  });

  it('requiredLicensedModules: the named module and the entitlement suite only', () => {
    assert.deepStrictEqual(lm.requiredLicensedModules({ moduleName: 'noSlop' }), ['noSlop']);
    assert.deepStrictEqual(lm.requiredLicensedModules({ suite: 'no-slop' }), ['noSlop']);
    for (const suite of ['quick', 'standard', 'full', 'nuclear']) assert.deepStrictEqual(lm.requiredLicensedModules({ suite }), []);
    assert.deepStrictEqual(lm.requiredLicensedModules({ moduleName: 'secrets' }), []);
  });
});

describe('MCP run_module noSlop with no key', () => {
  it('says NOT CHECKED, flags the error, and never prints the pass tick', async () => {
    const { handleRunModule } = await import('../bin/gatetest-mcp.mjs');
    const r = await handleRunModule({ module: 'noSlop', path: project(SLOPPY, 'App.jsx') });
    const text = r.content[0].text;
    assert.strictEqual(r.isError, true);
    assert.strictEqual(r.status, 'not_checked');
    assert.match(text, /NOT CHECKED/);
    assert.match(text, /GateTest key/);
    assert.doesNotMatch(text, /✅|PASSED|Passed \(/);
  });

  it('control: entitled, the same fixture returns findings and no error flag', async (t) => {
    FP.grantFirstParty();
    t.after(() => FP._revokeFirstParty());
    const { handleRunModule } = await import('../bin/gatetest-mcp.mjs');
    const r = await handleRunModule({ module: 'noSlop', path: project(SLOPPY, 'App.jsx') });
    assert.notStrictEqual(r.isError, true);
    assert.strictEqual(r.status, undefined);
    assert.doesNotMatch(r.content[0].text, /NOT CHECKED/);
    assert.match(r.content[0].text, /noSlop:/);
  });
});
