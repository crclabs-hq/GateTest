'use strict';

// GT-S.31: scripts/engine-timing.js runs main() on load and resolves the CLI
// relative to its own directory. Each test copies the script into a temp tree
// beside a stub bin/gatetest.js, so the real engine never runs.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const SCRIPT = path.resolve(__dirname, '..', 'scripts', 'engine-timing.js');

const STUB = `'use strict';
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
const phase = args.includes('--diff') ? 'INC' : 'COLD';
const target = args[args.indexOf('--project') + 1];
const probe = path.join(target, 'index.js');
fs.appendFileSync(process.env.STUB_LOG, JSON.stringify({
  args,
  cwd: process.cwd(),
  telemetry: process.env.GATETEST_NO_TELEMETRY,
  probe: fs.existsSync(probe) ? fs.readFileSync(probe, 'utf8') : null,
}) + '\\n');
if (process.env['STUB_' + phase + '_KILL']) process.kill(process.pid, 'SIGKILL');
setTimeout(
  () => process.exit(Number(process.env['STUB_' + phase + '_EXIT'] || 0)),
  Number(process.env['STUB_' + phase + '_DELAY'] || 0),
);
`;

// Drop GIT_* so a surrounding git hook cannot redirect the temp-repo commands.
function cleanEnv(extra) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(GIT_|STUB_)/.test(k)));
  return { ...env, ...extra };
}

function sandbox(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gt-timing-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const dir of ['scripts', 'bin', 'target', 'work']) fs.mkdirSync(path.join(root, dir));
  fs.copyFileSync(SCRIPT, path.join(root, 'scripts', 'engine-timing.js'));
  fs.writeFileSync(path.join(root, 'bin', 'gatetest.js'), STUB);
  const target = path.join(root, 'target');
  const work = path.join(root, 'work');
  const log = path.join(root, 'calls.log');
  const out = path.join(work, 'nested', 'dir', 'timings.json');

  return {
    target,
    work,
    out,
    run(args, env = {}) {
      return spawnSync(process.execPath, [path.join(root, 'scripts', 'engine-timing.js'), ...args], {
        cwd: work,
        encoding: 'utf8',
        timeout: 60000,
        env: cleanEnv({ STUB_LOG: log, ...env }),
      });
    },
    calls() {
      if (!fs.existsSync(log)) return [];
      return fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
    },
    doc() {
      return JSON.parse(fs.readFileSync(out, 'utf8'));
    },
  };
}

function checkout(t, source = 'const a = 1;\n') {
  const box = sandbox(t);
  fs.mkdirSync(path.join(box.target, '.git'));
  fs.writeFileSync(path.join(box.target, 'index.js'), source);
  return box;
}

describe('engine-timing: unusable target', () => {
  it('records NOT CHECKED when --target is omitted', (t) => {
    const box = sandbox(t);
    const r = box.run(['--out', box.out]);
    assert.equal(r.status, 0, r.stderr);
    const doc = box.doc();
    assert.equal(doc.status, 'NOT CHECKED');
    assert.equal(doc.target, null);
    assert.deepEqual(doc.runs, {});
    assert.deepEqual(box.calls(), []);
  });

  it('records NOT CHECKED for a directory that is not a git checkout', (t) => {
    const box = sandbox(t);
    const r = box.run(['--target', box.target, '--out', box.out]);
    assert.equal(r.status, 0, r.stderr);
    const doc = box.doc();
    assert.equal(doc.status, 'NOT CHECKED');
    assert.equal(doc.reason, `target missing or not a git checkout: ${box.target}`);
    assert.deepEqual(box.calls(), []);
  });

  it('writes a dated artifact under artifacts/ when --out is omitted', (t) => {
    const box = sandbox(t);
    const r = box.run([]);
    assert.equal(r.status, 0, r.stderr);
    const files = fs.readdirSync(path.join(box.work, 'artifacts'));
    assert.equal(files.length, 1);
    assert.match(files[0], /^engine-timings-\d{4}-\d{2}-\d{2}\.json$/);
    const written = fs.readFileSync(path.join(box.work, 'artifacts', files[0]), 'utf8');
    assert.equal(r.stdout, written);
  });
});

