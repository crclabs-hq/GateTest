'use strict';

// scripts/php-torture.js runs main() on load and exports nothing, so it is tested
// as a process. It resolves the CLI as ../bin/gatetest.js, so each run copies the
// script into a temp tree next to a stub CLI. The real engine is never started.

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const SCRIPT = path.resolve(__dirname, '..', 'scripts', 'php-torture.js');

const STUB_CLI = `'use strict';
const fs = require('node:fs');
const path = require('node:path');
const argv = process.argv.slice(2);
const project = argv[argv.indexOf('--project') + 1];
const modeFile = path.join(project, 'mode.txt');
const isFixture = !fs.existsSync(modeFile);
const mode = isFixture ? (process.env.STUB_FIXTURE_MODE || 'clean') : fs.readFileSync(modeFile, 'utf8');
const entry = { argv, project, telemetry: process.env.GATETEST_NO_TELEMETRY };
if (isFixture) {
  const files = fs.readdirSync(project);
  entry.fileCount = files.length;
  entry.allPhp = files.every((f) => f.endsWith('.php'));
  entry.totalBytes = files.reduce((n, f) => n + fs.statSync(path.join(project, f)).size, 0);
  entry.unplaced = files.some((f) => fs.readFileSync(path.join(project, f), 'utf8').includes('%1'));
  entry.first = fs.readFileSync(path.join(project, 'unit-0-0.php'), 'utf8');
}
fs.appendFileSync(process.env.STUB_LOG, JSON.stringify(entry) + '\\n');
if (mode === 'findings') process.exitCode = 1;
if (mode === 'exit2') process.exitCode = 2;
if (mode === 'trace') { process.stderr.write('TypeError: boom'); process.exitCode = 1; }
if (mode === 'oom') process.stderr.write('JavaScript heap out of memory');
if (mode === 'benign') process.stderr.write('warning: slow module');
if (mode === 'stdout-trace') process.stdout.write('TypeError: quoted in a finding');
if (mode === 'long') { process.stderr.write('x'.repeat(1000)); process.exitCode = 3; }
if (mode === 'signal') process.kill(process.pid, 'SIGKILL');
`;

let root;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-torture-test-'));
  fs.mkdirSync(path.join(root, 'scripts'));
  fs.mkdirSync(path.join(root, 'bin'));
  fs.copyFileSync(SCRIPT, path.join(root, 'scripts', 'php-torture.js'));
  fs.writeFileSync(path.join(root, 'bin', 'gatetest.js'), STUB_CLI);
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

function target(name, mode) {
  const dir = path.join(root, 'targets', name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'mode.txt'), mode);
  return dir;
}

function run(args, env = {}) {
  const log = path.join(root, 'stub.log');
  const r = spawnSync(process.execPath, [path.join(root, 'scripts', 'php-torture.js'), ...args], {
    cwd: root,
    encoding: 'utf8',
    timeout: 120000,
    env: { ...process.env, STUB_LOG: log, ...env },
  });
  assert.equal(r.status, 0, r.stderr);
  const calls = fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  return { doc: JSON.parse(r.stdout), stdout: r.stdout, calls };
}

