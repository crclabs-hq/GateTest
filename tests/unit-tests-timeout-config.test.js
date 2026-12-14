// unitTests — the test-command time limit is configurable. Issue #25431: 1.63.0
// hard-coded 300 s, Merjax's suite takes about 450 s off-box, so unitTests was
// always NOT CHECKED there. `modules.unitTests.timeoutSeconds` in the GateTest
// config sets it; an absent or invalid value keeps the 300 s default.
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { makeTempDir } = require('./helpers/tmp-dir');
const UnitTestsModule = require('../src/modules/unit-tests');

const makeResult = () => ({ checks: [], addCheck(name, passed, d = {}) { this.checks.push({ name, passed, ...d }); } });

async function timeoutUsed(root, moduleConfig) {
  const mod = new UnitTestsModule();
  let seen = null;
  mod._exec = (_cmd, opts) => { seen = opts.timeout; return { exitCode: null, stdout: '', stderr: '', timedOut: true }; };
  mod._checkCoverage = () => {};
  const result = makeResult();
  const config = { projectRoot: root, getModuleConfig: (name) => (name === 'unitTests' ? moduleConfig : null) };
  await mod.run(result, config);
  const run = result.checks.find((c) => c.name === 'unit-tests:run');
  return { seen, message: run ? run.message : '', notChecked: run ? run.notChecked : undefined };
}

describe('unitTests — configurable time limit (#25431)', () => {
  let tmp;
  beforeEach(() => {
    tmp = makeTempDir('gt-ut-timeout-');
    fs.writeFileSync(path.join(tmp, 'package.json'), JSON.stringify({ name: 'x', scripts: { test: 'node --test' } }));
  });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  it('modules.unitTests.timeoutSeconds sets the limit and the NOT CHECKED message names it', async () => {
    const r = await timeoutUsed(tmp, { timeoutSeconds: 600 });
    assert.strictEqual(r.seen, 600000);
    assert.strictEqual(r.notChecked, true);
    assert.match(r.message, /within 600s/);
  });

  it('control: no setting keeps the 300 s default', async () => {
    const r = await timeoutUsed(tmp, null);
    assert.strictEqual(r.seen, 300000);
    assert.match(r.message, /within 300s/);
  });

  it('control: a non-positive or non-numeric value keeps the default', async () => {
    for (const bad of [0, -5, 'soon', Number.NaN, Infinity]) {
      const r = await timeoutUsed(tmp, { timeoutSeconds: bad });
      assert.strictEqual(r.seen, 300000, `timeoutSeconds=${String(bad)}`);
    }
  });
});
