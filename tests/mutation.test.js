const { describe, it } = require('node:test');
const assert = require('node:assert');

const MutationModule = require('../src/modules/mutation');

describe('MutationModule — baseline shape', () => {
  it('exposes the expected BaseModule shape', () => {
    const mod = new MutationModule();
    assert.strictEqual(typeof mod.name, 'string');
    assert.ok(mod.name.length > 0);
    assert.strictEqual(typeof mod.description, 'string');
    assert.ok(mod.description.length > 0);
    assert.strictEqual(typeof mod.run, 'function');
  });
});

// ─── never write to the user's tree (the Fifty, move 20) ───────────────────

describe('MutationModule — mutants live in a sandbox copy', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');

  function project() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-mut-'));
    const write = (rel, content) => { const f = path.join(root, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, content); };
    write('package.json', JSON.stringify({ name: 'mut', version: '1.0.0', scripts: { test: 'node test.js' } }));
    fs.mkdirSync(path.join(root, 'node_modules'));
    write('src/math.js', 'function add(a, b) {\n  if (a > 100) return 100;\n  return a + b;\n}\nmodule.exports = { add };\n');
    // The suite records WHERE it ran and WHAT it saw, so the test below can
    // prove every run happened in the copy against a mutated copy.
    write('test.js', [
      "const fs = require('fs'); const path = require('path');",
      "const src = fs.readFileSync(path.join(__dirname, 'src/math.js'), 'utf8');",
      "fs.appendFileSync(process.env.GT_MUT_LOG, JSON.stringify({ cwd: process.cwd(), src }) + '\\n');",
      "const { add } = require('./src/math');",
      "if (add(1, 2) !== 3) { console.error('add broken'); process.exit(1); }",
      "if (add(200, 1) !== 100) { console.error('cap broken'); process.exit(1); }",
    ].join('\n'));
    return root;
  }

  it('the user\'s file is never modified; every test run happens in the copy; the copy is removed', async () => {
    const root = project();
    // Outside the tree: a variable naming a path in the real tree is rewritten to the copy.
    const logDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-mut-log-'));
    const log = path.join(logDir, 'runs.log');
    const before = fs.readFileSync(path.join(root, 'src/math.js'), 'utf8');
    const saved = process.env.GT_MUT_LOG;
    process.env.GT_MUT_LOG = log;
    try {
      const checks = [];
      const result = { checks, addCheck(name, passed, meta) { checks.push({ name, passed, ...(meta || {}) }); } };
      await new MutationModule().run(result, { projectRoot: root, getModuleConfig() { return { maxMutants: 3, timeBudgetMs: 60000 }; } });
      assert.equal(fs.readFileSync(path.join(root, 'src/math.js'), 'utf8'), before, 'the working tree was written to');
      const runs = fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
      assert.ok(runs.length >= 2, `expected a baseline and at least one mutant run, got ${runs.length}`);
      const real = fs.realpathSync(root);
      for (const r of runs) assert.ok(r.cwd !== root && r.cwd !== real, 'a test run used the real tree as cwd');
      assert.ok(runs.slice(1).some((r) => r.src !== before), 'no mutant was ever seen by the suite');
      assert.ok(checks.some((c) => c.name === 'mutation:sandbox' && /sandbox copy/.test(c.message)), 'the report must say the tree was not touched');
      const sandboxDirs = [...new Set(runs.map((r) => r.cwd))];
      for (const d of sandboxDirs) assert.equal(fs.existsSync(d), false, `sandbox ${d} was not removed`);
    } finally {
      if (saved === undefined) delete process.env.GT_MUT_LOG; else process.env.GT_MUT_LOG = saved;
      fs.rmSync(logDir, { recursive: true, force: true });
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('a copy that cannot be made is reported as NOT RUN — never mutated in place', async () => {
    const { MAX_FILES } = require('../src/core/tree-copy');
    assert.ok(MAX_FILES > 0);
    const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'modules', 'mutation.js'), 'utf8');
    assert.match(src, /Not run — could not copy the tree into a sandbox/);
    assert.doesNotMatch(src, /fs\.writeFileSync\(file,/, 'no write to a path from the user\'s tree remains');
    assert.doesNotMatch(src, /IN_FLIGHT|installRestoreHandlers/, 'the restore-the-user\'s-file machinery is gone with the write');
  });
});

