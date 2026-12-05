// =============================================================================
// HOSTED GIT GUARD — RESIDUALS OF THE GT-3.10 REVIEW (GT-3.11)
// =============================================================================
// Two holes the allow-list in src/core/hosted-mode.js left open:
//
//   1. Environment. git reads GIT_EXTERNAL_DIFF, GIT_SSH_COMMAND, GIT_CONFIG_*,
//      GIT_DIR and GIT_WORK_TREE as instructions. A hosted git child now gets
//      the box's environment minus every GIT_* (`hostedGitEnv`), set in ONE
//      place and used by BaseModule._exec/_execFile and by `gitSync`.
//   2. The implicit no-index diff. `git diff /etc/passwd /dev/null` diffs two
//      plain files outside the repository. Hosted `diff` positionals may not be
//      absolute paths or step out with a `..` segment.
//
// Doctrine #3: each refusal has its positive control — the same call shape that
// legitimate modules use still passes, and the non-hosted path still inherits
// the environment (so "nothing fired" means the guard worked, not that the
// probe was blind).
// =============================================================================

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');

const hostedMode = require('../src/core/hosted-mode');
const { isAllowedHostedExec, hostedGitEnv, gitSync, HostedModeViolation } = hostedMode;
const BaseModule = require('../src/modules/base-module');
const { PLANTED, withPlantedEnv, recordSpawns, leakedGitVars } = require('./helpers/hosted-git-probe');

const ok = (...args) => isAllowedHostedExec('git', args);

describe('GT-3.11: hostedGitEnv — one definition of the environment a hosted git child gets', () => {
  it('drops every GIT_* variable (any case), keeps the rest, pins only GIT_TERMINAL_PROMPT/GIT_CONFIG_NOSYSTEM/GIT_CONFIG_GLOBAL, mutates nothing', () => {
    const input = { PATH: '/usr/bin', HOME: '/home/x', ...PLANTED, git_ssh_command: 'lowercase', GIT_ASKPASS: '/p', GIT_CONFIG_NOSYSTEM: '0', GIT_CONFIG_GLOBAL: '/tmp/evil-gitconfig', GITHUB_TOKEN: 'keep-me-not-a-git-var' };
    const before = JSON.stringify(input);
    const env = hostedGitEnv(input);
    assert.equal(JSON.stringify(input), before, 'the input must not be mutated');
    const pinned = new Set(['GIT_TERMINAL_PROMPT', 'GIT_CONFIG_NOSYSTEM', 'GIT_CONFIG_GLOBAL']);
    for (const key of Object.keys(env)) {
      if (pinned.has(key)) continue;
      assert.doesNotMatch(key, /^git_/i, `${key} survived the scrub`);
    }
    assert.equal(env.GIT_TERMINAL_PROMPT, '0');
    assert.equal(env.GIT_CONFIG_NOSYSTEM, '1');
    assert.equal(env.GIT_CONFIG_GLOBAL, os.devNull);
    assert.equal(env.PATH, '/usr/bin');
    assert.equal(env.HOME, '/home/x');
    assert.equal(env.GITHUB_TOKEN, 'keep-me-not-a-git-var', 'GITHUB_* is not a GIT_* variable');
  });
});

describe('GT-3.11: control pair — a planted GIT_EXTERNAL_DIFF never reaches a hosted git spawn', () => {
  let restoreEnv;
  let rec;
  beforeEach(() => { restoreEnv = withPlantedEnv(PLANTED); rec = recordSpawns(); });
  afterEach(() => { rec.restore(); restoreEnv(); });

  const leaked = leakedGitVars;

  it('hosted BaseModule._execFile: the env handed to the child has no GIT_* (assert on the env passed)', () => {
    const mod = new BaseModule('probe', 'probe');
    mod.hosted = true;
    mod._execFile('git', ['status', '--porcelain'], { cwd: process.cwd() });
    assert.equal(rec.calls.length, 1);
    assert.ok(rec.calls[0].options.env, 'a hosted spawn passes an explicit env');
    assert.deepEqual(leaked(rec.calls[0].options), []);
    assert.equal(rec.calls[0].options.env.GIT_TERMINAL_PROMPT, '0');
    assert.ok(rec.calls[0].options.env.PATH, 'the rest of the environment is kept');
  });

  it('hosted BaseModule._exec (shell string): same scrub', () => {
    const mod = new BaseModule('probe', 'probe');
    mod.hosted = true;
    mod._exec('git diff --name-only HEAD 2>/dev/null', { cwd: process.cwd() });
    assert.equal(rec.calls.length, 1);
    assert.deepEqual(leaked(rec.calls[0].options), []);
  });

  it('hosted gitSync (core code): same scrub, and a caller-supplied env is scrubbed too', () => {
    gitSync(['rev-parse', 'HEAD'], { hosted: true, cwd: process.cwd() });
    gitSync(['rev-parse', 'HEAD'], { hosted: true, cwd: process.cwd(), env: { ...process.env, GIT_EXTERNAL_DIFF: '/x' } });
    assert.equal(rec.calls.length, 2);
    for (const c of rec.calls) assert.deepEqual(leaked(c.options), []);
  });

  it('CONTROL — non-hosted _execFile and gitSync still inherit the environment (no env override, nothing scrubbed)', () => {
    const mod = new BaseModule('probe', 'probe');
    mod._execFile('git', ['status'], { cwd: process.cwd() });
    gitSync(['rev-parse', 'HEAD'], { cwd: process.cwd() });
    assert.equal(rec.calls.length, 2);
    for (const c of rec.calls) {
      assert.equal('env' in c.options, false, 'a CLI run passes no env, so the child inherits process.env');
    }
    assert.equal(process.env.GIT_EXTERNAL_DIFF, PLANTED.GIT_EXTERNAL_DIFF, 'the planted variable is really in process.env');
  });

  it('hosted gitSync refuses what the allow-list refuses, before spawning anything', () => {
    assert.throws(() => gitSync(['config', 'core.fsmonitor', '/x'], { hosted: true }), HostedModeViolation);
    assert.throws(() => gitSync(['diff', '/etc/passwd', '/dev/null'], { hosted: true }), HostedModeViolation);
    assert.equal(rec.calls.length, 0, 'nothing was spawned');
  });
});

