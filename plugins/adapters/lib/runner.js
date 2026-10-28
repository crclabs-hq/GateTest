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

/**
 * The payload as an object, or null when stdin held nothing a hook could be given: not JSON, not an
 * object, or `{}`. The plugin's readInput folds all of those into `{}` (right for a Stop hook, which
 * falls back to the working directory); a hook that is asked about ONE command or ONE file must say
 * it could not read what it was asked about, never pass it. readInput stays the one reader: this
 * listens beside it and only decides whether what it parsed was real.
 */
async function readPayload(stream = process.stdin) {
  const chunks = [];
  const keep = (c) => chunks.push(c);
  stream.on('data', keep);
  const parsed = await readInput(stream);
  stream.off('data', keep);
  try {
    const v = JSON.parse(Buffer.concat(chunks).toString('utf8').trim());
    return v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length ? parsed : null;
  } catch { return null; } // error-ok — an unparseable payload is reported as "not checked" by the caller
}

/** A call that names no tool, or a Bash call that names no command (the only shape the shell guards read). */
const commandMissing = (input) => input.tool_name === undefined || input.tool_name === 'Bash'
  && !(input.tool_input && typeof input.tool_input.command === 'string' && input.tool_input.command.trim());

const notCheckedText = (why) => `GateTest: not checked — ${why}`;

/**
 * "Not checked" in the agent's own channel. A protocol may define `fail(event, text)` where
 * its agent reads stdout as the answer (a permission hook that prints nothing or non-JSON is a
 * block in Cursor; plain text on stdout is invalid for a Codex Stop hook); otherwise it is a
 * line on stderr and exit 0, which no agent here treats as a block.
 */
function notChecked(protocol, event, why) {
  const text = notCheckedText(why);
  return (protocol.fail && protocol.fail(event, text)) || { stdout: null, stderr: text, exitCode: 0 };
}

/**
 * @returns {Promise<{ stdout: object|null, stderr: string|null, exitCode: number }>}
 */
async function runEvent(protocol, event, payload, deps = {}) {
  const spec = protocol.events[event];
  if (!spec) return { stdout: null, stderr: notCheckedText(`${protocol.agent} event "${event}" is not one this adapter handles.`), exitCode: 0 };
  // A command or a write is judged from what the payload says; a payload that could not be read is
  // not a command that is fine. Fail open, loudly: "not checked", never a deny and never silence.
  if (payload === null && spec.guard !== 'stop') return notChecked(protocol, event, `the ${protocol.agent} hook payload could not be read as JSON, so the ${spec.guard === 'shell' ? 'command' : 'edit'} was not judged.`);
  const input = spec.toClaude(payload || {});
  if (input && spec.guard === 'shell' && commandMissing(input)) return notChecked(protocol, event, `the ${protocol.agent} hook payload carries no command, so nothing was judged.`);
  if (!input) return { stdout: null, stderr: null, exitCode: 0 }; // an event the gate does not judge (another tool, an aborted run)
  const result = classify(await guards[spec.guard](input, deps));
  if (result.kind === 'unknown') return notChecked(protocol, event, `the ${spec.guard} check answered in a shape this adapter does not know (${result.text}).`);
  return spec.render(result, payload || {});
}

function write(result) {
  if (result.stdout) process.stdout.write(`${JSON.stringify(result.stdout)}\n`);
  if (result.stderr) process.stderr.write(`${result.stderr}\n`);
  process.exitCode = result.exitCode;
}

/** The entry point every adapter's hook.js calls: `node hook.js <event>`. */
async function main(protocol, argv = process.argv, deps = {}) {
  const event = argv[2];
  try {
    write(await runEvent(protocol, event, await readPayload(), deps));
  } catch (err) {
    write(notChecked(protocol, event, `the ${protocol.agent} adapter failed (${String((err && err.message) || err).slice(0, 160)})`));
  }
}

module.exports = { runEvent, main, classify, readPayload };