describe('MutationModule — SIGTERM sandbox cleanup & survivor controls', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { spawn } = require('node:child_process');

  const CLI = path.join(__dirname, '..', 'bin', 'gatetest.js');
  const SRC = 'function subtract(a, b) { return a - b; }\nmodule.exports = { subtract };\n';
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  const sandboxesIn = (dir) => fs.readdirSync(dir).filter((n) => n.startsWith('gt-mutate-')).map((n) => path.join(dir, n));

  function makeProject(testSource) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-mut-ctrl-'));
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    fs.mkdirSync(path.join(root, 'node_modules'), { recursive: true });
    fs.writeFileSync(path.join(root, 'src', 'math.js'), SRC);
    fs.writeFileSync(path.join(root, 't.test.js'), testSource);
    fs.writeFileSync(
      path.join(root, 'package.json'),
      JSON.stringify({ name: 'ctrl', version: '1.0.0', scripts: { test: 'node t.test.js' } }, null, 2),
    );
    return root;
  }

  it('SIGTERM mid-mutation kills the test process group, removes the sandbox, and leaves the source byte-identical', async () => {
    const isolatedTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-mut-sigtmp-'));
    const pidFile = path.join(isolatedTmp, 'worker-pid.txt');
    const root = makeProject([
      "const fs = require('fs');",
      "const marker = __dirname + '/.baseline-done';",
      "if (!fs.existsSync(marker)) { fs.writeFileSync(marker, '1'); process.exit(0); }",
      `fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));`,
      'setTimeout(() => process.exit(1), 30000);',
      '',
    ].join('\n'));
    try {
      const child = spawn(
        process.execPath,
        [CLI, 'scan', '--module', 'mutation', '--project', root, '--format', 'json', '--no-artifacts'],
        {
          cwd: path.join(__dirname, '..'),
          env: {
            ...process.env,
            TMPDIR: isolatedTmp,
            TEMP: isolatedTmp,
            TMP: isolatedTmp,
            GATETEST_NO_TELEMETRY: '1',
            GATETEST_INTERRUPT_GRACE_MS: '3000',
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (d) => { stdout += d; });
      child.stderr.on('data', (d) => { stderr += d; });
      const exited = new Promise((resolve) => child.on('close', (code, signal) => resolve({ code, signal })));

      let sandbox = null;
      for (let i = 0; i < 60; i++) {
        await sleep(100);
        for (const d of sandboxesIn(isolatedTmp)) {
          try {
            if (fs.readFileSync(path.join(d, 'src', 'math.js'), 'utf8') !== SRC && fs.existsSync(pidFile)) {
              sandbox = d;
            }
          } catch { /* error-ok: sandbox still copying */ }
        }
        if (sandbox || child.exitCode !== null) break;
      }

      assert.ok(sandbox, `mutation window never opened (stderr: ${stderr})`);
      const workerPid = Number(fs.readFileSync(pidFile, 'utf8').trim());
      assert.ok(workerPid > 0 && alive(workerPid), 'victim test worker was not alive before SIGTERM');

      const sentAt = Date.now();
      child.kill('SIGTERM');
      const outcome = await exited;
      const elapsedMs = Date.now() - sentAt;

      for (let i = 0; i < 20 && (fs.existsSync(sandbox) || alive(workerPid)); i++) await sleep(50);

      assert.strictEqual(outcome.code, 143, `expected exit 143 on SIGTERM, got ${outcome.code} (stderr: ${stderr})`);
      assert.ok(elapsedMs < 2500, `SIGTERM cleanup took ${elapsedMs}ms — event loop was blocked`);
      assert.strictEqual(fs.existsSync(sandbox), false, `sandbox ${sandbox} was not removed on SIGTERM`);
      assert.deepStrictEqual(sandboxesIn(isolatedTmp), [], 'isolated temp dir still has gt-mutate-* entries');
      assert.strictEqual(alive(workerPid), false, `grandchild test worker ${workerPid} survived SIGTERM`);
      assert.strictEqual(fs.readFileSync(path.join(root, 'src', 'math.js'), 'utf8'), SRC, 'real source file was altered');

      const report = JSON.parse(stdout);
      assert.strictEqual(report.interrupted && report.interrupted.signal, 'SIGTERM', 'partial report must record SIGTERM');
      assert.notStrictEqual(report.gateStatus, 'PASSED', 'interrupted scan must never report PASSED');
    } finally {
      if (fs.existsSync(pidFile)) {
        const pid = Number(fs.readFileSync(pidFile, 'utf8').trim());
        if (pid > 0 && alive(pid)) { try { process.kill(pid, 'SIGKILL'); } catch { /* error-ok: already gone */ } }
      }
      fs.rmSync(isolatedTmp, { recursive: true, force: true });
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('positive control: normal mutation scan detects a real surviving mutant', async () => {
    const cwdLog = path.join(os.tmpdir(), `gt-mut-pos-${process.pid}-${Date.now()}.log`);
    // subtract(0, 0) === 0 passes even when `-` is mutated to `+`, so the mutant survives.
    const root = makeProject([
      "const fs = require('fs');",
      `fs.appendFileSync(${JSON.stringify(cwdLog)}, process.cwd() + '\\n');`,
      "const { subtract } = require('./src/math');",
      'if (subtract(0, 0) !== 0) process.exit(1);',
      '',
    ].join('\n'));
    try {
      const checks = [];
      const result = { checks, addCheck(name, passed, meta) { checks.push({ name, passed, ...(meta || {}) }); } };
      await new MutationModule().run(result, { projectRoot: root, getModuleConfig() { return { maxMutants: 5, timeBudgetMs: 60000 }; } });
      const score = checks.find((c) => c.name === 'mutation:score');
      assert.ok(score, 'expected mutation:score check');
      assert.strictEqual(score.passed, false, `expected failing score check on survivor, got: ${score.message}`);
      assert.match(score.message, /50% \(1\/2 killed, 1 survived\)/);
      assert.ok(checks.some((c) => c.name.startsWith('mutation:survivor:')), 'expected a survivor check for the surviving mutant');
      assert.strictEqual(fs.readFileSync(path.join(root, 'src', 'math.js'), 'utf8'), SRC);
      const dirs = [...new Set(fs.readFileSync(cwdLog, 'utf8').trim().split('\n').filter(Boolean))];
      assert.ok(dirs.length > 0, 'expected sandbox cwd to be logged');
      for (const d of dirs) assert.strictEqual(fs.existsSync(d), false, `sandbox ${d} leaked after normal scan`);
    } finally {
      fs.rmSync(cwdLog, { force: true });
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('negative control: normal mutation scan passes when tests kill every mutant', async () => {
    const cwdLog = path.join(os.tmpdir(), `gt-mut-neg-${process.pid}-${Date.now()}.log`);
    // subtract(5, 2) === 3 fails when `-` is mutated to `+` (7 !== 3), so the mutant is killed.
    const root = makeProject([
      "const fs = require('fs');",
      `fs.appendFileSync(${JSON.stringify(cwdLog)}, process.cwd() + '\\n');`,
      "const { subtract } = require('./src/math');",
      'if (subtract(5, 2) !== 3) process.exit(1);',
      '',
    ].join('\n'));
    try {
      const checks = [];
      const result = { checks, addCheck(name, passed, meta) { checks.push({ name, passed, ...(meta || {}) }); } };
      await new MutationModule().run(result, { projectRoot: root, getModuleConfig() { return { maxMutants: 5, timeBudgetMs: 60000 }; } });
      const score = checks.find((c) => c.name === 'mutation:score');
      assert.ok(score, 'expected mutation:score check');
      assert.strictEqual(score.passed, true, `expected passing score check, got: ${score.message}`);
      assert.match(score.message, /100% \(2\/2 killed, 0 survived\)/);
      assert.strictEqual(checks.some((c) => c.name.startsWith('mutation:survivor:')), false, 'no survivor check expected');
      assert.strictEqual(fs.readFileSync(path.join(root, 'src', 'math.js'), 'utf8'), SRC);
      const dirs = [...new Set(fs.readFileSync(cwdLog, 'utf8').trim().split('\n').filter(Boolean))];
      assert.ok(dirs.length > 0, 'expected sandbox cwd to be logged');
      for (const d of dirs) assert.strictEqual(fs.existsSync(d), false, `sandbox ${d} leaked after clean scan`);
    } finally {
      fs.rmSync(cwdLog, { force: true });
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
