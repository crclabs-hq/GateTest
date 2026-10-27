#!/usr/bin/env node
'use strict';
/**
 * Stop hook — the definition of done. The agent is about to stop; GateTest
 * looks at what it changed and, when the work is not actually done, answers
 * {"decision":"block","reason":"..."} so it keeps going.
 *
 * What it looks at: the working tree against HEAD (staged, unstaged and
 * untracked files); when the tree is clean, the commits since the merge-base.
 * What it checks: the engine's fake-fix rules over that diff (stubs, TODOs,
 * skipped / removed tests, symptom patches) and the engine's quick suite over
 * the changed files (secrets and every other blocking finding).
 *
 * Never blocks on: a clean or empty diff; stop_hook_active (Claude Code is
 * already continuing because of a stop hook - blocking again would loop);
 * a timeout, a missing engine or a broken checkout (those are said, as a
 * systemMessage that blocks nothing: "not checked" is never a pass).
 */
const path = require('path');
const lib = (name) => require(path.join(__dirname, '..', 'lib', name));
const { main, stopBlock, note, plural } = lib('hook-io');
const { repoRoot, changeSet } = lib('git-state');
const engine = lib('engine');
const { buildVerdict } = lib('verdict');

const TOTAL_BUDGET_MS = 55000;
const MAX_FILES = 150;

/** Pick what to judge: the working tree, or the branch when the tree is clean. */
function pickChanges(root, loaded) {
  const work = changeSet(root, 'worktree');
  if (work.files.length || work.diff.trim()) return { changes: work, label: 'working tree' };
  const base = loaded.resolveDiffBase ? loaded.resolveDiffBase({ projectRoot: root }) : null;
  if (!base) return { changes: work, label: 'working tree', noBase: true };
  return { changes: changeSet(root, 'branch', { mergeBase: base.mergeBase }), label: `commits since ${base.ref}` };
}

async function run(input, deps = {}) {
  const env = deps.env || process.env;
  // The loop guard. Claude Code sets this when it is already continuing because
  // a Stop hook blocked; a second block on a condition that cannot resolve loops.
  if (input && input.stop_hook_active === true) return null;
  const started = Date.now();
  const cwd = (input && input.cwd) || env.CLAUDE_PROJECT_DIR || process.cwd();
  const root = repoRoot(cwd);
  if (!root) return note('GateTest: not checked — this directory is not a git repository, so there is no diff to judge.');

  const found = engine.locate({ env, cwd: root });
  if (!found) return note('GateTest: not checked — the engine (@gatetest/cli) is not installed yet. It installs in the background at session start; set GATETEST_ENGINE_ROOT to use an existing copy.');
  const loaded = engine.load(found.root);
  if (!loaded.judgeDiffPatterns) return note(`GateTest: not checked — this engine version (${found.source}) lacks ${loaded.missing.join(', ')}; update @gatetest/cli.`);

  const { changes, label, noBase } = pickChanges(root, loaded);
  if (noBase) return note('GateTest: not checked — the working tree is clean and no base branch resolves, so there is no diff to judge.');
  if (!changes.ok && !changes.files.length) return note('GateTest: not checked — git could not produce the diff.');
  if (!changes.diff.trim() && !changes.files.length) return null; // empty diff: nothing to say

  const patterns = loaded.judgeDiffPatterns(changes.diff);
  const notChecked = [...changes.notes];
  const files = changes.files.slice(0, MAX_FILES);
  if (changes.files.length > MAX_FILES) notChecked.push(`the quick suite read the first ${MAX_FILES} of ${changes.files.length} changed files`);

  let suiteBlocking = [];
  const remaining = TOTAL_BUDGET_MS - (Date.now() - started);
  const suite = remaining < 3000
    ? { status: 'timeout' }
    : engine.runQuickSuite({ root: found.root, projectRoot: root, files, timeoutMs: Math.min(engine.suiteTimeoutMs(env), remaining), env });
  if (suite.status === 'ok') {
    suiteBlocking = suite.blocking;
    if (suite.skipped && suite.skipped.length) notChecked.push(`${suite.skipped.slice(0, 3).join(', ')} ${suite.skipped.length === 1 ? 'has' : 'have'} a backslash in the name, which the engine cannot read, so ${suite.skipped.length === 1 ? 'its' : 'their'} secrets were not checked`);
  }
  else if (suite.status === 'timeout') notChecked.push('the quick suite timed out (secrets and other module findings were not checked)');
  else notChecked.push(`the quick suite did not run (${suite.detail})`);

  const verdict = buildVerdict({ patterns, suiteBlocking });
  const caveat = notChecked.length ? ` Not checked: ${notChecked.join('; ')}.` : '';
  if (verdict.block) return { ...stopBlock(`${verdict.reason}${caveat}`) };
  const scope = `${plural(changes.files.length, 'file', 'files')} in the ${label}`;
  return note(notChecked.length
    ? `GateTest: not checked —${caveat.replace(/^ Not checked:/, '')} Nothing else blocking in ${scope}.`
    : `GateTest: ${scope} checked — nothing blocking.`);
}

if (require.main === module) main(run);

module.exports = { run };
