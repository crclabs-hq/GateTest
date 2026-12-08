'use strict';
/**
 * scripts/run-tests.js — the runner that cannot report success while doing
 * nothing. Control pairs: a passing file passes; a failing file fails the
 * suite with its `not ok` shown; a file that leaks a timer still finishes
 * (the runner ends it after the summary — this is what --test-force-exit
 * was for, and where it dropped tests); a file that exits before its summary
 * is a FAILURE, not a silent zero; a file with no tests is a failure.
 */
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');

const RUNNER = path.join(__dirname, '..', 'scripts', 'run-tests.js');
function writeIn(dir, rel, body) { const f = path.join(dir, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, body); return f; }
function runExec(cwd, files, extra = [], env = process.env, { timeout = 30000 } = {}) {
  return new Promise((resolve) => {
    execFile(process.execPath, [RUNNER, '--timeout', '5000', '--file-timeout', '20000', ...extra, ...files], { cwd, encoding: 'utf-8', env, timeout }, (error, stdout = '', stderr = '') => {
      const code = error ? (typeof error.code === 'number' ? error.code : null) : 0;
      resolve({ code, out: stdout + stderr, stdout, stderr, error: error && typeof error.code !== 'number' ? error : null });
    });
  });
}
const line = (out, key) => { const m = new RegExp(`^# ${key} (\\d+)$`, 'm').exec(out); return m ? Number(m[1]) : null; };
// The runner's own wall clock for the whole run — asserting on it instead
// of a clock read in this file keeps the "did not hang" bound honest without
// a fake timer, which would defeat a test about real child processes.
const seconds = (out) => { const m = /^# duration_s ([\d.]+)$/m.exec(out); return m ? Number(m[1]) : Infinity; };

describe('scripts/run-tests.js — every file must report its summary', { concurrency: 4 }, () => {
  let root, passing, failing, leaking, exiting, empty;
  const run = (files, extra = [], env = process.env) => runExec(root, files, extra, env);
  before(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-runner-'));
    const write = (rel, body) => writeIn(root, rel, body);
    passing = write('t/pass.test.js', "const { test } = require('node:test'); const assert = require('node:assert');\ntest('one', () => assert.ok(true));\ntest('two', () => assert.ok(true));\n");
    failing = write('t/fail.test.js', "const { test } = require('node:test'); const assert = require('node:assert');\ntest('good', () => assert.ok(true));\ntest('bad', () => assert.strictEqual(1, 2));\n");
    // A leaked interval keeps the child's event loop alive. Node <=22 then
    // cancels the file itself after --test-timeout and prints the summary,
    // and the runner ends the child after it. Node 24 bounds only the tests
    // INSIDE the file (measured 2026-09-14: no summary, ever), so the file
    // runs into the runner's file timeout — where the runner ends the TEST
    // process and reads the summary the parent then prints, green test
    // included. The assertions below are the contract both paths meet.
    leaking = write('t/leak.test.js', "const { test } = require('node:test'); const assert = require('node:assert');\nsetInterval(() => {}, 1000);\ntest('leaky but green', () => assert.ok(true));\n");
    // A file still running at the runner's file timeout (a test that never
    // ends, with --test-timeout too long to catch it). The runner ends the
    // TEST process and reads the summary its parent then prints — the file
    // failed, the tests before it counted — or, if the parent prints nothing
    // either, reports the file as NOT finished. Both are the failure that
    // --test-force-exit produced silently from the other side (it exited the
    // parent early and counted what it had, exit 0).
    exiting = write('t/hang.test.js', "const { test } = require('node:test');\ntest('first', () => {});\ntest('slow', async () => { await new Promise((r) => setTimeout(r, 30000)); });\n");
    // Node reports the file ITSELF as its one passing test (`ok 1 - <path>`),
    // and the TAP reporter escapes the path's backslashes on Windows — the
    // runner has to unescape before it can tell that entry from a real test.
    empty = write('t/empty.test.js', "'use strict';\nmodule.exports = 1;\n");
  });
  after(() => fs.rmSync(root, { recursive: true, force: true }));

  it('POSITIVE CONTROL — a passing file: exit 0, its tests counted, SUITE: PASSED', async () => {
    const { code, out } = await run([passing]);
    assert.strictEqual(code, 0, out);
    assert.strictEqual(line(out, 'tests'), 2);
    assert.strictEqual(line(out, 'pass'), 2);
    assert.match(out, /SUITE: PASSED/);
  });

  it('a failing file fails the suite and its `not ok` is shown', async () => {
    const { code, out } = await run([passing, failing]);
    assert.strictEqual(code, 1, out);
    assert.strictEqual(line(out, 'fail'), 1);
    assert.match(out, /not ok 2 - bad/);
    assert.match(out, /SUITE: FAILED — 1 of 2 file\(s\)/);
  });

  it('a file that leaks a timer is a failure with the leak named, its green test still counted, and the runner does not hang on it', async () => {
    // --test-timeout 3 s is where Node <=22 cancels the file; the 6 s file
    // timeout is where the runner steps in on Node 24. Either way the
    // leaked interval (alive for ever) is not waited on.
    const { code, out } = await run([leaking], ['--timeout', '3000', '--file-timeout', '6000']);
    assert.strictEqual(code, 1, out);
    assert.strictEqual(line(out, 'pass'), 1, 'the green test inside it is still counted');
    assert.strictEqual(line(out, 'fail') + line(out, 'cancelled'), 1, 'the file itself is the one failure');
    assert.strictEqual(line(out, 'files that did not finish'), 0, 'its summary was read');
    assert.match(out, /leaked timer, socket or child/);
    assert.ok(seconds(out) < 15, `must not wait for the leaked interval (${seconds(out)} s)`);
  });

  it('NEGATIVE CONTROL — a file still running at the file timeout is a failure, not a silent partial count', async () => {
    const { code, out } = await run([passing, exiting], ['--timeout', '60000', '--file-timeout', '3000']);
    assert.strictEqual(code, 1, out);
    assert.match(out, /hang\.test\.js: (did not finish within the file timeout|.*still running at the file timeout)/);
    assert.doesNotMatch(out, /SUITE: PASSED/);
    // Whichever way it was reported, the file is either uncounted and said
    // so, or counted with itself as the failure — never a green partial.
    const unfinished = line(out, 'files that did not finish');
    assert.ok(unfinished === 1 || line(out, 'fail') + line(out, 'cancelled') >= 1, out);
    assert.strictEqual(line(out, 'pass') <= 3, true, 'the test that never ended is not a pass');
    assert.ok(seconds(out) < 20, `ended at the file timeout (${seconds(out)} s)`);
  });

  it('a file that reports zero tests is a failure', async () => {
    const { code, out } = await run([empty]);
    assert.strictEqual(code, 1, out);
    assert.match(out, /reported zero tests/);
  });
});

