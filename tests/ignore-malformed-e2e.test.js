'use strict';

// =============================================================================
// A malformed .gatetestignore must never turn a BLOCKED scan into a PASSED one.
// (stress run 2026-10-21, Doctrine #1 "reports success while doing nothing")
//
// Positive control FIRST: the fixture really does block (planted eval()), and a
// VALID ignore line really does clear it — otherwise "still BLOCKED" below
// would be a probe reporting silence from a broken fixture (Doctrine #3).
// =============================================================================

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const CLI = path.join(__dirname, '..', 'bin', 'gatetest.js');

function scan(root) {
  const r = spawnSync(process.execPath, [CLI, '--module', 'codeQuality', '--format', 'json', '--project', root], {
    encoding: 'utf8',
    timeout: 90000,
    env: { ...process.env, GATETEST_NO_TELEMETRY: '1', GATETEST_REPORT_SIGNING_KEY: '' },
  });
  let json = null;
  try { json = JSON.parse(r.stdout); } catch { /* asserted by callers */ }
  return { status: r.status, json, stderr: r.stderr, stdout: r.stdout };
}

describe('malformed .gatetestignore end to end', () => {
  let root;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-ignore-e2e-'));
    fs.writeFileSync(path.join(root, 'package.json'), '{"name":"fixture","version":"1.0.0"}\n');
    fs.writeFileSync(path.join(root, 'app.js'), 'function run(code) {\n  return eval(code);\n}\nmodule.exports = run;\n'); // gluecron:allow-static-scan — planted fixture text written to a temp file for GateTest to detect, never executed here
  });
  afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

  it('control: with no ignore file the planted eval() blocks the gate', () => {
    const { status, json } = scan(root);
    assert.ok(json, 'scan printed JSON');
    assert.equal(json.gateStatus, 'BLOCKED');
    assert.equal(status, 1);
    assert.deepEqual(json.ignoreWarnings, []);
  });

  it('control: a VALID ignore line does clear it (so the fixture can tell the difference)', () => {
    fs.writeFileSync(path.join(root, '.gatetestignore'), 'codeQuality\n');
    const { json } = scan(root);
    assert.equal(json.gateStatus, 'PASSED');
    assert.deepEqual(json.ignoreWarnings, []);
  });

  for (const bad of ['[[[', ':::', '@@@', '*:*:*@']) {
    it(`"${bad}" alone leaves the gate BLOCKED and says the line did nothing`, () => {
      fs.writeFileSync(path.join(root, '.gatetestignore'), `${bad}\n`);
      const { status, json, stdout } = scan(root);
      assert.ok(json, `scan printed JSON: ${stdout.slice(0, 200)}`);
      assert.equal(json.gateStatus, 'BLOCKED', `${bad} must not suppress the finding`);
      assert.equal(status, 1);
      assert.equal(json.issues.length > 0, true, 'the eval() finding is still reported');
      assert.equal(json.ignoreWarnings.length, 1);
      assert.equal(json.ignoreWarnings[0].file, '.gatetestignore');
      assert.equal(json.ignoreWarnings[0].line, 1);
      assert.equal(json.ignoreWarnings[0].text, bad);
    });
  }

  it('the console names the file, the line and the text', () => {
    fs.writeFileSync(path.join(root, '.gatetestignore'), '# ours\n[[[\n');
    const r = spawnSync(process.execPath, [CLI, '--module', 'codeQuality', '--project', root], {
      encoding: 'utf8',
      timeout: 90000,
      env: { ...process.env, GATETEST_NO_TELEMETRY: '1' },
    });
    const out = `${r.stdout}\n${r.stderr}`;
    assert.match(out, /GATE: BLOCKED/);
    assert.match(out, /\.gatetestignore line 2 ignored[^\n]*: \[\[\[/);
  });

  it('the on-disk report carries the warning in summary and provenance', () => {
    fs.writeFileSync(path.join(root, '.gatetestignore'), '[[[\n');
    scan(root);
    const report = JSON.parse(fs.readFileSync(path.join(root, '.gatetest', 'reports', 'gatetest-report-latest.json'), 'utf8'));
    assert.equal(report.summary.ignoreWarnings.length, 1);
    assert.equal(report.provenance.suppression.ignoreWarnings[0].text, '[[[');
  });

  it('a valid line beside a malformed one still suppresses, and the bad one still warns', () => {
    fs.writeFileSync(path.join(root, '.gatetestignore'), '[[[\ncodeQuality\n');
    const { json } = scan(root);
    assert.equal(json.gateStatus, 'PASSED');
    assert.equal(json.ignoreWarnings.length, 1);
    assert.equal(json.ignoreWarnings[0].line, 1);
  });

  it('ignoreFile in the JSON report counts lines, applied lines, and names unknown-module and matched-nothing lines', () => {
    fs.writeFileSync(path.join(root, '.gatetestignore'), 'codeQuality\ncodeQualty\ncodeQuality:no-such-rule\n[[[\n');
    const { json } = scan(root);
    assert.equal(json.gateStatus, 'PASSED');
    assert.equal(json.ignoreFile.path, '.gatetestignore');
    assert.equal(json.ignoreFile.lines, 4);
    assert.equal(json.ignoreFile.applied, 1);
    const why = Object.fromEntries(json.ignoreFile.warnings.map((w) => [w.text, w.reason]));
    assert.match(why.codeQualty, /unknown module/);
    assert.match(why['codeQuality:no-such-rule'], /matched no finding/);
    assert.ok(why['[[[']);
    assert.equal(json.ignoreFile.warnings.length, 3);
    assert.equal(json.ignoreWarnings.length, 3);
  });

  it('a path line is dead only when a file under it was read: unread path is not judged, read path with no finding is dead', () => {
    fs.mkdirSync(path.join(root, 'src'));
    fs.writeFileSync(path.join(root, 'src', 'clean.js'), 'module.exports = 1;\n');
    fs.writeFileSync(path.join(root, '.gatetestignore'), 'codeQuality\nnothere/**\nsrc/**\n');
    const { json } = scan(root);
    assert.deepEqual(json.ignoreFile.warnings.map((w) => w.text), ['src/**']);
    assert.deepEqual(json.ignoreFile.notJudged.map((w) => w.text), ['nothere/**']);
    assert.match(json.ignoreFile.notJudged[0].reason, /not judged/);
    assert.deepEqual(json.ignoreNotJudged.map((w) => w.text), ['nothere/**']);
    assert.deepEqual(json.ignoreWarnings.map((w) => w.text), ['src/**']);
  });
});
