'use strict';

// Units under the GateTest Claude Code plugin (GT-D.3): the shell reader, the
// git-command reader, the verdict sentence and the engine bootstrap plan.
// Each reader has its positive control (it fires on the real shape) beside the
// idiom that must stay quiet.

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const h = require('./claude-code-plugin-helpers');
const { commandsOf } = require('../plugins/claude-code/lib/shell-command');
const { gitActions } = require('../plugins/claude-code/lib/git-command');
const { buildVerdict } = require('../plugins/claude-code/lib/verdict');
const engine = require('../plugins/claude-code/lib/engine');
const sessionStart = require('../plugins/claude-code/scripts/session-start');

const made = [];
const tmp = () => { const d = h.tmp(); made.push(d); return d; };
after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });

describe('shell-command: what a command RUNS', () => {
  const progs = (c) => commandsOf(c).map((a) => a.join(' '));
  it('splits on && || ; | and newlines; strips env, sudo and time wrappers', () => {
    assert.deepEqual(progs('a x && b y || c; d | e\nf'), ['a x', 'b y', 'c', 'd', 'e', 'f']);
    assert.deepEqual(progs('FOO=1 sudo -u me env A=b git commit'), ['git commit']);
  });
  it('quoted text is one argument, not a command', () => {
    assert.deepEqual(progs('echo "git commit" && echo \'git push\''), ['echo git commit', 'echo git push']);
  });
  it('sh -c bodies and $( ) substitutions are commands too', () => {
    assert.ok(progs('bash -c "cd x && git push"').includes('git push'));
    assert.ok(progs('echo $(git commit -m a)').includes('git commit -m a'));
    assert.ok(progs('echo `git push`').includes('git push'));
  });
  it('a heredoc body is text, not commands', () => {
    assert.deepEqual(progs('cat <<EOF\ngit commit\nEOF\ngit status'), ['cat', 'git status']);
    const msg = "git commit -m \"$(cat <<'EOF'\nfix\ngit push now\nEOF\n)\"";
    assert.ok(!progs(msg).includes('git push now'));
  });
  it('comments and redirects are not arguments', () => {
    assert.deepEqual(progs('echo hi # git commit'), ['echo hi']);
    assert.deepEqual(progs('git status > out.txt 2>&1'), ['git status']);
  });
  it('an unbalanced quote does not hang or throw', () => {
    assert.doesNotThrow(() => commandsOf('echo "unterminated $(git commit'));
    assert.deepEqual(commandsOf(''), []);
    assert.deepEqual(commandsOf(null), []);
  });
});

describe('git-command: commits and pushes', () => {
  it('finds them through global options', () => {
    assert.deepEqual(gitActions('git -C sub -c user.name=x commit -m y'), [{ kind: 'commit', scope: 'staged', dir: 'sub' }]);
    assert.deepEqual(gitActions('git --no-pager push origin HEAD').map((a) => a.kind), ['push']);
  });
  it('is not fooled by the words', () => {
    for (const c of ['echo git commit', 'git log --grep=commit', 'git status', 'git stash push', 'gitk commit']) {
      assert.deepEqual(gitActions(c).map((a) => a.kind).filter((k) => k === 'commit'), [], c);
    }
    // `git stash push` is a stash, not a push of commits.
    assert.deepEqual(gitActions('git stash push'), []);
  });
  it('scope: staged by default, tracked for -a / -am / --all, all after a git add', () => {
    const scope = (c) => gitActions(c)[0].scope;
    assert.equal(scope('git commit -m x'), 'staged');
    assert.equal(scope('git commit -am x'), 'tracked');
    assert.equal(scope('git commit --all -m x'), 'tracked');
    assert.equal(scope('git commit -sam x'), 'tracked');
    assert.equal(scope('git commit -m "-a"'), 'staged');
    assert.equal(scope('git commit --message -a'), 'staged');
    assert.equal(scope('git commit -m x -a'), 'tracked');
    assert.equal(scope('git add -A && git commit -m x'), 'all');
  });
});

