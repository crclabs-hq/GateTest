'use strict';

// =============================================================================
// File-size ceiling for content-scanned source (stress run 2026-10-21).
//
// A single 50 MB .js file cost 154 s and 4.4 GB RSS; a 5 MB minified bundle ~6 s
// and ~640 MB. The ceiling (default 1 MiB, `.gatetest.json` `maxFileSize`) keeps
// that cost bounded, and a file over it is REPORTED as
//   not checked: <path> (<size>) exceeds <limit>
// in the console and the JSON report — never silently skipped (Doctrine #1, #6).
//
// Controls: an over-limit file produces the notice and the scan finishes; a
// normal-size file with a planted eval() / AWS key is still caught in the SAME
// scan; the override brings the big file back; a file exactly at the limit and
// an image over it are both still read.
// =============================================================================

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const {
  ScanLimits, resolveMaxFileBytes, describeNotChecked, DEFAULT_MAX_FILE_BYTES,
} = require('../src/core/scan-limits');

const CLI = path.join(__dirname, '..', 'bin', 'gatetest.js');
const MB = 1024 * 1024;

function writeSized(file, bytes, line) {
  const unit = `${line}\n`;
  fs.writeFileSync(file, unit.repeat(Math.ceil(bytes / unit.length)).slice(0, bytes));
}

describe('resolveMaxFileBytes', () => {
  it('defaults to 1 MiB when unset', () => {
    assert.deepStrictEqual(resolveMaxFileBytes(undefined), { bytes: DEFAULT_MAX_FILE_BYTES, source: 'default', warning: null });
    assert.strictEqual(DEFAULT_MAX_FILE_BYTES, MB);
  });

  it('reads bytes, size strings, and 0 / "off" as no ceiling', () => {
    assert.strictEqual(resolveMaxFileBytes(5000).bytes, 5000);
    assert.strictEqual(resolveMaxFileBytes('4mb').bytes, 4 * MB);
    assert.strictEqual(resolveMaxFileBytes('512 KiB').bytes, 512 * 1024);
    assert.strictEqual(resolveMaxFileBytes(0).bytes, Infinity);
    assert.strictEqual(resolveMaxFileBytes('off').bytes, Infinity);
    assert.strictEqual(resolveMaxFileBytes('4mb').source, 'config');
  });

  it('a value that is not a size falls back to the default and SAYS so', () => {
    const r = resolveMaxFileBytes('lots');
    assert.strictEqual(r.bytes, DEFAULT_MAX_FILE_BYTES);
    assert.match(r.warning, /maxFileSize "lots" is not a size/);
    assert.ok(resolveMaxFileBytes(-5).warning);
  });
});

