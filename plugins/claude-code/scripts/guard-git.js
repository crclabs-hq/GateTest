#!/usr/bin/env node
'use strict';
/**
 * PreToolUse (Bash): `git commit` and `git push` are the two moments a secret
 * or a blocking finding leaves the agent's sandbox for good. Before either,
 * run the engine's quick suite over what is about to go and deny the call
 * when it finds a blocking finding (secrets included).
 *
 * Matching is token-wise (lib/shell-command.js): `echo "git commit"` is not a
 * commit; `git -C sub commit`, `sh -c 'git push'`, `a && git commit`,
 * `{ git commit; }`, `if x; then git commit; fi` and `xargs git commit` are.
 * `cd other && git commit` is judged in `other`; a `cd` whose target cannot be
 * read from the text is "not checked", never a silent pass.
 * A command word that is a bare variable (`$g commit`) cannot be read: it is
 * said to be "not checked" (the Stop hook is the backstop).
 * Every other Bash command costs one tokenise and no output, so it proceeds
 * exactly as before.
 *
 *   commit           the staged files (commit -a: tracked changes; `git add`
 *                    earlier in the same command: everything)
 *   push             the files changed since the merge-base
 *   cannot check     a message that says so, never a deny and never a silent pass
 */
const path = require('path');
const lib = (name) => require(path.join(__dirname, '..', 'lib', name));
const { main, denyTool, note } = lib('hook-io');
const { gitActions } = lib('git-command');
const { repoRoot, changeSet } = lib('git-state');
const engine = lib('engine');
const { buildVerdict } = lib('verdict');

const MAX_FILES = 150;

function scopeChanges(root, action, loaded) {
  if (action.kind === 'push') {
    const base = loaded.resolveDiffBase ? loaded.resolveDiffBase({ projectRoot: root }) : null;
    return base ? changeSet(root, 'branch', { mergeBase: base.mergeBase }) : null;
  }
  return changeSet(root, action.scope === 'all' ? 'worktree' : action.scope === 'tracked' ? 'tracked' : 'staged');
}

/** Judge one action; returns an output object or null when it is fine. */
function judge(action, cwd, env) {
  if (action.kind === 'indirect') {
    return note(`GateTest: command not checked — \`${action.word}\` is a variable or substitution used as the command, so whether it runs a git commit or push cannot be read from the text. The Stop check still judges the finished work.`);
  }
  const verb = action.kind === 'push' ? 'push' : 'commit';
  // A `cd "$DIR"` before the git command: where it runs cannot be read from the text.
  if (action.dirUnknown) return note(`GateTest: ${verb} not checked — an earlier \`cd\` in the command goes somewhere that cannot be read from the text (a variable, \`~\`, or no argument), so the repository it runs in is unknown.`);
  const target = action.dir ? path.resolve(cwd, action.dir) : cwd;
  const root = repoRoot(target);
  if (!root) return null; // not a repository: git itself will say so
  const found = engine.locate({ env, cwd: root });
  if (!found) return note(`GateTest: ${verb} not checked — the engine (@gatetest/cli) is not installed yet.`);
  const loaded = engine.load(found.root);
  const changes = scopeChanges(root, action, loaded);
  if (!changes) return note(`GateTest: ${verb} not checked — no base branch resolves, so the commits to push are unknown.`);
  if (!changes.files.length) return null;
  const files = changes.files.slice(0, MAX_FILES);
  const limit = engine.suiteTimeoutMs(env, 45000);
  const suite = engine.runQuickSuite({ root: found.root, projectRoot: root, files, timeoutMs: limit, env });
  if (suite.status !== 'ok') {
    return note(`GateTest: ${verb} not checked — the quick suite ${suite.status === 'timeout' ? `timed out after ${limit / 1000}s` : `did not run (${suite.detail})`}.`);
  }
  const verdict = buildVerdict({ suiteBlocking: suite.blocking });
  if (!verdict.block) {
    const skipped = suite.skipped || [];
    return skipped.length ? note(`GateTest: ${verb} not fully checked — ${skipped.slice(0, 3).join(', ')} ${skipped.length === 1 ? 'has' : 'have'} a backslash in the name, which the engine cannot read, so ${skipped.length === 1 ? 'its' : 'their'} secrets were not checked.`) : null;
  }
  const what = verdict.reason.replace(/^GateTest: not done — /, '').replace(/\. Fix these, then finish\.$/, '');
  return denyTool(`GateTest: ${verb} blocked — ${what}. Fix ${verb === 'push' ? 'these in the commits' : 'these'}, then ${verb} again.`);
}

async function run(input, deps = {}) {
  if (!input || input.tool_name !== 'Bash') return null;
  const command = input.tool_input && input.tool_input.command;
  const actions = gitActions(command);
  if (!actions.length) return null;
  const env = deps.env || process.env;
  const cwd = input.cwd || env.CLAUDE_PROJECT_DIR || process.cwd();
  let message = null;
  for (const action of actions) {
    const out = judge(action, cwd, env);
    if (out && out.hookSpecificOutput) return out; // the first deny wins
    message = message || out;
  }
  return message;
}

if (require.main === module) main(run);

module.exports = { run };
