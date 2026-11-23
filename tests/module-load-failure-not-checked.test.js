'use strict';
/**
 * A module whose file fails to load during a run must appear in the RESULT as
 * NOT CHECKED with its reason (Doctrine 1 and 6), not only as a console warning.
 * Fixtures are temp files, never the real module files.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { makeTempDir } = require('./helpers/tmp-dir');
const { GateTest } = require('../src/index');
const { buildJsonOutput } = require('../src/core/json-output');
const { ModuleRegistry } = require('../src/core/registry');

// The engine sets process.exitCode = 1 on a BLOCKED gate (src/index.js); the test file must not inherit it.
const realExit = process.exitCode;
test.after(() => { process.exitCode = realExit; });

const ANSI_RE = /\x1b\[[0-9;]*m/g;

function fixture(dir, name, body) {
  const file = path.join(dir, `${name}.js`);
  fs.writeFileSync(file, body);
  return file;
}

async function run(files) {
  const dir = makeTempDir('gt-loadfail-');
  const gt = new GateTest(dir, { silent: true });
  gt.registry.loadBuiltIn();
  const names = [];
  for (const [name, body] of Object.entries(files)) {
    gt.registry.paths.set(name, fixture(dir, name, body));
    names.push(name);
  }
  const warn = console.warn;
  console.warn = () => {};
  try {
    const summary = await gt.runModules(names);
    return { summary, dir };
  } finally { console.warn = warn; }
}

const OK = `module.exports = class { constructor(){ this.name='ok'; } async run(r){ r.addCheck('ok:fine', true, { severity: 'info', evidence: true, message: 'fine' }); } };`;
const BOOM = `throw new TypeError('planted failure');`;

test('a module file that throws on require is NOT CHECKED with its reason and closes the gate', async () => {
  const { summary, dir } = await run({ okmod: OK, boommod: BOOM });
  assert.strictEqual(summary.gateStatus, 'BLOCKED');
  assert.strictEqual(summary.notCheckedModules.length, 1);
  const [nc] = summary.notCheckedModules;
  assert.strictEqual(nc.module, 'boommod');
  assert.match(nc.error, /could not load: TypeError: planted failure/);
  assert.ok(!nc.error.includes(dir), 'no absolute path in the reason');
  assert.ok(!/\n\s+at /.test(nc.error), 'no stack in the reason');

  const out = buildJsonOutput(summary, { projectRoot: dir, suite: 'standard', exitCode: 1 });
  assert.deepStrictEqual(out.notCheckedModules.map((m) => m.module), ['boommod']);
  const row = out.modules.list.find((m) => m.module === 'boommod');
  assert.strictEqual(row.notChecked, true);
  assert.strictEqual(row.crashed, true);
  assert.match(out.summary, /NOT CHECKED: boommod/);
});

test('console summary says it', async () => {
  const { summary } = await run({ boommod: BOOM });
  const { EventEmitter } = require('events');
  const { ConsoleReporter } = require('../src/reporters/console-reporter');
  const em = new EventEmitter();
  em.options = {};
  new ConsoleReporter(em);
  const lines = [];
  const orig = console.log;
  console.log = (...a) => lines.push(a.join(' '));
  try { em.emit('suite:end', summary); } finally { console.log = orig; }
  assert.match(lines.join('\n').replace(ANSI_RE, ''), /NOT CHECKED .*boommod.*TypeError: planted failure/);
});

test('control: a clean module set has no not-checked entry and passes', async () => {
  const { summary } = await run({ okmod: OK });
  assert.strictEqual(summary.gateStatus, 'PASSED');
  assert.deepStrictEqual(summary.notCheckedModules, []);
});

test('control: an unknown name is still "not registered", not a load failure', async () => {
  const dir = makeTempDir('gt-loadfail-');
  const gt = new GateTest(dir, { silent: true });
  gt.registry.loadBuiltIn();
  const summary = await gt.runModules(['noSuchModule']);
  assert.strictEqual(summary.gateStatus, 'BLOCKED');
  assert.deepStrictEqual(summary.notCheckedModules, []);
  assert.match(summary.failedModules[0].error, /not registered/);
});

test('registry records the sanitised reason and never a path', () => {
  const dir = makeTempDir('gt-loadfail-');
  const reg = new ModuleRegistry();
  reg.paths.set('x', fixture(dir, 'x', `throw new Error('cannot open ${dir}/secret.txt');`));
  const warn = console.warn; console.warn = () => {};
  try { assert.strictEqual(reg.get('x'), undefined); } finally { console.warn = warn; }
  assert.strictEqual(reg.loadFailure('x'), 'could not load: Error: cannot open secret.txt');
});
