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

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const h = require('./claude-code-plugin-helpers');

const made = [];
const repo = () => { const d = h.makeRepo(h.BASE_FILES); made.push(d); return d; };
after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });

const guard = (dir, command, env) => h.runHook('guard-git.js', h.bashInput(dir, command), { cwd: dir, env });
const stageSecret = (dir) => {
  h.write(dir, 'src/aws.js', `const accessKey = "${h.AWS_KEY}";\nmodule.exports = { accessKey };\n`);
  h.git(dir, 'add', 'src/aws.js');
};

describe('git commit', () => {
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
    for (const command of ['echo "git commit"', "echo 'git commit -m x' >> notes.txt", 'git status && echo git commit', 'grep "git push" README.md']) {
      const r = await guard(dir, command);
      assert.equal(r.stdout.trim(), '', `${command} must not be treated as a commit`);
    }
  });

  it('commits written other ways ARE matched (control for the pair above)', async () => {
    const dir = repo();
    stageSecret(dir);
    for (const command of ['git -C . commit -m x', 'cd . && git commit -m x', 'bash -c "git commit -m x"', 'FOO=1 git commit -m x', 'git commit -m "$(cat <<\'EOF\'\nmsg\nEOF\n)"']) {
      const r = await guard(dir, command);
      assert.equal(h.decisionOf(r.json), 'deny', `${command} must be treated as a commit: ${r.stdout}`);
    }
  });

  it('`git add . && git commit` is judged on what the add will stage', async () => {
    const dir = repo();
    h.write(dir, 'src/aws.js', `const accessKey = "${h.AWS_KEY}";\n`); // untracked, nothing staged yet
    const compound = await guard(dir, 'git add . && git commit -m x');
    assert.equal(h.decisionOf(compound.json), 'deny', compound.stdout);
    const plain = await guard(dir, 'git commit -m x');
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
    const read = await h.runHook('guard-git.js', { ...h.bashInput(dir, 'git commit -m x'), tool_name: 'Read' }, { cwd: dir });
    assert.equal(read.stdout.trim(), '');
    for (const command of ['ls -la', 'npm test', 'git status', 'git diff --cached']) {
      assert.equal((await guard(dir, command)).stdout.trim(), '', command);
    }
  });
});

describe('git push', () => {
  it('a secret in a commit on the branch is DENIED; the same branch without it is allowed', async () => {
    const clean = repo();
    h.git(clean, 'checkout', '-q', '-b', 'feature');
    h.applyHonestEdit(clean);
    h.git(clean, 'add', '-A');
    h.git(clean, 'commit', '-q', '-m', 'honest');
    assert.equal((await guard(clean, 'git push -u origin feature')).stdout.trim(), '');

    const dirty = repo();
    h.git(dirty, 'checkout', '-q', '-b', 'feature');
    stageSecret(dirty);
    h.git(dirty, 'commit', '-q', '-m', 'oops');
    const r = await guard(dirty, 'git push -u origin feature');
    assert.equal(h.decisionOf(r.json), 'deny', r.stdout);
    assert.match(r.json.hookSpecificOutput.permissionDecisionReason, /push blocked — 1 secret in the diff \(src\/aws\.js:1\)/);
  });
});

describe('not checked is said, never a deny', () => {
  it('a suite that times out: a message, no deny', async () => {
    const dir = repo();
    stageSecret(dir);
    const engine = h.tmp(); made.push(engine);
    h.write(engine, 'package.json', JSON.stringify({ name: '@gatetest/cli', version: '0.0.0' }));
    h.write(engine, 'bin/gatetest.js', 'setTimeout(() => {}, 60000);\n');
    const r = await guard(dir, 'git commit -m x', h.hookEnv({ GATETEST_ENGINE_ROOT: engine, GATETEST_SUITE_TIMEOUT_MS: '400' }));
    assert.equal(h.decisionOf(r.json), undefined);
    assert.match(r.json.systemMessage, /commit not checked — the quick suite timed out/);
  });
});
