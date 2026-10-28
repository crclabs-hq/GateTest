'use strict';
/**
 * The three questions every agent adapter asks, answered by the Claude Code
 * plugin's own scripts. Doctrine #4: this file imports the plugin's `run`
 * functions; it holds no rule, no regex and no copy of what they do.
 *
 *   stop    plugins/claude-code/scripts/stop.js          (is the work done?)
 *   shell   guard-git.js + guard-install.js              (may this command run?)
 *   write   the engine's own fake-fix judge over one proposed edit (adapters/lib/proposed-write.js)
 *
 * Every guard takes and returns the Claude Code hook shape (see
 * plugins/claude-code/lib/hook-io.js); an adapter's protocol.js translates
 * that shape to and from its agent's.
 */
const path = require('path');

const scripts = path.join(__dirname, '..', '..', 'claude-code', 'scripts');
const stopScript = require(path.join(scripts, 'stop.js'));
const gitScript = require(path.join(scripts, 'guard-git.js'));
const installScript = require(path.join(scripts, 'guard-install.js'));
const { judgeProposedWrite } = require('./proposed-write');

const PRIORITY = ['deny', 'ask'];

const permission = (out) => out && out.hookSpecificOutput && out.hookSpecificOutput.permissionDecision;

/**
 * A command can trip both the git guard and the install guard. The first deny
 * wins, then the first ask; otherwise the messages are joined so nothing the
 * guards said ("not checked" included) is dropped.
 */
async function runShell(input, deps = {}) {
  const outs = [];
  for (const guard of [gitScript, installScript]) outs.push(await guard.run(input, deps));
  for (const wanted of PRIORITY) {
    const hit = outs.find((o) => permission(o) === wanted);
    if (hit) return hit;
  }
  const notes = outs.filter((o) => o && o.systemMessage).map((o) => o.systemMessage);
  if (notes.length) return { systemMessage: notes.join(' ') };
  return outs.find(Boolean) || null;
}

module.exports = {
  stop: (input, deps = {}) => stopScript.run(input, deps),
  shell: runShell,
  write: (input, deps = {}) => judgeProposedWrite(input, deps),
};