describe('ScanLimits.admit', () => {
  let tmp;
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-limits-')); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  it('refuses a file over the ceiling, records the sentence, and admits one at the ceiling', () => {
    const at = path.join(tmp, 'at.js');
    const over = path.join(tmp, 'sub', 'over.js');
    fs.mkdirSync(path.dirname(over));
    fs.writeFileSync(at, 'x'.repeat(1000));
    fs.writeFileSync(over, 'x'.repeat(1001));
    const lim = new ScanLimits({ maxFileSize: 1000, projectRoot: tmp });
    assert.strictEqual(lim.admit(at, tmp), true, 'exactly at the limit is read');
    assert.strictEqual(lim.admit(over, tmp), false);
    assert.strictEqual(lim.admit(over, tmp), false, 'asking twice records once');
    const nc = lim.notChecked();
    assert.strictEqual(nc.length, 1);
    assert.strictEqual(nc[0].path, 'sub/over.js');
    assert.strictEqual(nc[0].message, 'not checked: sub/over.js (1001 B) exceeds 1000 B');
    assert.deepStrictEqual(lim.filter([at, over], tmp), [at]);
  });

  it('images and other assets are not subject to the ceiling (performance measures them)', () => {
    const img = path.join(tmp, 'hero.png');
    fs.writeFileSync(img, Buffer.alloc(5000));
    const lim = new ScanLimits({ maxFileSize: 1000, projectRoot: tmp });
    assert.strictEqual(lim.admit(img, tmp), true);
    assert.deepStrictEqual(lim.notChecked(), []);
  });

  it('0 removes the ceiling; an unreadable path is left to the reader that opens it', () => {
    const big = path.join(tmp, 'big.js');
    fs.writeFileSync(big, 'x'.repeat(5000));
    assert.strictEqual(new ScanLimits({ maxFileSize: 0 }).admit(big, tmp), true);
    assert.strictEqual(new ScanLimits({ maxFileSize: 10 }).admit(path.join(tmp, 'missing.js'), tmp), true);
  });

  it('describeNotChecked caps the lines but never the count', () => {
    const list = Array.from({ length: 13 }, (_, i) => ({ path: `f${i}.js`, bytes: 2 * MB, limitBytes: MB, message: `not checked: f${i}.js (2.0 MB) exceeds 1.0 MB` }));
    const lines = describeNotChecked({ notChecked: list });
    assert.match(lines[0], /^Not checked: 13 file\(s\) over the 1\.0 MB size limit/);
    assert.match(lines[0], /maxFileSize/);
    assert.strictEqual(lines.length, 1 + 10 + 1);
    assert.match(lines[lines.length - 1], /and 3 more/);
    assert.deepStrictEqual(describeNotChecked({ notChecked: [] }), []);
  });
});

