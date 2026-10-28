'use strict';
/**
 * The adapter runtime. A protocol (one per agent, protocol.js) says, per
 * event, which guard to ask, how to turn the agent's hook payload into the
 * Claude Code hook input the guards take, and how to render the guard's
 * answer in the agent's own block / deny dialect. This file does the rest:
 * read stdin, call the guard, print, exit.
 *
 * Never crashes the agent: an exception is a "not checked" line on stderr and
 * exit 0 (a hook that dies silently would read as a pass; one that exits
 * non-zero could wedge an agent that treats it as a block).
 */
const path = require('path');
const { readInput } = require(path.join(__dirname, '..', '..', 'claude-code', 'lib', 'hook-io'));
const guards = require('./guards');

/**
 * What a guard said, in one shape, whatever the agent. `unknown` is a result
 * this adapter does not recognise: it is reported, never treated as a pass.
 * @returns {{ kind: 'none'|'block'|'deny'|'ask'|'note'|'unknown', text?: string }}
 */
function classify(out) {
  if (!out) return { kind: 'none' };
  const h = out.hookSpecificOutput;
  if (out.decision === 'block') return { kind: 'block', text: String(out.reason || '') };
  if (h && h.permissionDecision === 'deny') return { kind: 'deny', text: String(h.permissionDecisionReason || '') };
  if (h && h.permissionDecision === 'ask') return { kind: 'ask', text: String(h.permissionDecisionReason || '') };
  if (out.systemMessage) return { kind: 'note', text: String(out.systemMessage) };
  return { kind: 'unknown', text: JSON.stringify(out).slice(0, 160) };
}

const notChecked = (why) => ({ stdout: null, stderr: `GateTest: not checked — ${why}`, exitCode: 0 });

/**
 * @returns {Promise<{ stdout: object|null, stderr: string|null, exitCode: number }>}
 */
async function runEvent(protocol, event, payload, deps = {}) {
  const spec = protocol.events[event];
  if (!spec) return notChecked(`${protocol.agent} event "${event}" is not one this adapter handles.`);
  const input = spec.toClaude(payload || {});
  if (!input) return { stdout: null, stderr: null, exitCode: 0 }; // an event the gate does not judge (another tool, an aborted run)
  const result = classify(await guards[spec.guard](input, deps));
  if (result.kind === 'unknown') return notChecked(`the ${spec.guard} check answered in a shape this adapter does not know (${result.text}).`);
  return spec.render(result, payload || {});
}

function write(result) {
  if (result.stdout) process.stdout.write(`${JSON.stringify(result.stdout)}\n`);
  if (result.stderr) process.stderr.write(`${result.stderr}\n`);
  process.exitCode = result.exitCode;
}

/** The entry point every adapter's hook.js calls: `node hook.js <event>`. */
async function main(protocol, argv = process.argv, deps = {}) {
  try {
    const event = argv[2];
    write(await runEvent(protocol, event, await readInput(), deps));
  } catch (err) {
    write(notChecked(`the ${protocol.agent} adapter failed (${String((err && err.message) || err).slice(0, 160)})`));
  }
}

module.exports = { runEvent, main, classify };
