'use strict';

/**
 * AUDIT-1 review blocker 3: `--skip-module` is the documented opt-out for a gate that does not want a
 * licensed module. A module the OPERATOR excluded was not expected to run, so it is not "not checked":
 * the verdict stays PASSED and the skip is listed. Without the opt-out the PARTIAL line tells the reader
 * both ways out.
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

process.env.GATETEST_NO_TELEMETRY = '1';

const { makeTempDir } = require('./helpers/tmp-dir');
const { GateTest } = require('../src/index.js');
const { scanExitCode } = require('../src/core/json-output');
const { licensedNotRunSentence } = require('../src/core/gate-status');

function repo(config) {
  const root = makeTempDir('gt-skipmod-');
  fs.writeFileSync(path.join(root, 'package.json'), '{"name":"sk","version":"1.0.0"}\n');
  fs.writeFileSync(path.join(root, 'a.js'), "'use strict';\nfunction add(a, b) { return a + b; }\nmodule.exports = { add };\n");
  if (config) fs.writeFileSync(path.join(root, '.gatetest.json'), JSON.stringify(config));
  return root;
}
async function full(root, opts = {}, runOpts = {}) {
  const prev = process.exitCode;
  try { return await new GateTest(root, { silent: true, ...opts }).init().runSuite('full', runOpts); } finally { process.exitCode = prev; }
}

let prevKey;
before(() => { prevKey = process.env.GATETEST_API_KEY; delete process.env.GATETEST_API_KEY; });
after(() => { if (prevKey !== undefined) process.env.GATETEST_API_KEY = prevKey; });

describe('a licensed module the operator excluded is not a licence cut', () => {
  it('--skip-module noSlop: PASSED, exit 0, and exit 0 under --strict; the skip is listed', async () => {
    const s = await full(repo(), {}, { skipModules: ['noSlop'] });
    assert.equal(s.gateStatus, 'PASSED');
    assert.equal(scanExitCode(s), 0);
    assert.equal(scanExitCode(s, { strict: true }), 0);
    assert.equal(s.licenseNotChecked, undefined);
    assert.ok(s.deferred.some((d) => d.module === 'noSlop' && /--skip-module/.test(d.reason)));
  });

  it('without it: PASSED, exit 0 and 0 under --strict, listed as not checked; the line says how to run it and how to opt out', async () => {
    const s = await full(repo());
    assert.equal(s.gateStatus, 'PASSED');
    assert.equal(scanExitCode(s), 0);
    assert.equal(scanExitCode(s, { strict: true }), 0);
    assert.equal(s.licenseNotChecked, undefined, 'only a module asked for by name is licenseNotChecked');
    assert.equal(s.licensedNotRun[0].module, 'noSlop');
    const line = licensedNotRunSentence(s);
    assert.match(line, /1 licensed module not run: noSlop/);
    assert.match(line, /Set GATETEST_API_KEY to run it/);
    assert.match(line, /exclude it with --skip-module noSlop/);
    assert.match(line, /gatetest\.io\/pricing/, 'the pricing link stays');
    assert.doesNotMatch(line, /claude|anthropic|fable|sonnet|opus/i);
  });

  it('a trusted modules.noSlop.enabled:false is the owner\'s choice: PASSED; untrusted it is withheld and the module is listed as not run', async () => {
    const cfg = { modules: { noSlop: { enabled: false } } };
    assert.equal((await full(repo(cfg))).gateStatus, 'PASSED');
    const stranger = await full(repo(cfg), { trust: 'untrusted' });
    assert.equal(stranger.gateStatus, 'PASSED');
    assert.equal(stranger.licensedNotRun[0].module, 'noSlop', 'the withheld softening shows as a listed not-run module');
    assert.ok(stranger.trust.withheld.some((w) => w.key === 'modules.noSlop'));
  });
});
