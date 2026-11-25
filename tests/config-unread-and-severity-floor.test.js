/**
 * Two honesty defects in how a repo's config reaches the engine.
 *
 * 1. A `gatetest.config.json` (or `.gatetestrc` ...) is not read. Its settings
 *    did nothing and nobody was told (Merjax, severityOverrides.moneyFloat).
 *    The engine now says so, once, and suggests the supported form. It never
 *    applies a setting from such a file.
 * 2. `modules.<name>.severity` had no floor: `modules.secrets.severity: "info"`
 *    demoted a real secret to info. Doctrine 16: protected families
 *    (secrets, supply-chain, injection) are never below warning.
 */

const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const { makeTempDir } = require('./helpers/tmp-dir');
const { GateTestConfig } = require('../src/core/config.js');
const { TestResult } = require('../src/core/runner.js');

function project(files) {
  const dir = makeTempDir('gt-unread-');
  for (const [name, body] of Object.entries(files)) {
    fs.writeFileSync(path.join(dir, name), typeof body === 'string' ? body : JSON.stringify(body));
  }
  return dir;
}

function load(dir) {
  const original = console.error;
  const lines = [];
  console.error = (...a) => lines.push(a.join(' '));
  try {
    return { cfg: new GateTestConfig(dir), stderr: lines.join('\n') };
  } finally {
    console.error = original;
  }
}

describe('an unread config file is reported, never applied', () => {
  test('gatetest.config.json present: warning, not-read note, keys NOT applied', () => {
    const dir = project({
      'gatetest.config.json': { severityOverrides: { moneyFloat: 'warning' } },
    });
    const { cfg, stderr } = load(dir);
    assert.match(stderr, /gatetest\.config\.json is not read; GateTest reads \.gatetest\.json/);
    const check = cfg.getUnknownKeysCheck();
    assert.ok(check, 'the not-read note rides the existing config check');
    assert.ok(check.keys.includes('gatetest.config.json'));
    assert.strictEqual(check.unreadFiles[0].file, 'gatetest.config.json');
    assert.match(check.message, /modules\.moneyFloat\.severity: warning/);
    assert.deepStrictEqual(check.unreadFiles[0].suggestion, { modules: { moneyFloat: { severity: 'warning' } } });
    // Not applied: nothing from the unread file reached the live config.
    assert.strictEqual(cfg.getModuleConfig('moneyFloat').severity, undefined);
    assert.strictEqual(cfg.get('severityOverrides'), undefined);
  });

  test('a .js or .gatetestrc file is named but never executed or snippeted from', () => {
    const dir = project({ 'gatetest.config.js': 'throw new Error("must not run")', '.gatetestrc': 'not json' });
    const { cfg, stderr } = load(dir);
    assert.match(stderr, /gatetest\.config\.js is not read/);
    assert.match(stderr, /\.gatetestrc is not read/);
    assert.deepStrictEqual(cfg.getUnknownKeysCheck().unreadFiles.map((u) => u.suggestion), [null, null]);
  });

  test('control: no such file, no note and no check', () => {
    const dir = project({ '.gatetest.json': { modules: { moneyFloat: { severity: 'warning' } } } });
    const { cfg, stderr } = load(dir);
    assert.doesNotMatch(stderr, /is not read/);
    assert.strictEqual(cfg.getUnknownKeysCheck(), null);
  });
});

describe('the severity override has a floor for protected families', () => {
  const fail = (mod, override) => {
    const r = new TestResult(mod, { severityOverride: override });
    r.addCheck(`${mod}:finding`, false, { severity: 'error', message: 'real finding', file: 'a.js' });
    return r.checks[0];
  };

  test('secrets set to info stays at warning, with the clamp reason', () => {
    const c = fail('secrets', 'info');
    assert.strictEqual(c.severity, 'warning');
    assert.match(c.severityFloor, /secrets/);
    assert.match(c.severityFloor, /never below warning/);
  });

  test('every protected module is clamped, via the one definition', () => {
    const { PROTECTED_FAMILIES } = require('../src/core/rule-standing.js');
    for (const modules of Object.values(PROTECTED_FAMILIES)) {
      for (const m of modules) assert.strictEqual(fail(m, 'info').severity, 'warning', m);
    }
  });

  test('control: moneyFloat set to warning is demoted as before, no floor note', () => {
    const c = fail('moneyFloat', 'warning');
    assert.strictEqual(c.severity, 'warning');
    assert.strictEqual(c.severityFloor, undefined);
  });

  test('control: moneyFloat set to info is still honoured', () => {
    assert.strictEqual(fail('moneyFloat', 'info').severity, 'info');
  });

  test('control: secrets set to warning is allowed, with no clamp note', () => {
    const c = fail('secrets', 'warning');
    assert.strictEqual(c.severity, 'warning');
    assert.strictEqual(c.severityFloor, undefined);
  });
});
