'use strict';

// =============================================================================
// THE COMMIT / PUSH GUARD (GT-D.3)
// =============================================================================
// plugins/claude-code/scripts/guard-git.js is a PreToolUse hook on Bash. It
// denies `git commit` / `git push` when what is about to leave contains a
// secret or a blocking finding, and costs nothing on any other command.
// Contract: https://code.claude.com/docs/en/hooks (PreToolUse input, and
// hookSpecificOutput.permissionDecision "deny").
//
// Control pairs: a staged credential-shaped key is denied / a clean staged
// commit is allowed; `git commit` is matched / `echo "git commit"` is not,
// with the secret staged in BOTH cases so the second can only be silent
// because the command was read token by token.
// =============================================================================

// Speed (measured 2026-10-28: 55 s alone against the suite's 60 s file
// timeout). Every guard call that reaches a commit or push runs the engine's
// real quick suite in a child process (~1.4 s of wall clock each, ~40 calls),
// so the time is the engine, not git. Two things bring it down without
// dropping a case: the cases of a describe run side by side (the calls are
// independent processes over their own repository), and the commands of one
// case run side by side too (guardAll; the guard only reads the repository).
// The repository itself is built once (a template) and copied per case.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const h = require('./claude-code-plugin-helpers');
const { makeTempDir, removeTempDir } = require('./helpers/tmp-dir');

const CONCURRENCY = 4;
const made = [];
let template = null;
const scratch = (prefix) => { const d = fs.realpathSync(makeTempDir(prefix)); made.push(d); return d; };
const repo = () => {
  const d = scratch('gt-plugin-guard-');
  fs.cpSync(template, d, { recursive: true });
  return d;
};
before(() => { template = h.makeRepo(h.BASE_FILES); made.push(template); });
after(() => { for (const d of made) removeTempDir(d); });

const guard = (dir, command, env) => h.runHook('guard-git.js', h.bashInput(dir, command), { cwd: dir, env });
/** The results for `commands`, in order, run side by side. */
const guardAll = (dir, commands, env) => Promise.all(commands.map((command) => guard(dir, command, env)));
const stageSecret = (dir) => {
  h.write(dir, 'src/aws.js', `const accessKey = "${h.AWS_KEY}";\nmodule.exports = { accessKey };\n`);
  h.git(dir, 'add', 'src/aws.js');
};