// The temp-dir guard (2026-10-25: one full run left 307 entries in a fresh
// TMPDIR; ~55,000 had piled up in /tmp and once filled the disk). Each file
// runs with its own TMPDIR; what it leaves there fails the file, and the
// runner removes it either way. Measured with the runner's own TMPDIR set to
// a fresh dir: after the run it must be EMPTY, leak or no leak.
describe('scripts/run-tests.js — a file that leaves temp entries behind fails, and /tmp stays clean', { concurrency: 4 }, () => {
  let root, outer, tidy, leaky, cached;
  const fresh = () => fs.mkdtempSync(path.join(outer, 't'));
  const envWithTmp = (dir) => ({ ...process.env, TMPDIR: dir, TMP: dir, TEMP: dir });
  const run = (files, extra = [], env = process.env) => runExec(root, files, extra, env);
  before(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-runner-tmp-'));
    outer = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-runner-outer-'));
    const head = "const { test } = require('node:test'); const fs = require('fs'); const os = require('os'); const path = require('path');\n";
    tidy = writeIn(root, 't/tidy.test.js', `${head}test('cleans up', () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-tidy-')); fs.rmSync(d, { recursive: true }); });\n`);
    leaky = writeIn(root, 't/leaky.test.js', `${head}test('forgets', () => { fs.mkdtempSync(path.join(os.tmpdir(), 'gt-leaky-')); fs.writeFileSync(path.join(os.tmpdir(), 'gt-stray.json'), '{}'); });\n`);
    cached = writeIn(root, 't/cached.test.js', `${head}test('a shared cache', () => { fs.mkdirSync(path.join(os.tmpdir(), 'node-compile-cache')); });\n`);
  });
  after(() => { fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(outer, { recursive: true, force: true }); });

  it('POSITIVE CONTROL — a file that removes its temp dir passes, and the TMPDIR is empty afterwards', async () => {
    const tmp = fresh();
    const { code, out } = await run([tidy], [], envWithTmp(tmp));
    assert.strictEqual(code, 0, out);
    assert.strictEqual(line(out, 'files that left temp entries'), 0, out);
    assert.deepStrictEqual(fs.readdirSync(tmp), [], 'the runner removed its own per-file temp dirs');
  });

  it('NEGATIVE CONTROL — a file that leaves a dir and a file in os.tmpdir() fails with both named, and they do not reach the real TMPDIR', async () => {
    const tmp = fresh();
    const { code, out } = await run([tidy, leaky], [], envWithTmp(tmp));
    assert.strictEqual(code, 1, out);
    assert.match(out, /leaky\.test\.js: left 2 entries in its temp dir \(gt-leaky-\w{6}, gt-stray\.json\)/);
    assert.doesNotMatch(out, /tidy\.test\.js:/);
    assert.strictEqual(line(out, 'files that left temp entries'), 1);
    assert.strictEqual(line(out, 'pass'), 2, 'the leak is the failure, not the tests');
    assert.deepStrictEqual(fs.readdirSync(tmp), [], 'removed by the runner even though the file leaked');
  });

  it('an allow-listed name (node-compile-cache) is not a leak, and is still removed', async () => {
    const tmp = fresh();
    const { code, out } = await run([cached], [], envWithTmp(tmp));
    assert.strictEqual(code, 0, out);
    assert.deepStrictEqual(fs.readdirSync(tmp), []);
  });

  it('the per-file TMPDIR and the runner root can be passed through by another account (0711): initdb as `postgres` under a root run', { skip: process.platform === 'win32' && 'no POSIX modes' }, async () => {
    const probe = writeIn(root, 't/mode.test.js', "const { test } = require('node:test'); const assert = require('node:assert'); const fs = require('fs'); const os = require('os'); const path = require('path');\n"
      + "test('modes', () => { for (const d of [os.tmpdir(), path.dirname(os.tmpdir())]) { const m = fs.statSync(d).mode & 0o777; assert.strictEqual(m & 0o011, 0o011, `${d} is ${m.toString(8)}: others cannot traverse it`); assert.strictEqual(m & 0o044, 0, `${d} is ${m.toString(8)}: listable by others`); } });\n");
    const tmp = fresh();
    const { code, out } = await run([probe], [], envWithTmp(tmp));
    assert.strictEqual(code, 0, out);
    assert.strictEqual(line(out, 'pass'), 1, out);
  });

  it('--shared-tmp turns isolation and the check off: the file sees the caller TMPDIR', async () => {
    const tmp = fresh();
    const { code, out } = await run([leaky], ['--shared-tmp'], envWithTmp(tmp));
    assert.strictEqual(code, 0, out);
    assert.strictEqual(line(out, 'files that left temp entries'), null);
    assert.ok(fs.readdirSync(tmp).includes('gt-stray.json'), 'the leak landed where the caller pointed TMPDIR');
  });

  it('shares a runner-owned NODE_COMPILE_CACHE across files outside per-file TMPDIR and cleans it up', async () => {
    const record = writeIn(root, 't/cc-a.test.js', "const { test } = require('node:test'); const assert = require('node:assert'); const os = require('os'); const path = require('path');\n"
      + "test('compile cache is outside per-file tmpdir', () => {\n"
      + "  const cc = process.env.NODE_COMPILE_CACHE;\n"
      + "  assert.ok(cc && cc.length > 0, 'NODE_COMPILE_CACHE must be set');\n"
      + "  assert.notStrictEqual(path.resolve(cc), path.resolve(os.tmpdir()));\n"
      + "  assert.ok(!path.resolve(cc).startsWith(path.resolve(os.tmpdir()) + path.sep), 'must not live inside per-file TMPDIR');\n"
      + "});\n");
    const tmp = fresh();
    const cleanEnv = { ...envWithTmp(tmp) };
    delete cleanEnv.NODE_COMPILE_CACHE;
    delete cleanEnv.NODE_DISABLE_COMPILE_CACHE;
    const { code, out } = await run([record], [], cleanEnv);
    assert.strictEqual(code, 0, out);
    assert.strictEqual(line(out, 'files that left temp entries'), 0, out);
    assert.deepStrictEqual(fs.readdirSync(tmp), [], 'shared compile cache is cleaned up with tmpRoot');

    // Control: an explicit caller NODE_COMPILE_CACHE is preserved
    const customDir = fresh();
    const customCheck = writeIn(root, 't/cc-custom.test.js', "const { test } = require('node:test'); const assert = require('node:assert');\n"
      + `test('preserves caller cache', () => assert.strictEqual(process.env.NODE_COMPILE_CACHE, ${JSON.stringify(customDir)}));\n`);
    const r2 = await run([customCheck], [], { ...envWithTmp(tmp), NODE_COMPILE_CACHE: customDir });
    assert.strictEqual(r2.code, 0, r2.out);
  });
});

