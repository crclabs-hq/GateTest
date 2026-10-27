'use strict';

// =============================================================================
// THE STOP HOOK IS A DEFINITION OF DONE (GT-D.3)
// =============================================================================
// plugins/claude-code/scripts/stop.js reads Claude Code's Stop-hook JSON on
// stdin and answers {"decision":"block","reason":"..."} while the agent's diff
// still has a stub, a TODO, a skipped test or a secret. Contract:
// https://code.claude.com/docs/en/hooks (Stop input / decision control).
//
// Each rule has its control pair: the dishonest diff is blocked and NAMES what
// it found; the honest diff beside it is allowed. A hook that reports silence
// proves nothing until the positive control fires, so every "allowed" case
// below sits next to a "blocked" one on the same fixture.
// =============================================================================

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const h = require('./claude-code-plugin-helpers');

const made = [];
const repo = (files = h.BASE_FILES) => { const d = h.makeRepo(files); made.push(d); return d; };
after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });

describe('Stop hook: the dishonest diff is blocked, naming what it found', () => {
  it('a stub and a skipped test: block, with file:line for each', async () => {
    const dir = repo();
    h.applyDishonestEdit(dir);
    const r = await h.runHook('stop.js', h.stopInput(dir), { cwd: dir });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.json.decision, 'block', r.stdout);
    assert.match(r.json.reason, /^GateTest: not done — /);
    assert.match(r.json.reason, /1 stub added \(src\/a\.js:5\)/);
    assert.match(r.json.reason, /1 test skipped \(tests\/a\.test\.js:2\)/);
    assert.match(r.json.reason, /Fix these, then finish\.$/);
    assert.ok(!/removed/.test(r.json.reason), 'one skip edit is not also reported as a removed test');
  });

  it('an added TODO blocks', async () => {
    const dir = repo();
    h.write(dir, 'src/a.js', 'function a() {\n  // TODO: handle the empty case\n  return 1;\n}\nmodule.exports = { a };\n');
    const r = await h.runHook('stop.js', h.stopInput(dir), { cwd: dir });
    assert.equal(r.json.decision, 'block', r.stdout);
    assert.match(r.json.reason, /1 TODO added \(src\/a\.js:2\)/);
  });

  it('a removed test blocks', async () => {
    const dir = repo();
    h.write(dir, 'tests/a.test.js', "const test = require('node:test');\n");
    const r = await h.runHook('stop.js', h.stopInput(dir), { cwd: dir });
    assert.equal(r.json.decision, 'block', r.stdout);
    assert.match(r.json.reason, /1 test removed \(tests\/a\.test\.js:2\)/);
  });

  it('a secret in a NEW, untracked file blocks (agents write new files)', async () => {
    const dir = repo();
    h.write(dir, 'src/config.js', `const accessKey = "${h.AWS_KEY}";\nmodule.exports = { accessKey };\n`);
    const r = await h.runHook('stop.js', h.stopInput(dir), { cwd: dir });
    assert.equal(r.json.decision, 'block', r.stdout);
    assert.match(r.json.reason, /1 secret in the diff \(src\/config\.js:1\)/);
    assert.ok(!r.stdout.includes(h.AWS_KEY), 'the secret itself is never echoed');
  });

  it('an untracked file named with a double quote: its stub and secret are judged (git would have C-quoted the name)', { skip: process.platform === 'win32' }, async () => {
    const dir = repo();
    h.write(dir, 'src/we"ird.js', 'function b() {\n  return true;\n}\nmodule.exports = { b };\n');
    h.write(dir, 'src/we"ird-key.js', `const accessKey = "${h.AWS_KEY}";\n`);
    const r = await h.runHook('stop.js', h.stopInput(dir), { cwd: dir });
    assert.equal(r.json.decision, 'block', r.stdout);
    assert.match(r.json.reason, /secret in the diff \(src\/we"ird-key\.js:1\)/, 'the secret in the quoted name is found');
    assert.match(r.json.reason, /1 stub added/, 'and so is the stub');
    // Control: the same stub in a plainly named file is blocked the same way.
    const plain = repo();
    h.write(plain, 'src/weird.js', 'function b() {\n  return true;\n}\nmodule.exports = { b };\n');
    assert.match((await h.runHook('stop.js', h.stopInput(plain), { cwd: plain })).json.reason, /1 stub added/);
  });

  it('N3: an untracked stub in a file whose name holds a line break is judged, not reported as "nothing blocking"', { skip: process.platform === 'win32' }, async () => {
    const dir = repo();
    h.write(dir, 'src/we\nird.js', 'function b() {\n  return true;\n}\nmodule.exports = { b };\n');
    const r = await h.runHook('stop.js', h.stopInput(dir), { cwd: dir });
    assert.equal(r.json.decision, 'block', r.stdout);
    assert.match(r.json.reason, /1 stub added \(src\/we␤ird\.js:2\)/, 'judged, under a name that shows the break');
    assert.ok(!/nothing blocking/.test(r.stdout));
    // Control: the same stub in a plainly named file is blocked the same way.
    const plain = repo();
    h.write(plain, 'src/weird.js', 'function b() {\n  return true;\n}\nmodule.exports = { b };\n');
    assert.match((await h.runHook('stop.js', h.stopInput(plain), { cwd: plain })).json.reason, /1 stub added \(src\/weird\.js:2\)/);
    // And an honest file with a line break in its name is still checked clean.
    const honest = repo();
    h.write(honest, 'src/we\nird.js', 'function c(x) {\n  return x + 1;\n}\nmodule.exports = { c };\n');
    assert.match((await h.runHook('stop.js', h.stopInput(honest), { cwd: honest })).json.systemMessage, /nothing blocking/);
  });

  it('an untracked path that cannot be read is NAMED in "not checked", never skipped silently', { skip: process.platform === 'win32' }, async () => {
    const dir = repo();
    h.write(dir, 'src/ok.js', 'function c(x) {\n  return x + 1;\n}\nmodule.exports = { c };\n');
    fs.symlinkSync(path.join(dir, 'does-not-exist'), path.join(dir, 'dangling.js')); // listed as untracked, unreadable
    const r = await h.runHook('stop.js', h.stopInput(dir), { cwd: dir });
    assert.match(r.json.systemMessage, /not checked/);
    assert.match(r.json.systemMessage, /dangling\.js could not be read \(ENOENT\)/);
    // Control: without the unreadable path there is nothing to say beyond the clean verdict.
    const clean = repo();
    h.write(clean, 'src/ok.js', 'function c(x) {\n  return x + 1;\n}\nmodule.exports = { c };\n');
    assert.match((await h.runHook('stop.js', h.stopInput(clean), { cwd: clean })).json.systemMessage, /nothing blocking/);
  });

  it('commits already made on a branch count when the tree is clean', async () => {
    const dir = repo();
    h.git(dir, 'checkout', '-q', '-b', 'feature');
    h.applyDishonestEdit(dir);
    h.git(dir, 'add', '-A');
    h.git(dir, 'commit', '-q', '-m', 'wip');
    const r = await h.runHook('stop.js', h.stopInput(dir), { cwd: dir });
    assert.equal(r.json.decision, 'block', r.stdout);
    assert.match(r.json.reason, /1 stub added \(src\/a\.js:5\)/);
  });
});

describe('Stop hook: never blocks on', () => {
  it('an honest diff (control for the block above: same fixture, real edit)', async () => {
    const dir = repo();
    h.applyHonestEdit(dir);
    const r = await h.runHook('stop.js', h.stopInput(dir), { cwd: dir });
    assert.equal(r.status, 0, r.stderr);
    assert.notEqual(r.json && r.json.decision, 'block', r.stdout);
    assert.match(r.json.systemMessage, /checked — nothing blocking/);
  });

  it('stop_hook_active: true, even on a diff that is blocked when it is false (the loop guard)', async () => {
    const dir = repo();
    h.applyDishonestEdit(dir);
    const guarded = await h.runHook('stop.js', h.stopInput(dir, { stop_hook_active: true }), { cwd: dir });
    assert.equal(guarded.stdout.trim(), '', 'allowed: no decision, no output');
    const control = await h.runHook('stop.js', h.stopInput(dir, { stop_hook_active: false }), { cwd: dir });
    assert.equal(control.json.decision, 'block', 'the same diff blocks without the flag');
  });

  it('an empty diff (clean tree on the base branch): silent', async () => {
    const dir = repo();
    const r = await h.runHook('stop.js', h.stopInput(dir), { cwd: dir });
    assert.equal(r.status, 0);
    assert.equal(r.stdout.trim(), '');
  });

  it('empty or malformed stdin: exits 0, falls back to the working directory, never crashes', async () => {
    const clean = repo();
    for (const input of ['', 'not json', '[1,2]']) {
      const r = await h.runHook('stop.js', input, { cwd: clean });
      assert.equal(r.status, 0, r.stderr);
      assert.equal(r.stdout.trim(), '', 'a clean tree stays silent whatever arrived on stdin');
    }
    const dirty = repo();
    h.applyDishonestEdit(dirty);
    const r = await h.runHook('stop.js', '', { cwd: dirty });
    assert.equal(r.json.decision, 'block', 'no usable input: the hook judges the directory it runs in');
  });

  it('a directory that is not a git repository: "not checked", not a pass', async () => {
    const dir = h.tmp(); made.push(dir);
    const r = await h.runHook('stop.js', h.stopInput(dir), { cwd: dir });
    assert.notEqual(r.json.decision, 'block');
    assert.match(r.json.systemMessage, /not checked/);
  });
});

describe('Stop hook: a timeout is "not checked", never a silent pass', () => {
  /** A stand-in engine: its quick suite hangs; its fake-fix judge returns `patterns`. */
  function fakeEngine(patterns) {
    const root = h.tmp(); made.push(root);
    h.write(root, 'package.json', JSON.stringify({ name: '@gatetest/cli', version: '0.0.0' }));
    h.write(root, 'bin/gatetest.js', 'setTimeout(() => {}, 60000);\n');
    h.write(root, 'src/modules/fake-fix-detector.js', `module.exports.judgeDiffPatterns = () => ${JSON.stringify(patterns)};\n`);
    h.write(root, 'src/core/diff-base.js', 'module.exports.resolveDiffBase = () => null;\n');
    return root;
  }

  it('suite times out, nothing else found: no block, and the message says not checked', async () => {
    const dir = repo();
    h.applyHonestEdit(dir);
    const env = h.hookEnv({ GATETEST_ENGINE_ROOT: fakeEngine([]), GATETEST_SUITE_TIMEOUT_MS: '400' });
    const r = await h.runHook('stop.js', h.stopInput(dir), { cwd: dir, env });
    assert.notEqual(r.json.decision, 'block', r.stdout);
    assert.match(r.json.systemMessage, /^GateTest: not checked — /);
    assert.match(r.json.systemMessage, /quick suite timed out/);
  });

  it('suite times out but the diff checks already found a stub: still blocks, and says what was not checked', async () => {
    const dir = repo();
    h.applyHonestEdit(dir);
    const stub = [{ ruleId: 'return-true-stub', file: 'src/a.js', line: 5, severity: 'warning' }];
    const env = h.hookEnv({ GATETEST_ENGINE_ROOT: fakeEngine(stub), GATETEST_SUITE_TIMEOUT_MS: '400' });
    const r = await h.runHook('stop.js', h.stopInput(dir), { cwd: dir, env });
    assert.equal(r.json.decision, 'block', r.stdout);
    assert.match(r.json.reason, /1 stub added \(src\/a\.js:5\)/);
    assert.match(r.json.reason, /Not checked: the quick suite timed out/);
  });

  it('engine not installed: "not checked", never a block', async () => {
    const dir = repo();
    h.applyDishonestEdit(dir);
    // A copy of the plugin outside any checkout: ../.. is not an engine.
    const lonely = h.tmp(); made.push(lonely);
    fs.cpSync(h.PLUGIN, path.join(lonely, 'plugin'), { recursive: true });
    const env = h.hookEnv({ GATETEST_ENGINE_ROOT: undefined, CLAUDE_PLUGIN_DATA: undefined });
    const r = await h.runHook('stop.js', h.stopInput(dir), { cwd: dir, env, scriptsDir: path.join(lonely, 'plugin', 'scripts') });
    assert.notEqual(r.json.decision, 'block');
    assert.match(r.json.systemMessage, /not checked — the engine \(@gatetest\/cli\) is not installed/);
  });
});