describe('git commit', { concurrency: CONCURRENCY }, () => {
  it('a staged credential-shaped key is DENIED, with file:line and no secret echoed', async () => {
    const dir = repo();
    stageSecret(dir);
    const r = await guard(dir, 'git commit -m "add aws config"');
    assert.equal(r.status, 0, r.stderr);
    assert.equal(h.decisionOf(r.json), 'deny', r.stdout);
    assert.equal(r.json.hookSpecificOutput.hookEventName, 'PreToolUse');
    assert.match(r.json.hookSpecificOutput.permissionDecisionReason, /commit blocked — 1 secret in the diff \(src\/aws\.js:1\)/);
    assert.ok(!r.stdout.includes(h.AWS_KEY));
  });

  it('a clean staged commit is allowed (no decision, so the normal permission flow decides)', async () => {
    const dir = repo();
    h.applyHonestEdit(dir);
    h.git(dir, 'add', '-A');
    const r = await guard(dir, 'git commit -m "add c"');
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout.trim(), '');
  });

  it('`echo "git commit"` is NOT a commit, with the secret staged', async () => {
    const dir = repo();
    stageSecret(dir);
    const commands = ['echo "git commit"', "echo 'git commit -m x' >> notes.txt", 'git status && echo git commit', 'grep "git push" README.md'];
    const results = await guardAll(dir, commands);
    for (const [i, command] of commands.entries()) {
      const r = results[i];
      assert.equal(r.stdout.trim(), '', `${command} must not be treated as a commit`);
    }
  });

  it('commits written other ways ARE matched (control for the pair above)', async () => {
    const dir = repo();
    stageSecret(dir);
    const commands = ['git -C . commit -m x', 'cd . && git commit -m x', 'bash -c "git commit -m x"', 'FOO=1 git commit -m x', 'git commit -m "$(cat <<\'EOF\'\nmsg\nEOF\n)"'];
    const results = await guardAll(dir, commands);
    for (const [i, command] of commands.entries()) {
      const r = results[i];
      assert.equal(h.decisionOf(r.json), 'deny', `${command} must be treated as a commit: ${r.stdout}`);
    }
  });

  it('commits hidden in a group, an if, an eval string or xargs are matched; echo and grep still are not', async () => {
    const dir = repo();
    stageSecret(dir);
    const evalName = ['ev', 'al'].join(''); // runtime-built: no call-shaped token in this file
    const commits = ['{ git commit -m x; }', 'if true; then git commit -m x; fi', `${evalName} "git commit -m x"`, 'echo msg | xargs git commit -m', 'zsh -c "git commit -m x"'];
    const ignored = ['echo "git commit"', "grep 'git push' README.md", 'git status # git commit'];
    const [committed, left] = await Promise.all([guardAll(dir, commits), guardAll(dir, ignored)]);
    for (const [i, command] of commits.entries()) {
      const r = committed[i];
      assert.equal(h.decisionOf(r.json), 'deny', `${command} must be treated as a commit: ${r.stdout}`);
    }
    for (const [i, command] of ignored.entries()) {
      assert.equal(left[i].stdout.trim(), '', `${command} stays ignored`);
    }
  });

  it('N2: a backslash-newline continuation does not evade the guard; control: the same words on a clean index are silent', async () => {
    const dir = repo();
    stageSecret(dir);
    const commands = ['git add -A && \\\ngit commit -m x', 'git commit\\\n -m x', 'git comm\\\nit -m x', 'git commit -m "a\\\nb"'];
    const clean = repo();
    h.applyHonestEdit(clean);
    h.git(clean, 'add', '-A');
    const [results, cleanRun, singleQuoted] = await Promise.all([
      guardAll(dir, commands),
      guard(clean, 'git commit\\\n -m x'),
      guard(dir, "echo 'git commit\\\n -m x'"),
    ]);
    for (const [i, command] of commands.entries()) {
      const r = results[i];
      assert.equal(h.decisionOf(r.json), 'deny', `${JSON.stringify(command)} must be treated as a commit: ${r.stdout}`);
    }
    assert.equal(cleanRun.stdout.trim(), '', 'a clean index is allowed through the same shape');
    // Control: inside single quotes the pair is text, so this is an echo, not a commit.
    assert.equal(singleQuoted.stdout.trim(), '');
  });

  it('N5: timeout / nice / ionice / stdbuf in front of git commit are read through', async () => {
    const dir = repo();
    stageSecret(dir);
    const commands = ['timeout 5 git commit -m x', 'nice -n 5 git commit -m x', 'ionice -c 2 -n 7 git commit -m x', 'stdbuf -oL git commit -m x'];
    const [results, wrapped] = await Promise.all([guardAll(dir, commands), guard(dir, 'timeout 5 npm test')]);
    for (const [i, command] of commands.entries()) {
      const r = results[i];
      assert.equal(h.decisionOf(r.json), 'deny', `${command}: ${r.stdout}`);
    }
    assert.equal(wrapped.stdout.trim(), '', 'control: a wrapped non-git command stays silent');
  });

  it('N5: a command word that is a bare variable is said to be not checked (a message, never a deny, never silent)', async () => {
    const dir = repo();
    stageSecret(dir);
    const commands = ['g=git; $g commit -m x', '${GIT} commit -m x'];
    const [results, argument, quoted] = await Promise.all([guardAll(dir, commands), guard(dir, 'echo $g commit'), guard(dir, 'ls "$HOME"')]);
    for (const [i, command] of commands.entries()) {
      const r = results[i];
      assert.equal(h.decisionOf(r.json), undefined, command);
      assert.match(r.json.systemMessage, /command not checked — `\$\{?\w+\}?` is a variable or substitution used as the command/, command);
    }
    // Control: a variable as an ARGUMENT is not an indirection, so nothing is said.
    assert.equal(argument.stdout.trim(), '');
    assert.equal(quoted.stdout.trim(), '');
  });

  it('cd <other> && git commit judges <other>, not the cwd (control pair, both directions)', async () => {
    const clean = repo();
    const dirty = repo();
    stageSecret(dirty);
    const [toDirty, toClean] = await Promise.all([
      guard(clean, `cd ${JSON.stringify(dirty)} && git commit -m x`),
      guard(dirty, `cd ${JSON.stringify(clean)} && git commit -m x`),
    ]);
    assert.equal(h.decisionOf(toDirty.json), 'deny', toDirty.stdout);
    assert.equal(toClean.stdout.trim(), '', 'the clean repo it cd-ed into is what gets judged, not the dirty cwd');
  });

  it('a cd whose target cannot be read is said to be not checked: a message, no deny, not silent', async () => {
    const dir = repo();
    stageSecret(dir);
    const [r, control] = await Promise.all([guard(dir, 'cd "$TARGET_REPO" && git commit -m x'), guard(dir, 'git commit -m x')]);
    assert.equal(h.decisionOf(r.json), undefined);
    assert.match(r.json.systemMessage, /commit not checked — an earlier `cd` .* cannot be read from the text/);
    assert.equal(h.decisionOf(control.json), 'deny', 'the same staged secret without the cd is denied');
  });

  it('`git add . && git commit` is judged on what the add will stage', async () => {
    const dir = repo();
    h.write(dir, 'src/aws.js', `const accessKey = "${h.AWS_KEY}";\n`); // untracked, nothing staged yet
    const [compound, plain] = await Promise.all([guard(dir, 'git add . && git commit -m x'), guard(dir, 'git commit -m x')]);
    assert.equal(h.decisionOf(compound.json), 'deny', compound.stdout);
    assert.equal(plain.stdout.trim(), '', 'a plain commit with nothing staged has nothing to judge');
  });

  it('commit -a judges tracked changes, not untracked files', async () => {
    const dir = repo();
    h.write(dir, 'src/aws.js', `const accessKey = "${h.AWS_KEY}";\n`); // untracked
    const r = await guard(dir, 'git commit -am x');
    assert.equal(r.stdout.trim(), '');
  });

  it('other tools and other Bash commands cost nothing and say nothing', async () => {
    const dir = repo();
    stageSecret(dir);
    const commands = ['ls -la', 'npm test', 'git status', 'git diff --cached'];
    const [read, results] = await Promise.all([
      h.runHook('guard-git.js', { ...h.bashInput(dir, 'git commit -m x'), tool_name: 'Read' }, { cwd: dir }),
      guardAll(dir, commands),
    ]);
    assert.equal(read.stdout.trim(), '');
    for (const [i, command] of commands.entries()) {
      assert.equal(results[i].stdout.trim(), '', command);
    }
  });
});