describe('scripts/php-torture.js', () => {
  it('writes the same document to --out and stdout, creating parent directories', () => {
    const out = path.join(root, 'nested', 'deeper', 'result.json');
    const { doc, stdout } = run(['--out', out]);

    assert.equal(fs.readFileSync(out, 'utf8'), stdout);
    assert.equal(doc.node, process.version);
    assert.equal(doc.command, 'node bin/gatetest.js --module php --project <target> --no-artifacts');
    assert.ok(!Number.isNaN(Date.parse(doc.generatedAt)));
  });

  it('defaults the output to a dated file under artifacts/', () => {
    const { stdout } = run([]);
    const files = fs.readdirSync(path.join(root, 'artifacts'));

    assert.equal(files.length, 1);
    assert.match(files[0], /^php-torture-\d{4}-\d{2}-\d{2}\.json$/);
    assert.equal(fs.readFileSync(path.join(root, 'artifacts', files[0]), 'utf8'), stdout);
  });

  it('generates a PHP fixture of at least 1 MiB, then removes it', () => {
    const { doc, calls } = run([]);
    const [fixture] = calls;

    assert.equal(calls.length, 1);
    assert.ok(doc.fixtureBytes >= 1024 * 1024);
    assert.ok(doc.fixtureBytes < 1024 * 1024 + 2048, 'stops once the size target is reached');
    assert.equal(fixture.totalBytes, doc.fixtureBytes);
    assert.ok(fixture.fileCount > 200);
    assert.equal(fixture.allPhp, true);
    assert.equal(fixture.unplaced, false);
    assert.match(fixture.first, /^<\?php\n/);
    assert.match(fixture.first, /namespace Torture\\N0;/);
    assert.match(fixture.first, /final readonly class Point0 /);
    assert.equal(fs.existsSync(path.dirname(fixture.project)), false);
  });

  it('reports PASSED with only the fixture and hides its temp path', () => {
    const { doc } = run([]);

    assert.equal(doc.status, 'PASSED');
    assert.equal(doc.crashes, 0);
    assert.equal(doc.runs.length, 1);
    assert.equal(doc.runs[0].name, 'php84-1mb-fixture');
    assert.equal(doc.runs[0].project, '<generated>');
    assert.equal(doc.runs[0].exit, 0);
    assert.ok(doc.runs[0].ms >= 0);
  });

  it('runs the CLI with the php module, no artifacts and telemetry off', () => {
    const dir = target('plugin', 'clean');
    const { doc, calls } = run(['--targets', `plugin=${dir}`]);

    assert.deepEqual(calls[0].argv, ['--module', 'php', '--project', dir, '--no-artifacts']);
    assert.ok(calls.every((c) => c.telemetry === '1'));
    assert.equal(doc.runs[0].project, dir);
  });

  it('does not treat exit 1, benign stderr or trace text on stdout as a crash', () => {
    const targets = ['findings', 'benign', 'stdout-trace'].map((m) => `${m}=${target(m, m)}`);
    const { doc } = run(['--targets', targets.join(',')]);

    assert.deepEqual(doc.runs.slice(0, 3).map((r) => r.exit), [1, 0, 0]);
    assert.ok(doc.runs.every((r) => r.crashed === false && r.stderrHead === ''));
    assert.equal(doc.crashes, 0);
    assert.equal(doc.status, 'PASSED');
  });

  it('counts exit above 1 and crash traces on stderr as FAILED', () => {
    const targets = ['exit2', 'trace', 'oom'].map((m) => `${m}=${target(m, m)}`);
    const { doc } = run(['--targets', targets.join(',')]);

    assert.deepEqual(doc.runs.slice(0, 3).map((r) => r.crashed), [true, true, true]);
    assert.equal(doc.runs[1].stderrHead, 'TypeError: boom');
    assert.equal(doc.crashes, 3);
    assert.equal(doc.status, 'FAILED');
  });

  it('records a signal kill as a crash', { skip: process.platform === 'win32' }, () => {
    const { doc } = run(['--targets', `killed=${target('killed', 'signal')}`]);

    assert.equal(doc.runs[0].signal, 'SIGKILL');
    assert.equal(doc.runs[0].exit, null);
    assert.equal(doc.runs[0].crashed, true);
    assert.equal(doc.status, 'FAILED');
  });

  it('truncates the stderr excerpt to 400 characters', () => {
    const { doc } = run(['--targets', `noisy=${target('noisy', 'long')}`]);

    assert.equal(doc.runs[0].stderrHead, 'x'.repeat(400));
  });

  it('reports FAILED when only the generated fixture crashes', () => {
    const { doc } = run([], { STUB_FIXTURE_MODE: 'exit2' });

    assert.equal(doc.crashes, 1);
    assert.equal(doc.status, 'FAILED');
  });

  it('marks missing or malformed targets NOT CHECKED without running them', () => {
    const missing = path.join(root, 'absent');
    const { doc, calls } = run(['--targets', `gone=${missing},nodir`]);

    assert.deepEqual(doc.runs[0], { name: 'gone', status: 'NOT CHECKED', reason: `target not fetched: ${missing}` });
    assert.equal(doc.runs[1].name, 'nodir');
    assert.equal(doc.runs[1].status, 'NOT CHECKED');
    assert.equal(calls.length, 1, 'only the fixture reaches the CLI');
    assert.equal(doc.status, 'NOT CHECKED');
  });

  it('keeps the overall status NOT CHECKED but still counts crashes', () => {
    const bad = target('bad', 'exit2');
    const { doc } = run(['--targets', `bad=${bad},gone=${path.join(root, 'absent')}`]);

    assert.equal(doc.crashes, 1);
    assert.equal(doc.status, 'NOT CHECKED');
  });
});
