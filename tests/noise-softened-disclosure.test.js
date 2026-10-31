'use strict';

// =============================================================================
// GT-F.44 part 1 — the default scan output and the JSON report say how many
// findings the noise model softened, and say "not checked" when its data could
// not be read (Doctrine #6). Zero softened prints nothing extra (the JSON
// still carries softened: 0 with checked: true).
// =============================================================================

const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const { makeTempDir } = require('./helpers/tmp-dir');
const { GateTestRunner } = require('../src/core/runner');
const noise = require('../src/core/noise-model');
const { ConsoleReporter } = require('../src/reporters/console-reporter');

const T0 = 1_700_000_000_000;

function makeConfig(root) {
  return {
    projectRoot: root, config: {}, get: () => undefined,
    getModuleConfig: () => ({}), getThreshold: () => undefined, getSuite: () => ['fake'],
  };
}

function seed(root, { memory, raw } = {}) {
  fs.mkdirSync(path.join(root, '.gatetest', 'memory'), { recursive: true });
  const body = raw !== undefined ? raw : JSON.stringify({ version: 2, modules: memory });
  fs.writeFileSync(path.join(root, '.gatetest', 'memory.json'), body);
}

const NOISY = { fake: { runs: 20, fires: 18, fireRate: 0.9, suppressions: 9 } };

async function scan(root) {
  const runner = new GateTestRunner(makeConfig(root), { silent: true });
  runner.register('fake', {
    name: 'fake',
    description: 'fake',
    run: async (r) => {
      r.addCheck('fake:bug', false, { severity: 'error', file: 'a.js', message: 'x' });
    },
  });
  await runner.run(['fake']);
  return runner._buildSummary(T0, T0 + 5);
}

function consoleOut(summary) {
  const lines = [];
  const orig = console.log;
  console.log = (...a) => lines.push(a.join(' '));
  try {
    const em = new EventEmitter();
    new ConsoleReporter(em);
    em.emit('suite:end', summary);
  } finally { console.log = orig; }
  return lines.join('\n');
}

describe('GT-F.44 — softened-finding disclosure', () => {
  it('a softened finding: count in the console and in the JSON summary', async () => {
    const root = makeTempDir('gt-softdisc-');
    seed(root, { memory: NOISY });
    const summary = await scan(root);
    assert.strictEqual(summary.checks.flywheelSoftened, 1);
    assert.deepStrictEqual(summary.checks.noiseModel, { softened: 1, checked: true, reason: null });
    const out = consoleOut(summary);
    assert.match(out, /Softened: 1 finding\(s\)/);
    assert.match(out, /gatetest --noise/);
    assert.doesNotMatch(out, /Noise model: not checked/);
  });

  it('control: nothing softened prints no softened or not-checked line; JSON says 0, checked', async () => {
    const root = makeTempDir('gt-softdisc-');
    seed(root, { memory: {} });
    const summary = await scan(root);
    assert.deepStrictEqual(summary.checks.noiseModel, { softened: 0, checked: true, reason: null });
    const out = consoleOut(summary);
    assert.doesNotMatch(out, /Softened:/);
    assert.doesNotMatch(out, /Noise model/);
  });

  it('control: no history files at all is checked, not a failure', () => {
    const root = makeTempDir('gt-softdisc-');
    assert.deepStrictEqual(noise.noiseStatus(root), { checked: true, reason: null });
  });

  it('an unreadable noise store prints "not checked", never a silent 0', async () => {
    const root = makeTempDir('gt-softdisc-');
    seed(root, { raw: '{ not json' });
    const summary = await scan(root);
    assert.strictEqual(summary.checks.noiseModel.checked, false);
    assert.match(summary.checks.noiseModel.reason, /memory\.json is not valid JSON/);
    assert.match(consoleOut(summary), /Noise model: not checked \(memory\.json is not valid JSON\)/);
  });

  it('an unreadable dismissal list is also not checked', () => {
    const root = makeTempDir('gt-softdisc-');
    seed(root, { memory: {} });
    fs.writeFileSync(path.join(root, '.gatetest', 'memory', 'false-positives.json'), 'nope');
    const s = noise.noiseStatus(root);
    assert.strictEqual(s.checked, false);
    assert.match(s.reason, /false-positives\.json/);
  });
});