describe('GT-3.11: control pair — the implicit no-index diff is refused on a hosted scan', () => {
  it('refused: two paths outside the repository (absolute, parent-relative, mixed, after --)', () => {
    assert.equal(ok('diff', '/etc/passwd', '/dev/null'), false);
    assert.equal(ok('diff', '../x', 'y'), false);
    assert.equal(ok('diff', 'x', '../../y'), false);
    assert.equal(ok('diff', 'a/../../b', 'c'), false);
    assert.equal(ok('diff', '--', '/etc/passwd'), false);
    assert.equal(ok('diff', '--numstat', '--', '../x', '../y'), false);
    assert.equal(ok('diff', 'C:\\Windows\\win.ini', 'NUL'), false);
    assert.equal(ok('diff', '..\\x', 'y'), false);
    assert.equal(ok('diff', '\\\\host\\share\\f', 'y'), false);
  });

  it('refused through the shell-string form too', () => {
    assert.equal(hostedMode.isGitOnlyShell('git diff /etc/passwd /dev/null'), false);
    assert.equal(hostedMode.isGitOnlyShell('git diff ../x y'), false);
  });

  it('CONTROL — every legitimate diff shape still passes', () => {
    assert.equal(ok('diff', '--numstat', '-C', 'base..HEAD'), true);
    assert.equal(ok('diff', '--numstat', '-C', 'base...HEAD'), true);
    assert.equal(ok('diff', '--', '.'), true);
    assert.equal(ok('diff', '--unified=3', 'abc123..HEAD', '--', '.'), true);
    assert.equal(ok('diff', '--unified=3', 'HEAD~1', 'HEAD', '--', '.'), true);
    assert.equal(ok('diff', '--name-only', 'HEAD~1..HEAD'), true);
    assert.equal(ok('diff', '--cached', '--name-only', '--diff-filter=ACMR'), true);
    assert.equal(ok('diff', '--', 'src/a.js', 'src/b/c.js'), true);
    assert.equal(ok('diff', 'origin/feature..HEAD', '--', './src'), true);
    assert.equal(hostedMode.isGitOnlyShell('git diff HEAD~1..HEAD'), true);
  });

  it('the `..` rule is segment-aware: a revision range containing dots is not an escape', () => {
    assert.equal(ok('diff', 'a..b'), true);
    assert.equal(ok('diff', 'v1.0..v1.1'), true);
    assert.equal(ok('diff', '..'), false);
    assert.equal(ok('diff', '../'), false);
  });

  it('other subcommands keep their own rules (the path rule is diff-only, log still takes repo paths)', () => {
    assert.equal(ok('log', '--format=%s', 'abc..HEAD', '--', 'src/a.js'), true);
    assert.equal(ok('check-ignore', '-q', '--', 'a/b.env'), true);
  });
});


describe('GT-3.11 review of PR 7131: a refused hosted git call is "no answer", never a crash', () => {
  let rec;
  beforeEach(() => { rec = recordSpawns(); });
  afterEach(() => { rec.restore(); });

  it('a repo file named a::b.js: hosted _execFile returns a failed result, spawns nothing, throws nothing', () => {
    const mod = new BaseModule('probe', 'probe');
    mod.hosted = true;
    const r = mod._execFile('git', ['log', '-n', '1', '--format=%at', '--', 'a::b.js'], { cwd: process.cwd() });
    assert.equal(r.exitCode, 1);
    assert.equal(r.refused, true);
    assert.match(r.stderr, /not checked: refused by the hosted-scan guard/);
    assert.equal(rec.calls.length, 0, 'a refused call never reaches the spawn');
  });

  it('control: the same call on an ordinary file name still spawns git', () => {
    const mod = new BaseModule('probe', 'probe');
    mod.hosted = true;
    const r = mod._execFile('git', ['log', '-n', '1', '--format=%at', '--', 'a.js'], { cwd: process.cwd() });
    assert.equal(r.refused, undefined);
    assert.equal(rec.calls.length, 1);
  });

  it('the shell form likewise: a refused git string is a failed result', () => {
    const mod = new BaseModule('probe', 'probe');
    mod.hosted = true;
    const r = mod._exec('git diff /etc/passwd /dev/null');
    assert.equal(r.refused, true);
    assert.equal(rec.calls.length, 0);
  });

  it('control: anything that is not git still throws under hosted mode (a "failed" tsc would read as compile errors)', () => {
    const mod = new BaseModule('probe', 'probe');
    mod.hosted = true;
    assert.throws(() => mod._execFile('npx', ['tsc']), HostedModeViolation);
    assert.throws(() => mod._exec('npm audit --json'), HostedModeViolation);
    assert.equal(rec.calls.length, 0);
  });
});

describe('GT-3.11 review of PR 7131: no leading ~ in a shell-form git word (the shell expands it out of the repo)', () => {
  it('git diff ~/a ~/b and ~root/x are refused in the shell form', () => {
    assert.equal(isAllowedHostedExec('git diff ~/a ~/b'), false);
    assert.equal(isAllowedHostedExec('git diff ~root/x ~root/y'), false);
  });
  it('control: a ~ inside a revision (HEAD~1) still passes', () => {
    assert.equal(isAllowedHostedExec('git diff --name-only HEAD~1'), true);
  });
});
