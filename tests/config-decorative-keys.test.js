/**
 * Decorative config is a lie (Forbidden #16, Doctrine #1): a `.gatetest.json`
 * value that is accepted and changes nothing must be said out loud.
 *
 * Tallrig's triage of its own baseline (PR #9671) found four of them:
 *   1. `modules.<name>.severity: "warn"` was silently ignored (runner accepts
 *      error | warning | info only)
 *   2. `reporting.formats` sat in DEFAULT_CONFIG and nothing read it
 *   3. `ignore: { rules: [...] }` was neither read nor flagged
 *   4. the hints for `output` / `artifacts` pointed at keys that do not do what
 *      the old keys claimed
 * Each case has its control: the honest spelling stays quiet.
 */

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { GateTestConfig, DEFAULT_CONFIG, KNOWN_ROOT_KEYS } = require('../src/core/config.js');
const { TestResult } = require('../src/core/runner.js');

let tmpRoot;

function load(config, name) {
  const dir = path.join(tmpRoot, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, '.gatetest.json'), JSON.stringify(config));
  const original = console.error;
  console.error = () => {};
  try { return new GateTestConfig(dir); } finally { console.error = original; }
}

describe('decorative config is reported', () => {
  before(() => { tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gatetest-decor-')); });
  after(() => { fs.rmSync(tmpRoot, { recursive: true, force: true }); });

  describe('1. modules.<name>.severity', () => {
    test('"warn" is an alias for "warning": findings land as warnings', () => {
      const r = new TestResult('syntax', { severityOverride: 'warn' });
      r.addCheck('x', false, { severity: 'error', message: 'm' });
      assert.strictEqual(r.checks[0].severity, 'warning');
    });
    test('CONTROL: "warning" and "info" behave as before', () => {
      const w = new TestResult('syntax', { severityOverride: 'warning' });
      w.addCheck('x', false, { severity: 'error', message: 'm' });
      assert.strictEqual(w.checks[0].severity, 'warning');
      const i = new TestResult('syntax', { severityOverride: 'info' });
      i.addCheck('x', false, { severity: 'error', message: 'm' });
      assert.strictEqual(i.checks[0].severity, 'info');
    });
    test('a value that is none of them is reported, naming the module and the value', () => {
      const cfg = load({ modules: { syntax: { severity: 'critical' } } }, 'sev-bad');
      assert.deepStrictEqual(cfg.unknownKeys, ['modules.syntax.severity']);
      const check = cfg.getUnknownKeysCheck();
      assert.match(check.message, /modules\.syntax\.severity/);
      assert.match(check.message, /"critical"/);
    });
    test('CONTROL: error, warning, info and warn raise nothing', () => {
      for (const v of ['error', 'warning', 'info', 'warn']) {
        const cfg = load({ modules: { syntax: { severity: v } } }, `sev-ok-${v}`);
        assert.deepStrictEqual(cfg.unknownKeys, [], v);
        assert.strictEqual(cfg.getUnknownKeysCheck(), null, v);
      }
    });
  });

  describe('2. reporting.formats', () => {
    test('is not in the defaults: nothing reads it', () => {
      assert.ok(!('formats' in DEFAULT_CONFIG.reporting));
    });
    test('a config that sets it is told it has no effect and where to look', () => {
      const cfg = load({ reporting: { formats: ['json'] } }, 'fmt');
      assert.deepStrictEqual(cfg.unknownKeys, ['reporting.formats']);
      const msg = cfg.getUnknownKeysCheck().message;
      assert.match(msg, /reporting\.formats/);
      assert.match(msg, /no effect; use --sarif\/--junit/);
    });
    test('CONTROL: reporting.outputDir stays known', () => {
      const cfg = load({ reporting: { outputDir: 'out' } }, 'fmt-ok');
      assert.deepStrictEqual(cfg.unknownKeys, []);
    });
  });

  describe('3. object-shaped ignore', () => {
    test('ignore.rules is flagged (only ignore.paths is read)', () => {
      const cfg = load({ ignore: { paths: ['a/**'], rules: ['secrets:x'] } }, 'ign-rules');
      assert.deepStrictEqual(cfg.unknownKeys, ['ignore.rules']);
    });
    test('CONTROL: ignore.paths and the array shape are quiet', () => {
      assert.deepStrictEqual(load({ ignore: { paths: ['a/**'] } }, 'ign-paths').unknownKeys, []);
      assert.deepStrictEqual(load({ ignore: ['secrets:x'] }, 'ign-arr').unknownKeys, []);
    });
  });

  describe('4. KEY_HINTS that pointed at the wrong key', () => {
    test('`output` and `artifacts` say there is no equivalent, and name the flags', () => {
      const cfg = load({ output: 'x', artifacts: 'y' }, 'hints');
      const check = cfg.getUnknownKeysCheck();
      assert.strictEqual(check.hints.output, null);
      assert.strictEqual(check.hints.artifacts, null);
      assert.doesNotMatch(check.message, /did you mean "reporting/);
      assert.match(check.message, /no equivalent; use --sarif\/--junit/);
    });
    test('CONTROL: `gating` still maps to `gate`', () => {
      const check = load({ gating: {} }, 'hint-gating').getUnknownKeysCheck();
      assert.strictEqual(check.hints.gating, 'gate');
    });
  });

  describe('5. scanning.* (removed dead continuous-monitoring block)', () => {
    test('is not in DEFAULT_CONFIG or KNOWN_ROOT_KEYS: no scheduler reads it', () => {
      assert.strictEqual(DEFAULT_CONFIG.scanning, undefined);
      assert.ok(!('scanning' in DEFAULT_CONFIG));
      assert.ok(!KNOWN_ROOT_KEYS.has('scanning'));
    });
    test('a config that sets scanning.enabled is flagged in unknownKeys with a clear note', () => {
      const cfg = load({ scanning: { enabled: true } }, 'scan-dead');
      assert.deepStrictEqual(cfg.unknownKeys, ['scanning']);
      const check = cfg.getUnknownKeysCheck();
      assert.ok(check);
      assert.strictEqual(check.hints.scanning, null);
      assert.ok(Array.isArray(check.notes) && check.notes.length === 1);
      assert.strictEqual(check.notes[0].key, 'scanning');
      assert.match(check.notes[0].note, /webhooks|scheduled CI/i);
      assert.match(check.message, /scanning \(no equivalent in this version\)/);
      assert.match(check.message, /no effect; continuous scanning is driven by git-host webhooks or scheduled CI workflows/);
      assert.doesNotMatch(check.message, /did you mean/);
    });
    test('CONTROL: valid gate config stays quiet with zero unknownKeys', () => {
      const cfg = load({ gate: { blockOnFailure: true } }, 'scan-ok');
      assert.deepStrictEqual(cfg.unknownKeys, []);
      assert.strictEqual(cfg.getUnknownKeysCheck(), null);
    });
  });
});