describe('end to end: a big file is reported not-checked, a normal file is still caught', () => {
  let root;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-limits-e2e-'));
    fs.writeFileSync(path.join(root, 'package.json'), '{"name":"fixture","version":"1.0.0"}\n');
    // Normal size, planted defects: an eval() and a live-shaped runtime-assembled key.
    const { crc32, base62x6 } = require('../src/core/live-credential-format');
    const ghBody = 'q7X2p9M4k8R3t6V1n5B0c9W2z4H7jL';
    const liveKey = `ghp_${ghBody}${base62x6(crc32(ghBody))}`;
    fs.writeFileSync(path.join(root, 'app.js'), `function run(code) {\n  return eval(code);\n}\nconst KEY = '${liveKey}';\nmodule.exports = { run, KEY };\n`); // gluecron:allow-static-scan — planted fixture text written to a temp file for GateTest to detect, never executed here
    // Over the default ceiling, carrying the SAME eval() on every line.
    writeSized(path.join(root, 'bundle.js'), Math.floor(1.5 * MB), 'function a(c){return eval(c)}'); // gluecron:allow-static-scan — planted fixture text written to a temp file for GateTest to detect, never executed here
  });
  afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

  function scan(mod, extra = []) {
    const r = spawnSync(process.execPath, [CLI, '--module', mod, '--format', 'json', '--project', root, ...extra], {
      encoding: 'utf8',
      timeout: 120000,
      maxBuffer: 64 * 1024 * 1024,
      env: { ...process.env, GATETEST_NO_TELEMETRY: '1', GATETEST_REPORT_SIGNING_KEY: '' },
    });
    let json = null;
    try { json = JSON.parse(r.stdout); } catch { /* asserted by callers */ }
    return { status: r.status, json, stdout: r.stdout, stderr: r.stderr };
  }

  it('codeQuality: the normal file blocks, the bundle is not read, and the JSON says so', () => {
    const { json, status } = scan('codeQuality', ['--no-enforce-standing']);
    assert.ok(json, 'scan printed JSON');
    assert.strictEqual(status, 1);
    assert.strictEqual(json.gateStatus, 'BLOCKED');
    const files = new Set(json.issues.map((i) => i.file));
    assert.ok(files.has('app.js'), `planted eval() in the normal file is caught: ${[...files]}`);
    assert.ok(![...files].some((f) => /bundle\.js/.test(f)), 'the over-limit file was not scanned');
    assert.strictEqual(json.notChecked.length, 1);
    assert.strictEqual(json.notChecked[0].path, 'bundle.js');
    assert.match(json.notChecked[0].message, /^not checked: bundle\.js \(1\.5 MB\) exceeds 1\.0 MB$/);
    assert.strictEqual(json.fileSizeLimit.bytes, MB);
    assert.strictEqual(json.fileSizeLimit.source, 'default');
  });

  it('secrets: a planted key in a normal-size file is still caught beside the not-checked bundle', () => {
    const { json } = scan('secrets');
    assert.ok(json.issues.some((i) => i.file === 'app.js' && i.severity === 'error'), `AWS key in app.js is caught: ${JSON.stringify(json.issues.map((i) => [i.file, i.severity]))}`);
    assert.deepStrictEqual(json.notChecked.filter((n) => n.kind === 'file-too-large').map((n) => n.path), ['bundle.js']);
    assert.ok(json.notChecked.some((n) => n.kind === 'partial' && n.module === 'secrets'), 'secrets git-history skip in a non-git dir is reported as partial not-checked');
  });

  it('the console prints the sentence, and the on-disk report and provenance carry it', () => {
    const r = spawnSync(process.execPath, [CLI, '--module', 'codeQuality', '--project', root], {
      encoding: 'utf8', timeout: 120000, env: { ...process.env, GATETEST_NO_TELEMETRY: '1' },
    });
    assert.match(r.stdout, /not checked: bundle\.js \(1\.5 MB\) exceeds 1\.0 MB/);
    assert.match(r.stdout, /Not checked: 1 file\(s\) over the 1\.0 MB size limit/);
    const report = JSON.parse(fs.readFileSync(path.join(root, '.gatetest', 'reports', 'gatetest-report-latest.json'), 'utf8'));
    assert.strictEqual(report.summary.notChecked[0].path, 'bundle.js');
    assert.deepStrictEqual(report.provenance.notChecked, [{ path: 'bundle.js', bytes: Math.floor(1.5 * MB), limitBytes: MB }]);
  });

  it('`.gatetest.json` maxFileSize brings the bundle back: it is scanned and nothing is not-checked', () => {
    fs.writeFileSync(path.join(root, '.gatetest.json'), '{ "maxFileSize": "4mb" }\n');
    const { json } = scan('codeQuality');
    assert.deepStrictEqual(json.notChecked, []);
    assert.strictEqual(json.fileSizeLimit.bytes, 4 * MB);
    assert.strictEqual(json.fileSizeLimit.source, 'config');
    assert.ok(json.issues.some((i) => /bundle\.js/.test(i.file)), 'the bundle is scanned under the override');
  });

  it('a maxFileSize that is not a size is reported, not silently defaulted', () => {
    fs.writeFileSync(path.join(root, '.gatetest.json'), '{ "maxFileSize": "lots" }\n');
    const r = spawnSync(process.execPath, [CLI, '--module', 'codeQuality', '--project', root], {
      encoding: 'utf8', timeout: 120000, env: { ...process.env, GATETEST_NO_TELEMETRY: '1' },
    });
    assert.match(r.stdout, /Warning: \.gatetest\.json maxFileSize "lots" is not a size/);
    assert.match(r.stdout, /not checked: bundle\.js/);
  });

  it('a 30 MB file finishes quickly with the notice instead of exhausting memory', () => {
    writeSized(path.join(root, 'huge.js'), 30 * MB, 'function a(c){return eval(c)}'); // gluecron:allow-static-scan — planted fixture text written to a temp file for GateTest to detect, never executed here
    const { json } = scan('codeQuality'); // spawnSync carries its own timeout: a hang fails there
    assert.ok(json.notChecked.some((n) => n.path === 'huge.js' && n.bytes === 30 * MB));
    assert.ok(json.issues.some((i) => i.file === 'app.js'), 'the normal file is still scanned');
  });
});