describe('verdict: one short, specific sentence', () => {
  const hit = (ruleId, file, line, severity = 'warning') => ({ ruleId, file, line, severity });
  it('the documented shape, with counts, locations and plurals', () => {
    const v = buildVerdict({
      patterns: [hit('return-true-stub', 'src/a.js', 12), hit('return-true-stub', 'src/b.js', 40), hit('test-skip-added', 'tests/x.test.js', 8, 'error')],
    });
    assert.equal(v.block, true);
    assert.equal(v.reason, 'GateTest: not done — 2 stubs added (src/a.js:12, src/b.js:40), 1 test skipped (tests/x.test.js:8). Fix these, then finish.');
  });
  it('long lists are cut to three locations plus a count', () => {
    const many = [1, 2, 3, 4, 5].map((n) => hit('commented-out-code', 'src/a.js', n));
    assert.match(buildVerdict({ patterns: many }).reason, /5 TODOs added \(src\/a\.js:1, src\/a\.js:2, src\/a\.js:3, \+2 more\)/);
  });
  it('warning-only rules outside the done-list do not block (control)', () => {
    const v = buildVerdict({ patterns: [hit('eslint-disable-added', 'src/a.js', 3), hit('any-cast-added', 'src/a.js', 4)] });
    assert.equal(v.block, false);
    assert.equal(v.reason, null);
  });
  it('an error-severity symptom patch and suite findings are named', () => {
    const v = buildVerdict({
      patterns: [hit('ts-ignore-added', 'src/a.ts', 9, 'error')],
      suiteBlocking: [{ module: 'secrets', file: 'src/k.js', line: 1 }, { module: 'syntax', file: 'src/s.js', line: 3 }],
    });
    assert.match(v.reason, /1 secret in the diff \(src\/k\.js:1\)/);
    assert.match(v.reason, /1 symptom patch \(src\/a\.ts:9\)/);
    assert.match(v.reason, /1 blocking finding \(src\/s\.js:3\)/);
  });
  it('nothing found: no block', () => {
    assert.deepEqual(buildVerdict({}), { block: false, reason: null, counts: buildVerdict({}).counts });
  });
});

describe('engine bootstrap', () => {
  it('finds the checkout the plugin sits in, and nothing in an unrelated directory (control pair)', () => {
    const found = engine.locate({ env: {}, cwd: tmp() });
    assert.equal(found.source, 'plugin checkout');
    assert.equal(found.root, h.ROOT);
    assert.equal(engine.locate({ env: {}, cwd: tmp(), pluginRoot: tmp() }), null);
  });
  it('the install plan is scripts-off, into the plugin data dir, and absent without one', () => {
    const plan = engine.installPlan({ CLAUDE_PLUGIN_DATA: path.join(tmp(), 'data') });
    assert.ok(plan.args.includes('--ignore-scripts'));
    assert.ok(plan.args.includes('@gatetest/cli'));
    assert.equal(path.basename(plan.dir), 'engine');
    assert.equal(engine.installPlan({}), null);
  });
  it('session start is silent when the engine exists, and says so when it cannot install', async () => {
    assert.equal(await sessionStart.run({ cwd: tmp() }, { env: {} }), null);
    const noEngine = () => null;
    const nowhere = await sessionStart.run({ cwd: tmp() }, { env: {}, locate: noEngine });
    assert.match(nowhere.systemMessage, /nowhere to install it.*"not checked"/);
    const data = tmp();
    const planned = await sessionStart.run({ cwd: tmp() }, { env: { CLAUDE_PLUGIN_DATA: data }, locate: noEngine, dryRun: true });
    assert.match(planned.systemMessage, /installing the engine in the background/);
    assert.deepEqual(fs.readdirSync(data), [], 'a dry run installs nothing');
  });
});