// A skip is never silent: every result with a SKIP directive is listed under
// the totals with its file, its test path and its reason. Node's own
// `# skipped` count leaves skipped SUITES out (a describe with { skip } hides
// its tests and counts 0) and never said which tests did not run — the merge
// gate's `# skipped 5` (run 453) hid three real-browser tests for weeks.
const { skipsFromTap, renderSkips, timingsRecords, renderSlowest } = require('../scripts/run-tests.js');

describe('scripts/run-tests.js — every skipped test is listed with its reason', () => {
  it('skipsFromTap reads top-level, nested and suite skips, with the test path and the reason', () => {
    const tap = [
      'TAP version 13',
      '# Subtest: a',
      'ok 1 - a # SKIP r1',
      '  ---',
      "  type: 'test'",
      '  ...',
      '# Subtest: d',
      '    # Subtest: c',
      '    ok 1 - c # SKIP no browser: chromium.launch failed',
      '    # Subtest: e',
      '    ok 2 - e',
      'ok 2 - d',
      '# Subtest: d2',
      'ok 3 - d2 # SKIP r4',
      '  ---',
      '  duration_ms: 0.1',
      "  type: 'suite'",
      '  ...',
      '# skipped 2',
    ];
    assert.deepStrictEqual(skipsFromTap(tap), [
      { name: 'a', reason: 'r1', suite: false },
      { name: 'd › c', reason: 'no browser: chromium.launch failed', suite: false },
      { name: 'd2', reason: 'r4', suite: true },
    ]);
  });

  it('NEGATIVE CONTROL — a passing test whose NAME says SKIP, an escaped \\# SKIP, stderr lines and a TODO are not skips', () => {
    const tap = [
      '# Subtest: parseReviewOutput — SKIP marker',
      'ok 1 - parseReviewOutput — SKIP marker',
      '# Subtest: literal \\# SKIP in a name',
      'ok 2 - literal \\# SKIP in a name',
      'stderr: ok 3 - x # SKIP from stderr',
      'ok 4 - later # TODO not yet',
    ];
    assert.deepStrictEqual(skipsFromTap(tap), []);
  });

  it('a bare `# SKIP` reads "(no reason given)", and the suite flag does not leak to the next result', () => {
    const tap = ['ok 1 - x # SKIP', 'ok 2 - y', "  type: 'suite'"];
    assert.deepStrictEqual(skipsFromTap(tap), [{ name: 'x', reason: '(no reason given)', suite: false }]);
  });

  it('renderSkips lists one row per skip under a count, and says 0 when nothing skipped', () => {
    const out = renderSkips([{ file: 'tests/a.test.js', lines: ['ok 1 - a # SKIP r1'] }, { file: 'tests/b.test.js', lines: ['ok 1 - b'] }]);
    assert.match(out, /^# skipped tests listed 1 \(/);
    assert.match(out, /^# {3}tests\/a\.test\.js › a — r1$/m);
    assert.strictEqual(renderSkips([{ file: 'tests/b.test.js', lines: ['ok 1 - b'] }]), '# skipped tests listed 0\n');
  });

  describe('end to end through the runner', { concurrency: 2 }, () => {
    let dir;
    before(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-runner-skips-')); });
    after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const runIn = (files) => runExec(dir, files);

    it('a file with a skipped test, a skipped suite and a runtime t.skip: exit 0, all three listed with their reasons, though Node counts 2', async () => {
      const f = path.join(dir, 'skips.test.js');
      fs.writeFileSync(f, "const { test, describe, it } = require('node:test');\n"
        + "test('static', { skip: 'needs a GPU' }, () => {});\n"
        + "describe('group', { skip: 'no network here' }, () => { it('inner', () => {}); });\n"
        + "test('runtime', (t) => t.skip('no browser: chromium.launch failed'));\n"
        + "test('runs', () => {});\n");
      const { code, out } = await runIn([f]);
      assert.strictEqual(code, 0, out);
      assert.strictEqual(line(out, 'skipped'), 2, 'Node does not count the skipped suite — the reason the list exists');
      assert.match(out, /# skipped tests listed 3 /);
      assert.match(out, /skips\.test\.js › static — needs a GPU$/m);
      assert.match(out, /skips\.test\.js › group \[suite: none of its tests ran\] — no network here$/m);
      assert.match(out, /skips\.test\.js › runtime — no browser: chromium\.launch failed$/m);
      assert.ok(out.indexOf('# skipped tests listed') < out.indexOf('SUITE: PASSED'), 'the list sits in the summary, before the verdict line');
    });

    it('POSITIVE CONTROL — a file with no skips lists none', async () => {
      const f = path.join(dir, 'plain.test.js');
      fs.writeFileSync(f, "const { test } = require('node:test');\ntest('runs', () => {});\n");
      const { code, out } = await runIn([f]);
      assert.strictEqual(code, 0, out);
      assert.match(out, /^# skipped tests listed 0$/m);
    });
  });
});

describe('scripts/run-tests.js — --timings writes one { file, ms, status } record per file', () => {
  const result = (file, over = {}) => ({ file, ms: 10, finished: true, tests: 1, named: 1, pass: 1, fail: 0, cancelled: 0, tmpLeft: [], ...over });

  it('timingsRecords: pass, fail, unfinished and a temp-entry leak each get their status, in run order', () => {
    const records = timingsRecords([
      result('tests/a.test.js', { ms: 120 }),
      result('tests/b.test.js', { ms: 4000, fail: 1, pass: 0 }),
      result('tests/c.test.js', { ms: 900000, finished: false, tests: 0, named: 0, pass: 0 }),
      result('tests/d.test.js', { ms: 30, tmpLeft: ['leftover'] }),
      result('tests/e.test.js', { ms: 5, tests: 0, named: 0 }),
    ]);
    assert.deepStrictEqual(records, [
      { file: 'tests/a.test.js', ms: 120, status: 'pass' },
      { file: 'tests/b.test.js', ms: 4000, status: 'fail' },
      { file: 'tests/c.test.js', ms: 900000, status: 'unfinished' },
      { file: 'tests/d.test.js', ms: 30, status: 'fail' },
      { file: 'tests/e.test.js', ms: 5, status: 'fail' },
    ]);
  });

  it('renderSlowest: slowest first, capped at n, a status shown only when the file is not a pass; 0 prints nothing', () => {
    const records = [
      { file: 'tests/a.test.js', ms: 120, status: 'pass' },
      { file: 'tests/b.test.js', ms: 4000, status: 'fail' },
      { file: 'tests/c.test.js', ms: 50, status: 'pass' },
    ];
    const out = renderSlowest(records, 2);
    assert.match(out, /^# slowest 2 of 3 file\(s\)/);
    const rows = out.split('\n').filter((l) => l.startsWith('#   '));
    assert.strictEqual(rows.length, 2);
    assert.match(rows[0], /4000 ms {2}\[fail\] tests\/b\.test\.js$/);
    assert.match(rows[1], /120 ms {2}tests\/a\.test\.js$/);
    assert.strictEqual(renderSlowest(records, 0), '');
  });

  describe('end to end through the runner', { concurrency: 4 }, () => {
    let dir, good, bad;
    before(() => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-runner-timings-'));
      good = path.join(dir, 'good.test.js');
      bad = path.join(dir, 'bad.test.js');
      fs.writeFileSync(good, "const { test } = require('node:test');\ntest('ok', () => {});\n");
      fs.writeFileSync(bad, "const { test } = require('node:test'); const assert = require('node:assert');\ntest('no', () => assert.strictEqual(1, 2));\n");
    });
    after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const runWith = async (extra, files = [good, bad]) => {
      const r = await runExec(dir, files, extra);
      return { code: r.code, out: r.stdout, err: r.stderr };
    };

    it('POSITIVE CONTROL — the file holds one record per test file with the right status and a real duration, and --slowest prints them', async () => {
      const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-runner-timings-out-'));
      try {
        const out = path.join(outDir, 'nested', 'timings.json');
        const r = await runWith(['--timings', out, '--slowest', '5']);
        assert.strictEqual(r.code, 1, 'the failing file still fails the suite');
        const records = JSON.parse(fs.readFileSync(out, 'utf-8'));
        assert.strictEqual(records.length, 2);
        assert.deepStrictEqual(records.map((x) => [path.basename(x.file), x.status]).sort(), [['bad.test.js', 'fail'], ['good.test.js', 'pass']]);
        for (const x of records) assert.ok(Number.isInteger(x.ms) && x.ms > 0, `${x.file}: ms is a measured duration, not a placeholder`);
        assert.match(r.out, /^# slowest 2 of 2 file\(s\)/m);
        assert.ok(r.out.indexOf('# slowest') < r.out.indexOf('SUITE: FAILED'), 'the list sits before the verdict line');
      } finally { fs.rmSync(outDir, { recursive: true, force: true }); }
    });

    it('NEGATIVE CONTROL — without the flags nothing is written and nothing extra is printed (behaviour unchanged)', async () => {
      const before = fs.readdirSync(dir).sort();
      const r = await runWith([], [good]);
      assert.strictEqual(r.code, 0, r.out);
      assert.deepStrictEqual(fs.readdirSync(dir).sort(), before, 'no timings file appeared');
      assert.doesNotMatch(r.out, /# slowest/);
      assert.doesNotMatch(r.err, /timings/);
    });

    it('a timings path that cannot be written is NOT CHECKED on stderr, and the verdict and exit code are untouched', async () => {
      const r = await runWith(['--timings', path.join(good, 'under-a-file.json')], [good]);
      assert.strictEqual(r.code, 0, 'the suite verdict is the tests\' own');
      assert.match(r.out, /SUITE: PASSED/);
      assert.match(r.err, /NOT CHECKED — the timings file .* was not written/);
    });

    it('--timings with no path, and --slowest with a bad count, stop the runner instead of being ignored', async () => {
      const [a, b] = await Promise.all([runWith(['--timings', '--slowest', '3'], [good]), runWith(['--slowest', '0'], [good])]);
      assert.strictEqual(a.code, 2);
      assert.match(a.err, /--timings needs a path/);
      assert.strictEqual(b.code, 2);
      assert.match(b.err, /--slowest needs a whole number/);
    });
  });
});

// The merge gate's runner kills a step silent for 10 minutes (PR 8591). The suite prints nothing while
// files run, so the runner itself says it is alive: a line on STDERR, leaving stdout untouched.
describe('scripts/run-tests.js — progress heartbeat', { concurrency: 4 }, () => {
  const { heartbeatLine } = require('../scripts/run-tests');
  let dir; let fast; let slow;
  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-runner-hb-'));
    fast = path.join(dir, 'fast.test.js');
    slow = path.join(dir, 'slow.test.js');
    fs.writeFileSync(fast, "const { test } = require('node:test'); test('one', () => {});\n");
    fs.writeFileSync(slow, "const { test } = require('node:test'); test('slow', async () => { await new Promise((r) => setTimeout(r, 450)); });\n");
  });
  after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const go = async (extra, files) => {
    const r = await runExec(dir, files, extra, process.env, { timeout: 30000 });
    // A heartbeat timer left running keeps the runner alive after the summary: execFile times out, error is set.
    assert.ok(!r.error, `the runner did not exit (${r.error && r.error.message}): a heartbeat timer was not cleared`);
    return { code: r.code, out: r.stdout, err: r.stderr };
  };

  it('a slow file prints at least one heartbeat on stderr, naming it; stdout carries none', async () => {
    const r = await go(['--heartbeat', '100', '--concurrency', '1'], [slow]);
    assert.strictEqual(r.code, 0, r.out + r.err);
    assert.match(r.err, /^# runner: heartbeat 0\/1 files done, 1 running, slowest running: .*slow\.test\.js \d+ s$/m);
    assert.doesNotMatch(r.out, /heartbeat/);
  });

  it('CONTROL: a fast suite prints no heartbeat at the default interval, and --heartbeat 0 silences a slow one', async () => {
    const [rFast, rOff] = await Promise.all([go([], [fast]), go(['--heartbeat', '0'], [slow])]);
    assert.doesNotMatch(rFast.err, /heartbeat/);
    assert.doesNotMatch(rOff.err, /heartbeat/);
  });

  it('the summary is unchanged by the heartbeat: same stdout lines with it on and off, same exit code', async () => {
    const shape = (o) => o.replace(/^# duration_s .*$/m, '# duration_s X').replace(/\d+ ms/g, 'N ms');
    const [on, off] = await Promise.all([
      go(['--heartbeat', '100', '--concurrency', '1'], [fast, slow]),
      go(['--heartbeat', '0', '--concurrency', '1'], [fast, slow]),
    ]);
    assert.strictEqual(on.code, off.code);
    assert.strictEqual(shape(on.out), shape(off.out));
    assert.match(on.out, /^SUITE: PASSED — every one of 2 file\(s\) reported its summary$/m);
    assert.match(on.out, /^# files 2$/m);
  });

  it('heartbeatLine names the longest-running file, and says nothing about a slowest one when none runs', () => {
    const m = new Map([['a.js', 1000], ['b.js', 5000]]);
    assert.strictEqual(heartbeatLine(412, 1093, m, 42000), '# runner: heartbeat 412/1093 files done, 2 running, slowest running: a.js 41 s');
    assert.strictEqual(heartbeatLine(3, 3, new Map(), 42000), '# runner: heartbeat 3/3 files done, 0 running');
  });

  it('a bad --heartbeat stops the runner', async () => {
    const r = await go(['--heartbeat', '-5'], [fast]);
    assert.strictEqual(r.code, 2);
    assert.match(r.err, /--heartbeat needs a whole number/);
  });
});

// Doctrine 1: a file where one describe THROWS beside a passing one printed `not ok N - <suite>`
// (type: 'suite') but Node's summary said `# fail 0` and exited 0, so the runner reported SUITE: PASSED
// and the throwing describe's tests silently never ran (measured 2026-11-14, tests/badge-free-scan-honesty).
describe('scripts/run-tests.js — a suite that fails to load fails the file', { concurrency: 4 }, () => {
  let dir;
  const HEAD = "const { describe, it, test } = require('node:test'); const assert = require('node:assert');\n";
  const make = (name, body) => { const f = path.join(dir, name); fs.writeFileSync(f, HEAD + body); return f; };
  const go = (f) => runExec(dir, [f], [], process.env, { timeout: 60000 });
  before(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-runner-suite-')); });
  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('(e) one describe throws while another passes: FAILED, exit 1, naming the suite and its error', async () => {
    const r = await go(make('e.test.js', "describe('boom', () => { throw new Error('kaboom'); });\ndescribe('fine', () => { it('ok', () => {}); });\n"));
    assert.strictEqual(r.code, 1, r.out);
    assert.match(r.out, /1 suite failed to load.*boom.*kaboom/);
    assert.match(r.out, /SUITE: FAILED/);
  });

  for (const [id, label, body] of [
    ['a', '(a) a top-level throw', "throw new Error('top');\n"],
    ['b', '(b) the only describe throws', "describe('only', () => { throw new Error('x'); });\n"],
    ['c', '(c) a missing require inside a describe', "describe('m', () => { require('./no-such-module-xyz'); it('a', () => {}); });\n"],
    ['d', '(d) zero tests', "const unused = 1;\n"],
  ]) {
    it(`CONTROL ${label}: still FAILED`, async () => {
      const r = await go(make(`c-${id}.test.js`, body));
      assert.strictEqual(r.code, 1, r.out);
      assert.match(r.out, /SUITE: FAILED/);
    });
  }

  it('CONTROL: a passing file with a SKIP and a TODO that fails stays passed (TAP semantics: TODO failures are expected)', async () => {
    const r = await go(make('ok.test.js', "it('p', () => {});\nit('s', { skip: 'why' }, () => {});\nit('t', { todo: true }, () => { assert.fail('expected'); });\n"));
    assert.strictEqual(r.code, 0, r.out);
    assert.match(r.out, /SUITE: PASSED/);
  });
});
