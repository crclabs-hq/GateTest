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
  it('reserved words, groups and xargs introduce a command; they are not the command', () => {
    for (const c of ['{ git commit; }', 'if true; then git commit; fi', 'while true; do git commit; done', '! git commit',
      'xargs git commit', 'xargs -I {} git commit -m {}', 'time nohup git commit', 'if x; then command exec git commit; fi']) {
      assert.ok(progs(c).some((p) => p.startsWith('git commit')), `${c} runs a commit: ${JSON.stringify(progs(c))}`);
    }
  });
  it('the string eval and shell -c run is parsed again', () => {
    const evalName = ['ev', 'al'].join(''); // built at runtime: no call-shaped token in this file
    assert.ok(progs(`${evalName} "git commit"`).includes('git commit'));
    assert.ok(progs(`${evalName} git commit -m x`).includes('git commit -m x'));
    for (const sh of ['bash', 'sh', 'zsh']) assert.ok(progs(`${sh} -c "git commit"`).includes('git commit'), sh);
  });
  it('control: the same words as text stay text', () => {
    for (const c of ['echo "git commit"', "grep 'git push' README.md", 'git status # git commit', 'echo if then git commit fi', 'echo xargs git commit']) {
      assert.ok(!progs(c).some((p) => p.startsWith('git commit') || p.startsWith('git push')), c);
    }
  });
  it('an unbalanced quote does not hang or throw', () => {
    assert.doesNotThrow(() => commandsOf('echo "unterminated $(git commit'));
    assert.deepEqual(commandsOf(''), []);
    assert.deepEqual(commandsOf(null), []);
  });
  it('N2: backslash-newline is a line continuation, removed outside quotes and inside double quotes', () => {
    assert.deepEqual(progs('git add -A && \\\ngit commit -m x'), ['git add -A', 'git commit -m x']);
    assert.deepEqual(progs('git commit\\\n -m x'), ['git commit -m x']);
    assert.deepEqual(progs('git com\\\nmit -m x'), ['git commit -m x'], 'it can split a word');
    assert.deepEqual(progs('echo "a\\\nb"'), ['echo ab'], 'removed inside double quotes');
    // Controls: inside single quotes it is literal; an escaped other character still escapes; a plain newline still ends a command.
    assert.deepEqual(commandsOf("echo 'a\\\nb'"), [['echo', 'a\\\nb']]);
    assert.deepEqual(progs('echo a\\ b'), ['echo a b']);
    assert.deepEqual(commandsOf('echo a\\ b'), [['echo', 'a b']]);
    assert.deepEqual(progs('git status\ngit commit -m x'), ['git status', 'git commit -m x']);
  });
  it('N5: timeout, nice, ionice and stdbuf are wrappers, with their own arguments', () => {
    for (const c of ['timeout 5 git commit -m x', 'timeout -s KILL -k 3 5s git commit -m x', 'timeout --signal=KILL 5 git commit -m x',
      'nice -n 10 git commit -m x', 'nice -10 git commit -m x', 'ionice -c 2 -n 7 git commit -m x', 'ionice -c2 git commit -m x',
      'stdbuf -oL -eL git commit -m x', 'stdbuf -o 0 git commit -m x', 'sudo timeout 5 nice stdbuf -oL git commit -m x']) {
      assert.deepEqual(progs(c), ['git commit -m x'], c);
    }
    // Controls: a wrapper does not swallow the command it runs, and its arguments are not commands.
    assert.deepEqual(progs('timeout 5 sleep 1'), ['sleep 1']);
    assert.deepEqual(progs('echo timeout 5 git commit'), ['echo timeout 5 git commit']);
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
  it('N5: a command word that is a bare variable or substitution is "indirect" (not readable); control: a variable ARGUMENT is not', () => {
    for (const c of ['$g commit -m x', 'g=git; $g commit', '${GIT} push', '$(which git) commit -m x', 'env $g commit', 'timeout 5 $g push']) {
      assert.ok(gitActions(c).some((a) => a.kind === 'indirect'), c);
    }
    assert.deepEqual(gitActions('g=git; $g commit')[0].word, '$g');
    for (const c of ['echo $g commit', 'git commit -m "$msg"', 'cd "$DIR" && git status', 'git log $ref', 'FOO=$x git status']) {
      assert.ok(!gitActions(c).some((a) => a.kind === 'indirect'), c);
    }
    assert.deepEqual(gitActions('timeout 5 git commit -m x').map((a) => a.kind), ['commit']);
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

describe('git-state: diff headers carry the plain path', () => {
  const { plainHeaders } = require('../plugins/claude-code/lib/git-state');
  it('quoted headers are unquoted (quote, backslash, octal bytes); control: plain headers are untouched', () => {
    const quoted = ['diff --git "a/we\\"ird.js" "b/we\\"ird.js"', 'new file mode 100644', '--- /dev/null', '+++ "b/we\\"ird.js"', '@@ -0,0 +1 @@', '+x = "a/q"'].join('\n');
    assert.equal(plainHeaders(quoted), ['diff --git a/we"ird.js b/we"ird.js', 'new file mode 100644', '--- /dev/null', '+++ b/we"ird.js', '@@ -0,0 +1 @@', '+x = "a/q"'].join('\n'));
    assert.ok(plainHeaders('--- "a/back\\\\slash.js"\n+++ "b/caf\\303\\251.js"').includes('+++ b/café.js'));
    const plain = 'diff --git a/x.js b/x.js\n--- a/x.js\n+++ b/x.js\n@@ -1 +1 @@\n-"a"\n+"b"';
    assert.equal(plainHeaders(plain), plain);
  });
  it('N3: a line break in a name stays ONE header line (shown as a mark), so the file is still judged; control: other names are unchanged', () => {
    const quoted = ['diff --git "a/we\\nird.js" "b/we\\nird.js"', '--- /dev/null', '+++ "b/we\\nird.js"', '@@ -0,0 +1 @@', '+x'].join('\n');
    const out = plainHeaders(quoted);
    assert.equal(out, ['diff --git a/we␤ird.js b/we␤ird.js', '--- /dev/null', '+++ b/we␤ird.js', '@@ -0,0 +1 @@', '+x'].join('\n'));
    assert.equal(out.split('\n').length, 5, 'the header did not split into two lines');
    assert.equal(plainHeaders('--- "a/tab\\there.js"'), '--- a/tab\there.js', 'a tab in a name is not a line break');
  });
});

describe('git-command: where the commit runs', () => {
  const only = (c) => gitActions(c).map((a) => ({ kind: a.kind, dir: a.dir, unknown: Boolean(a.dirUnknown) }));
  it('cd <dir> && git commit is judged in <dir>; control: no cd, no dir', () => {
    assert.deepEqual(only('cd other && git commit -m x'), [{ kind: 'commit', dir: 'other', unknown: false }]);
    assert.deepEqual(only('git commit -m x'), [{ kind: 'commit', dir: null, unknown: false }]);
  });
  it('cd and git -C compose; an absolute -C wins', () => {
    assert.equal(gitActions('cd a && git -C b commit -m x')[0].dir, path.join('a', 'b'));
    assert.equal(gitActions('cd a && git -C /abs commit -m x')[0].dir, '/abs');
    assert.equal(gitActions('cd a && cd b && git push')[0].dir, path.join('a', 'b'));
  });
  it("a subshell's cd does not leak out of it", () => {
    assert.deepEqual(only('(cd other && git commit -m x); git commit -m y').map((a) => a.dir), ['other', null]);
    assert.deepEqual(only('bash -c "cd other && git commit"; git push').map((a) => a.dir), ['other', null]);
  });
  it('a cd whose target cannot be read is "unknown", never a guess', () => {
    for (const c of ['cd "$TARGET" && git commit -m x', 'cd && git commit', 'cd - && git commit', 'cd ~/x && git commit', 'cd $(pwd)/x && git commit']) {
      assert.deepEqual(only(c), [{ kind: 'commit', dir: null, unknown: true }], c);
    }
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
  // GT-D.4 superseded test-block-deleted / test-only-added with the
  // test-integrity ids; before this mapping a whole deleted test arrived as a
  // warning-severity test-count-drop and the Stop gate passed it (merge gate
  // run 662). A grouped id blocks at any severity.
  it('the test-integrity ids block and are named, at warning severity too', () => {
    const v = buildVerdict({
      patterns: [hit('test-count-drop', 'tests/a.test.js', 4), hit('test-skipped', 'tests/b.test.js', 7),
        hit('test-focused', 'tests/c.test.js', 2, 'error'), hit('assertion-removed', 'tests/d.test.js', 9, 'error'),
        hit('scoring-edited', 'jest.config.js', 3)],
    });
    assert.equal(v.block, true);
    assert.match(v.reason, /1 test removed \(tests\/a\.test\.js:4\)/);
    assert.match(v.reason, /2 tests skipped \(tests\/b\.test\.js:7, tests\/c\.test\.js:2\)/);
    assert.match(v.reason, /2 tests weakened \(tests\/d\.test\.js:9, jest\.config\.js:3\)/);
  });
  it('control: a snapshot rewrite alone (warning) does not block — updating snapshots is honest work', () => {
    assert.equal(buildVerdict({ patterns: [hit('snapshot-rewritten', 'tests/__snapshots__/a.snap', 1)] }).block, false);
  });
  it('every rule id the groups name is one the engine can emit, so a rename cannot silently unblock', () => {
    const { GROUPS } = require('../plugins/claude-code/lib/verdict');
    const { TEST_INTEGRITY_RULE_IDS } = require('../src/core/rule-identity');
    const detector = fs.readFileSync(path.join(__dirname, '..', 'src', 'modules', 'fake-fix-detector.js'), 'utf8');
    const patternIds = new Set([...detector.matchAll(/\bid:\s*'([a-z0-9-]+)'/g)].map((m) => m[1]));
    assert.ok(patternIds.has('test-skip-added'), 'positive control: the detector source is readable');
    for (const id of GROUPS.flatMap((g) => g.rules)) {
      assert.ok(patternIds.has(id) || TEST_INTEGRITY_RULE_IDS.includes(id), `${id} is not emitted by the engine`);
    }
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
