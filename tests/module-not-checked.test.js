'use strict';

// =============================================================================
// A MODULE THAT CHECKED NOTHING IS NEVER A GREEN TICK (Doctrine 1 and 6)
// =============================================================================
// A large TypeScript repo scan (no node_modules, no AI key, no workflows)
// printed "passed" in 0 ms for aiReview, agentic, unitTests, e2e,
// dependencies, bundleSize, ciParamValidator, monorepoConstraints and
// zodSchemaPresence: each added one passing info note ("skipped, set
// ANTHROPIC_API_KEY") and the runner stamped the module passed. The one
// definition is src/core/not-checked.js; the runner files such a module
// `skipped` with the reason. The control half: a module that really ran (or
// found a real defect beside a skipped part) is still passed / failed.
// =============================================================================

const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { notCheckedVerdict } = require('../src/core/not-checked');
const { GateTestRunner } = require('../src/core/runner');
const { GateTestConfig } = require('../src/core/config');

const info = (extra) => ({ passed: true, severity: 'info', ...extra });

describe('notCheckedVerdict — one definition', () => {
  it('a lone marked skip is not applicable / not checked, with its reason', () => {
    assert.strictEqual(notCheckedVerdict([info({ notApplicable: true, message: 'No workflows' })]).kind, 'not_applicable');
    const v = notCheckedVerdict([info({ notChecked: true, message: 'set the key' })]);
    assert.strictEqual(v.kind, 'not_checked');
    assert.match(v.reason, /^NOT CHECKED: set the key/);
  });

  it('CONTROL: an unmarked passing info note is a real run, not a skip', () => {
    assert.strictEqual(notCheckedVerdict([info({ message: 'No issues' })]), null);
    assert.strictEqual(notCheckedVerdict([]), null);
  });

  it('CONTROL: evidence, a failing check or a non-info pass beside a skip keeps the module a real run', () => {
    const skip = info({ notChecked: true, message: 'run skipped' });
    assert.strictEqual(notCheckedVerdict([skip, info({ evidence: true, message: 'coverage 80%' })]), null);
    assert.strictEqual(notCheckedVerdict([skip, { passed: false, severity: 'warning' }]), null);
    assert.strictEqual(notCheckedVerdict([skip, { passed: true, severity: 'warning' }]), null);
  });

  it('a detected-framework note beside the skip still counts as not checked, and not-checked outranks not-applicable', () => {
    const v = notCheckedVerdict([
      info({ message: 'Detected: jest' }),
      info({ notApplicable: true, message: 'a' }),
      info({ notChecked: true, message: 'b' }),
    ]);
    assert.strictEqual(v.kind, 'not_checked');
  });
});

function tree(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-module-not-checked-'));
  for (const [rel, body] of Object.entries(files)) {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, body);
  }
  return root;
}

async function runWith(modules, files) {
  const root = tree(files);
  try {
    const runner = new GateTestRunner(new GateTestConfig(root), { });
    for (const [name, mod] of Object.entries(modules)) runner.register(name, mod);
    const summary = await runner.run(Object.keys(modules));
    return { summary, byName: Object.fromEntries(runner.results.map((r) => [r.module, r])) };
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const skipper = { async run(result) { result.addCheck('x:none', true, { severity: 'info', notApplicable: true, message: 'nothing here' }); } };
const worker = { async run(result) { result.addCheck('y:clean', true, { message: 'looked, clean' }); } };

describe('runner — a module that checked nothing is skipped, never passed', () => {
  const src = { 'src/a.js': 'module.exports = 1;\n' };

  it('files the skipper skipped with its reason, and a module that ran passed', async () => {
    const { byName } = await runWith({ skipper, worker }, src);
    assert.strictEqual(byName.skipper.status, 'skipped');
    assert.match(byName.skipper.error, /^not applicable: nothing here/);
    assert.strictEqual(byName.worker.status, 'passed');
    assert.strictEqual(byName.skipper.toJSON().skipKind, 'not_applicable', 'the report carries the kind');
  });

  it('when EVERY module skipped the run is nothingChecked, not "You\'re good"', async () => {
    const { summary } = await runWith({ skipper }, src);
    assert.strictEqual(summary.nothingChecked, true);
  });

  it('CONTROL: one module that really ran keeps the run checked', async () => {
    const { summary } = await runWith({ skipper, worker }, src);
    assert.strictEqual(summary.nothingChecked, false);
  });
});

describe('the nine modules from the audit, on a tree with nothing for them to check', () => {
  const MODULES = {
    aiReview: '../src/modules/ai-review', agentic: '../src/modules/agentic', unitTests: '../src/modules/unit-tests',
    e2e: '../src/modules/e2e', dependencies: '../src/modules/dependencies', bundleSize: '../src/modules/bundle-size',
    ciParamValidator: '../src/modules/ci-param-validator', monorepoConstraints: '../src/modules/monorepo-constraints',
    zodSchemaPresence: '../src/modules/zod-schema',
  };

  it('none of them reports passed', async () => {
    const saved = process.env.ANTHROPIC_API_KEY;
    delete process.env.ANTHROPIC_API_KEY;
    try {
      const mods = {};
      for (const [n, p] of Object.entries(MODULES)) { const M = require(p); mods[n] = new M(); }
      const { byName } = await runWith(mods, {
        'package.json': '{"name":"x","version":"1.0.0","scripts":{"test":"vitest"}}\n',
        'src/a.ts': 'export const a: number = 1;\n',
      });
      // dependencies reads the package.json this tree has, so it really ran.
      for (const n of Object.keys(MODULES).filter((m) => m !== 'dependencies')) {
        assert.notStrictEqual(byName[n].status, 'passed', `${n} must not be a green tick: ${byName[n].error}`);
      }
      assert.strictEqual(byName.aiReview.status, 'skipped');
      assert.match(byName.aiReview.error, /NOT CHECKED/);
    } finally {
      if (saved !== undefined) process.env.ANTHROPIC_API_KEY = saved;
    }
  });

  it('dependencies with no manifest at all is not applicable, never passed', async () => {
    const M = require('../src/modules/dependencies');
    const { byName } = await runWith({ dependencies: new M() }, { 'src/a.ts': 'export const a: number = 1;\n' });
    assert.strictEqual(byName.dependencies.status, 'skipped');
    assert.match(byName.dependencies.error, /^not applicable/);
  });

  it('CONTROL: dependencies with a real manifest really ran and passes', async () => {
    const M = require('../src/modules/dependencies');
    const { byName } = await runWith({ dependencies: new M() }, {
      'package.json': '{"name":"x","version":"1.0.0","dependencies":{"left-pad":"1.3.0"}}\n',
      'package-lock.json': '{}\n',
      'src/a.js': 'module.exports = 1;\n',
    });
    assert.notStrictEqual(byName.dependencies.status, 'skipped');
  });
});

describe('TestResult - a failing rollup check is a note whatever severity it asks for', () => {
  const { TestResult } = require('../src/core/runner');
  it('rollup: true forces info and does not block; the same check without the flag still blocks', () => {
    const result = new TestResult('t', {});
    result.start();
    result.addCheck('x:rollup', false, { rollup: true, severity: 'error', message: 'Found 3' });
    result.addCheck('x:plain', false, { severity: 'error', message: 'Found 3' });
    assert.strictEqual(result.checks[0].severity, 'info');
    assert.deepStrictEqual(result.blockingErrorChecks.map((c) => c.name), ['x:plain']);
  });
});