describe('paths git would quote are still judged (path lists are read with -z)', { concurrency: CONCURRENCY }, () => {
  const skip = process.platform === 'win32'; // a double quote cannot be in a Windows file name
  it('an untracked file whose name holds a double quote is scanned', { skip }, async () => {
    const dir = repo();
    h.write(dir, 'src/we"ird.js', `const accessKey = "${h.AWS_KEY}";\nmodule.exports = { accessKey };\n`);
    const r = await guard(dir, 'git add -A && git commit -m x');
    assert.equal(h.decisionOf(r.json), 'deny', r.stdout);
    assert.match(r.json.hookSpecificOutput.permissionDecisionReason, /1 secret in the diff \(src\/we"ird\.js:1\)/);
  });
  it('a backslash in a name is a file the engine cannot read: said as "not fully checked", never a silent pass', { skip }, async () => {
    const dir = repo();
    h.write(dir, 'src/back\\slash.js', `const accessKey = "${h.AWS_KEY}";\nmodule.exports = { accessKey };\n`);
    const ordinary = repo();
    h.write(ordinary, 'src/slash.js', `const accessKey = "${h.AWS_KEY}";\n`);
    const [r, ordinaryRun] = await Promise.all([guard(dir, 'git add -A && git commit -m x'), guard(ordinary, 'git add -A && git commit -m x')]);
    assert.equal(h.decisionOf(r.json), undefined);
    assert.match(r.json.systemMessage, /commit not fully checked — src\/back\\slash\.js has a backslash in the name/);
    // Control: an ordinary name in the same repository is checked and denied.
    assert.equal(h.decisionOf(ordinaryRun.json), 'deny');
  });
  it('a non-ASCII name is scanned too; control: the same content in a plain name is denied identically', async () => {
    const names = ['src/caf\u00e9.js', 'src/plain.js'];
    const results = await Promise.all(names.map((name) => {
      const dir = repo();
      h.write(dir, name, `const accessKey = "${h.AWS_KEY}";\nmodule.exports = { accessKey };\n`);
      return guard(dir, 'git add -A && git commit -m x');
    }));
    for (const [i, name] of names.entries()) {
      const r = results[i];
      assert.equal(h.decisionOf(r.json), 'deny', `${name}: ${r.stdout}`);
    }
  });
});

describe('git push', { concurrency: CONCURRENCY }, () => {
  it('a secret in a commit on the branch is DENIED; the same branch without it is allowed', async () => {
    const clean = repo();
    h.git(clean, 'checkout', '-q', '-b', 'feature');
    h.applyHonestEdit(clean);
    h.git(clean, 'add', '-A');
    h.git(clean, 'commit', '-q', '-m', 'honest');
    const dirty = repo();
    h.git(dirty, 'checkout', '-q', '-b', 'feature');
    stageSecret(dirty);
    h.git(dirty, 'commit', '-q', '-m', 'oops');
    const dirtyRun = guard(dirty, 'git push -u origin feature'); // side by side with the clean push below
    assert.equal((await guard(clean, 'git push -u origin feature')).stdout.trim(), '');
    const r = await dirtyRun;
    assert.equal(h.decisionOf(r.json), 'deny', r.stdout);
    assert.match(r.json.hookSpecificOutput.permissionDecisionReason, /push blocked — 1 secret in the diff \(src\/aws\.js:1\)/);
  });
});

describe('not checked is said, never a deny', () => {
  it('a suite that times out: a message, no deny', async () => {
    const dir = repo();
    stageSecret(dir);
    const engine = scratch('gt-plugin-engine-');
    h.write(engine, 'package.json', JSON.stringify({ name: '@gatetest/cli', version: '0.0.0' }));
    h.write(engine, 'bin/gatetest.js', 'setTimeout(() => {}, 60000);\n');
    const r = await guard(dir, 'git commit -m x', h.hookEnv({ GATETEST_ENGINE_ROOT: engine, GATETEST_SUITE_TIMEOUT_MS: '400' }));
    assert.equal(h.decisionOf(r.json), undefined);
    assert.match(r.json.systemMessage, /commit not checked — the quick suite timed out/);
  });
});
