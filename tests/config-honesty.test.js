/**
 * Config honesty: unknown `.gatetest.json` keys are reported (console header,
 * JSON `config.ignoredKeys`, doctor), with a nearest-key hint, and never
 * change the gate verdict or exit code.
 */
const { test, describe, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const { GateTestConfig } = require('../src/core/config.js');
const { editDistance, nearestKey, configIgnoredLine } = require('../src/core/config-keys.js');
const { inspectConfig, runDoctor } = require('../src/core/doctor.js');

let root;
const BIN = path.join(__dirname, '..', 'bin', 'gatetest.js');

function project(name, config) {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'index.js'), 'module.exports = 1;\n');
  if (config) fs.writeFileSync(path.join(dir, '.gatetest.json'), JSON.stringify(config));
  return dir;
}

function load(dir) {
  const orig = console.error;
  console.error = () => {};
  try { return new GateTestConfig(dir); } finally { console.error = orig; }
}

describe('config honesty', () => {
  before(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-cfg-honest-')); });
  after(() => { fs.rmSync(root, { recursive: true, force: true }); });

  test('edit distance counts a transposition as one edit', () => {
    assert.strictEqual(editDistance('modlues', 'modules'), 1);
    assert.strictEqual(nearestKey('modlues', ['thresholds', 'modules']), 'modules');
    assert.strictEqual(nearestKey('zzzzzz', ['thresholds', 'modules']), null);
  });

  test('CONTROL: known-only config prints no "not recognised" line', () => {
    const cfg = load(project('clean', { protected: true, telemetry: false, thresholds: { maxFileLength: 500 }, gate: { blockOnFailure: true } }));
    assert.deepStrictEqual(cfg.unknownKeys, []);
    assert.strictEqual(configIgnoredLine(cfg), null);
    assert.strictEqual(cfg.getUnknownKeysCheck(), null);
  });

  test('gating, rules and the typo modlues are all listed, the typo with a hint', () => {
    const cfg = load(project('bad', { gating: { mode: 'advisory' }, rules: {}, modlues: {} }));
    assert.deepStrictEqual([...cfg.unknownKeys].sort(), ['gating', 'modlues', 'rules']);
    assert.strictEqual(configIgnoredLine(cfg), 'config: 3 keys not recognised and ignored: gating, rules, modlues');
    const msg = cfg.getUnknownKeysCheck().message;
    assert.match(msg, /modlues \(did you mean "modules"\?\)/);
    assert.match(msg, /gating\.mode is not supported: this gate blocks on error-severity findings/);
    assert.match(msg, /--report-only/);
    assert.match(msg, /rules \(no equivalent in this version\)/);
  });

  test('nested unknown keys inside known sections carry dotted paths', () => {
    const cfg = load(project('nested', { gate: { blockOnFailur: true, autoFix: false }, reporting: { outputDir: 'x' } }));
    assert.deepStrictEqual(cfg.unknownKeys, ['gate.blockOnFailur']);
    assert.strictEqual(cfg.unknownKeyHints['gate.blockOnFailur'], 'gate.blockOnFailure');
  });

  test('thresholds are free-form: module-read names are not flagged', () => {
    const cfg = load(project('thr', { thresholds: { fanOutHigh: 40 } }));
    assert.deepStrictEqual(cfg.unknownKeys, []);
  });

  test('doctor lists the ignored keys; a clean config is ok', () => {
    const bad = inspectConfig(project('doc-bad', { rules: {}, modlues: {} }));
    assert.deepStrictEqual(bad.entries.map((e) => e.path), ['rules', 'modlues']);
    const clean = inspectConfig(project('doc-clean', { telemetry: false }));
    assert.deepStrictEqual(clean.entries, []);
  });

  test('doctor result carries the config line', async () => {
    const r = await runDoctor({ projectRoot: project('doc-run', { rules: {} }), probeAnthropic: false });
    assert.ok(r.lines.some((l) => l.kind === 'warn' && /not recognised and ignored/.test(l.line)));
  });

  function scan(dir) {
    return spawnSync(process.execPath, [BIN, '--module', 'syntax', '--format', 'json'], {
      cwd: dir,
      encoding: 'utf8', env: { ...process.env, GATETEST_NO_TELEMETRY: '1' }, timeout: 60000,
    });
  }

  test('JSON carries config.ignoredKeys; exit code and verdict are unchanged by unknown keys', () => {
    const a = scan(project('scan-clean', {}));
    const b = scan(project('scan-bad', { gating: { mode: 'advisory' }, rules: {}, modlues: {} }));
    const ja = JSON.parse(a.stdout);
    const jb = JSON.parse(b.stdout);
    assert.deepStrictEqual(ja.config.ignoredKeys, []);
    assert.deepStrictEqual([...jb.config.ignoredKeys].sort(), ['gating', 'modlues', 'rules']);
    assert.strictEqual(b.status, a.status);
    assert.strictEqual(jb.gateStatus, ja.gateStatus);
    assert.strictEqual(jb.exitCode, ja.exitCode);
  });

  test('console header prints the line only when keys are unrecognised', () => {
    const run = (dir) => spawnSync(process.execPath, [BIN, '--module', 'syntax'], {
      cwd: dir,
      encoding: 'utf8', env: { ...process.env, GATETEST_NO_TELEMETRY: '1', NO_COLOR: '1' }, timeout: 60000,
    });
    assert.match(run(project('hdr-bad', { rules: {} })).stdout, /config: 1 keys not recognised and ignored: rules/);
    assert.doesNotMatch(run(project('hdr-clean', {})).stdout, /not recognised/);
  });
});
