// =============================================================================
// rules-deploy-applicability.test.js — "nothing of this kind here" vs "could not look"
//
// Decision (agrees with origin/fix/not-checked-one-definition): a project with
// no deploy script has nothing for rollbackHonesty / deployScriptValidator to
// look at, so the module is NOT APPLICABLE (a passing info check carrying
// `notApplicable: true`), exit 0. NOT CHECKED is reserved for "there was
// something to look at and we could not": a deploy script nested too deeply, or
// over the work budget, or unreadable. Both go through the REAL runner here.
// =============================================================================

const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { makeTempDir } = require('./helpers/tmp-dir');

const { GateTestRunner } = require('../src/core/runner');
const { GateTestConfig } = require('../src/core/config');
const RollbackHonesty = require('../src/modules/rollback-honesty');
const DeployScriptValidator = require('../src/modules/deploy-script-validator');

function tree(files) {
  const root = makeTempDir('gt-applicability-');
  for (const [rel, body] of Object.entries(files)) {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, body);
  }
  return root;
}

async function runWith(files) {
  const root = tree(files);
  const runner = new GateTestRunner(new GateTestConfig(root), {});
  runner.register('rollbackHonesty', new RollbackHonesty());
  runner.register('deployScriptValidator', new DeployScriptValidator());
  await runner.run(['rollbackHonesty', 'deployScriptValidator']);
  return { root, byName: Object.fromEntries(runner.results.map((r) => [r.module, r])) };
}

describe('through the real runner', () => {
  it('a project with no deploy script: both modules are NOT APPLICABLE (skipped, kind not_applicable), never passed, never failed', async () => {
    const { byName } = await runWith({ 'src/a.js': 'module.exports = 1;\n' });
    for (const n of ['rollbackHonesty', 'deployScriptValidator']) {
      assert.strictEqual(byName[n].status, 'skipped', n);
      assert.strictEqual(byName[n].toJSON().skipKind, 'not_applicable', n);
      assert.match(byName[n].error, /^not applicable/, n);
    }
  });

  it('a deploy script nested too deeply to judge: rollbackHonesty is NOT CHECKED (skipped, kind not_checked), never passed', async () => {
    const { byName } = await runWith({ 'deploy.sh': 'if true; then\n  echo "rolled back"\n'.repeat(1000) });
    assert.strictEqual(byName.rollbackHonesty.status, 'skipped');
    assert.strictEqual(byName.rollbackHonesty.toJSON().skipKind, 'not_checked');
    assert.match(byName.rollbackHonesty.error, /NOT CHECKED/);
    assert.match(byName.rollbackHonesty.error, /not examined/);
  });

  it('control: a deploy script that was read and has no rollback branch passes (it really ran)', async () => {
    const { byName } = await runWith({ 'deploy.sh': '#!/bin/bash\nnpm run build\n' });
    assert.strictEqual(byName.rollbackHonesty.status, 'passed');
  });

  it('control: a lying rollback still fails the module', async () => {
    const { byName } = await runWith({ 'deploy.sh': '#!/bin/bash\ncurl -f http://localhost/health || echo "rolled back"\n' });
    assert.strictEqual(byName.rollbackHonesty.status, 'failed');
  });
});

describe('through the CLI', () => {
  it('a project with no deploy script exits 0 for rollbackHonesty', () => {
    const root = tree({ 'src/a.js': 'module.exports = 1;\n' });
    const r = spawnSync(process.execPath, [path.join(__dirname, '..', 'bin', 'gatetest.js'), '--module', 'rollbackHonesty'], {
      cwd: root, encoding: 'utf8', timeout: 90000,
      env: { ...process.env, GATETEST_NO_TELEMETRY: '1', GATETEST_REPORT_DIR: path.join(root, '.reports'), TMPDIR: root },
    });
    assert.strictEqual(r.status, 0, `${r.stdout}\n${r.stderr}`);
  });
});
