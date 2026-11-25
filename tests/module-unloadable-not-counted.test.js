'use strict';
/**
 * A module whose dependency is missing ("Cannot find module 'pngjs'", the
 * installed @gatetest/cli 1.63.0 with no node_modules) is NOT CHECKED with the
 * reason "could not load: <package>", is listed with kind not_checked in
 * modules.list, and is never one of the "N modules" that ran (Doctrine 1, 6).
 * Fixtures are temp files that require a package that does not exist.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { makeTempDir } = require('./helpers/tmp-dir');
const { GateTest } = require('../src/index');
const { buildJsonOutput } = require('../src/core/json-output');
const { ModuleRegistry, loadFailureReason } = require('../src/core/registry');
const { moduleNotCheckedFacts } = require('../src/core/not-checked');

const realExit = process.exitCode;
test.after(() => { process.exitCode = realExit; });

const OK = `module.exports = class { constructor(){ this.name='ok'; } async run(r){ r.addCheck('ok:fine', true, { severity: 'info', evidence: true, message: 'fine' }); } };`;
const MISSING = `require('gt-planted-missing-package-xyz'); module.exports = class {};`;

async function run(files) {
  const dir = makeTempDir('gt-unloadable-');
  const gt = new GateTest(dir, { silent: true });
  gt.registry.loadBuiltIn();
  const names = [];
  for (const [name, body] of Object.entries(files)) {
    const file = path.join(dir, `${name}.js`);
    fs.writeFileSync(file, body);
    gt.registry.paths.set(name, file);
    names.push(name);
  }
  const warn = console.warn;
  console.warn = () => {};
  try {
    return { summary: await gt.runModules(names), dir, gt, names };
  } finally { console.warn = warn; }
}

test('a missing package reads "could not load: <package>" everywhere', async () => {
  const { summary, dir } = await run({ okmod: OK, brokenmod: MISSING });
  const [nc] = summary.notCheckedModules;
  assert.strictEqual(nc.module, 'brokenmod');
  assert.strictEqual(nc.loadFailed, true);
  assert.match(nc.error, /could not load: gt-planted-missing-package-xyz/);
  assert.strictEqual(summary.gateStatus, 'BLOCKED');

  const out = buildJsonOutput(summary, { projectRoot: dir, suite: 'standard', exitCode: 1 });
  const row = out.modules.list.find((m) => m.module === 'brokenmod');
  assert.strictEqual(row.kind, 'not_checked');
  assert.strictEqual(row.notChecked, true);
  assert.strictEqual(row.loadFailed, true);
  assert.match(row.reason, /could not load: gt-planted-missing-package-xyz/);
  assert.match(out.summary, /NOT CHECKED: brokenmod could not load/);
});

test('an unloadable module is not counted as a module that ran', async () => {
  const { summary, dir } = await run({ okmod: OK, brokenmod: MISSING });
  assert.strictEqual(summary.modules.total, 1);
  assert.strictEqual(summary.modules.passed, 1);
  assert.strictEqual(summary.modules.failed, 0);
  assert.strictEqual(summary.modules.notLoaded, 1);
  const out = buildJsonOutput(summary, { projectRoot: dir, suite: 'standard', exitCode: 1 });
  assert.match(out.summary, /across 1 module\b/);
  assert.strictEqual(out.modules.notLoaded, 1);
});

test('the pre-scan header counts only modules that load', async () => {
  const { gt, names } = await run({ okmod: OK, brokenmod: MISSING });
  assert.deepStrictEqual(gt.registry.unloadableAmong(names), ['brokenmod']);
});

test('one reading: crash entry and list row agree on not_checked', () => {
  const facts = moduleNotCheckedFacts({ status: 'failed' }, { module: 'm', error: 'boom', loadFailed: true });
  assert.deepStrictEqual(facts, { notChecked: true, kind: 'not_checked', reason: 'boom', loadFailed: true });
  const skipped = moduleNotCheckedFacts({ status: 'skipped', error: 'NOT CHECKED: x', skipKind: 'not_checked' }, undefined);
  assert.deepStrictEqual(skipped, { notChecked: true, reason: 'NOT CHECKED: x', kind: 'not_checked' });
});

test('the reason names a package, not a file', () => {
  const pkg = Object.assign(new Error("Cannot find module 'pngjs'\nRequire stack:\n- /a/b.js"), { code: 'MODULE_NOT_FOUND' });
  assert.strictEqual(loadFailureReason(pkg), 'could not load: pngjs');
  const file = Object.assign(new Error("Cannot find module './gone.js'"), { code: 'MODULE_NOT_FOUND' });
  assert.match(loadFailureReason(file), /^could not load: Error: /);
});

test('control: a normal run has no not-checked entry, 0 notLoaded, and the same totals', async () => {
  const { summary, dir, gt, names } = await run({ okmod: OK });
  assert.deepStrictEqual(summary.notCheckedModules, []);
  assert.strictEqual(summary.modules.total, 1);
  assert.strictEqual(summary.modules.notLoaded, 0);
  assert.strictEqual(summary.gateStatus, 'PASSED');
  assert.deepStrictEqual(gt.registry.unloadableAmong(names), []);
  const out = buildJsonOutput(summary, { projectRoot: dir, suite: 'standard', exitCode: 0 });
  const row = out.modules.list.find((m) => m.module === 'okmod');
  assert.strictEqual(row.notChecked, false);
  assert.strictEqual(row.kind, undefined);
});

test('control: a module that throws at run time is still "crashed", not "did not run"', async () => {
  const { summary } = await run({ boom: `module.exports = class { constructor(){ this.name='b'; } async run(){ throw new Error('runtime'); } };` });
  const [nc] = summary.notCheckedModules;
  assert.strictEqual(nc.loadFailed, undefined);
  assert.strictEqual(summary.modules.total, 1);
  assert.strictEqual(summary.modules.failed, 1);
  assert.strictEqual(summary.modules.notLoaded, 0);
});

test('the registry reports the missing package for a real require', () => {
  const dir = makeTempDir('gt-unloadable-');
  const reg = new ModuleRegistry();
  const file = path.join(dir, 'm.js');
  fs.writeFileSync(file, MISSING);
  reg.paths.set('m', file);
  const warn = console.warn; console.warn = () => {};
  try { assert.strictEqual(reg.get('m'), undefined); } finally { console.warn = warn; }
  assert.strictEqual(reg.loadFailure('m'), 'could not load: gt-planted-missing-package-xyz');
});