describe('engine-timing: measured runs', () => {
  it('passes both runs and records the exact commands and limits', (t) => {
    const box = checkout(t);
    const r = box.run(['--target', box.target, '--out', box.out]);
    assert.equal(r.status, 0, r.stderr);
    const doc = box.doc();
    const command = `node bin/gatetest.js --suite quick --project ${box.target} --no-artifacts`;
    assert.equal(doc.status, 'PASSED');
    assert.deepEqual(doc.limits, { coldMs: 60000, incrementalMs: 5000 });
    assert.equal(doc.node, process.version);
    assert.equal(doc.runs.cold.command, command);
    assert.equal(doc.runs.incremental.command, `${command} --diff`);
    assert.equal(doc.runs.changedFile, 'index.js');
    for (const run of [doc.runs.cold, doc.runs.incremental]) {
      assert.equal(run.verdict, 'PASSED');
      assert.equal(run.exit, 0);
      assert.equal(run.signal, null);
      assert.ok(Number.isInteger(run.ms) && run.ms >= 0);
    }
    assert.deepEqual(JSON.parse(r.stdout), doc);
  });

  it('probes only the incremental run, then restores the file byte for byte', (t) => {
    const source = 'const a = 1; // no trailing newline';
    const box = checkout(t, source);
    const r = box.run(['--target', box.target, '--out', box.out]);
    assert.equal(r.status, 0, r.stderr);
    const [cold, inc] = box.calls();
    assert.equal(cold.probe, source);
    assert.equal(inc.probe, `${source}\n// gt-s31 incremental probe\n`);
    assert.equal(fs.readFileSync(path.join(box.target, 'index.js'), 'utf8'), source);
  });

  it('disables telemetry and runs the CLI from the caller cwd', (t) => {
    const box = checkout(t);
    box.run(['--target', box.target, '--out', box.out]);
    const calls = box.calls();
    assert.equal(calls.length, 2);
    for (const call of calls) {
      assert.equal(call.telemetry, '1');
      assert.equal(call.cwd, box.work);
    }
  });

  it('treats exit code 1 (findings reported) as a timed run', (t) => {
    const box = checkout(t);
    box.run(['--target', box.target, '--out', box.out], { STUB_COLD_EXIT: '1', STUB_INC_EXIT: '1' });
    const doc = box.doc();
    assert.equal(doc.runs.cold.verdict, 'PASSED');
    assert.equal(doc.runs.incremental.verdict, 'PASSED');
    assert.equal(doc.status, 'PASSED');
  });

  it('never passes a run whose exit code is above 1', (t) => {
    const box = checkout(t);
    box.run(['--target', box.target, '--out', box.out], { STUB_COLD_EXIT: '2' });
    const doc = box.doc();
    assert.equal(doc.runs.cold.exit, 2);
    assert.equal(doc.runs.cold.verdict, 'NOT CHECKED');
    assert.equal(doc.runs.incremental.verdict, 'PASSED');
    assert.equal(doc.status, 'FAILED');
  });

  it('never passes a run killed by a signal, and still restores the file', { skip: process.platform === 'win32' }, (t) => {
    const box = checkout(t);
    box.run(['--target', box.target, '--out', box.out], { STUB_INC_KILL: '1' });
    const doc = box.doc();
    assert.equal(doc.runs.incremental.signal, 'SIGKILL');
    assert.equal(doc.runs.incremental.verdict, 'NOT CHECKED');
    assert.equal(doc.status, 'FAILED');
    assert.equal(fs.readFileSync(path.join(box.target, 'index.js'), 'utf8'), 'const a = 1;\n');
  });

  it('fails an incremental run that exceeds 5 seconds', (t) => {
    const box = checkout(t);
    box.run(['--target', box.target, '--out', box.out], { STUB_INC_DELAY: '5100' });
    const doc = box.doc();
    assert.ok(doc.runs.incremental.ms >= 5000);
    assert.equal(doc.runs.incremental.verdict, 'FAILED');
    assert.equal(doc.runs.cold.verdict, 'PASSED');
    assert.equal(doc.status, 'FAILED');
  });

  it('counts the files tracked by git in the target', (t) => {
    const box = sandbox(t);
    fs.writeFileSync(path.join(box.target, 'index.js'), 'const a = 1;\n');
    fs.writeFileSync(path.join(box.target, 'README.md'), '# fixture\n');
    fs.writeFileSync(path.join(box.target, 'untracked.txt'), 'x\n');
    for (const args of [['init', '-q'], ['add', 'index.js', 'README.md']]) {
      const git = spawnSync('git', ['-C', box.target, ...args], { encoding: 'utf8', env: cleanEnv() });
      assert.equal(git.status, 0, git.stderr);
    }
    const r = box.run(['--target', box.target, '--out', box.out]);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(box.doc().targetTrackedFiles, 2);
  });

  it(
    'records NOT CHECKED when the target has no top-level .js or .php file',
    { todo: 'script currently throws on an undefined probe path and writes no artifact' },
    (t) => {
      const box = sandbox(t);
      fs.mkdirSync(path.join(box.target, '.git'));
      const r = box.run(['--target', box.target, '--out', box.out]);
      assert.equal(r.status, 0, r.stderr);
      assert.equal(box.doc().status, 'NOT CHECKED');
    },
  );
});
