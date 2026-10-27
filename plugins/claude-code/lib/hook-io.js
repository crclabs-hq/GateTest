'use strict';
/**
 * Hook input and output for the GateTest Claude Code plugin — the one place
 * that knows the wire format (https://code.claude.com/docs/en/hooks):
 *
 *   input   JSON on stdin ({ cwd, hook_event_name, stop_hook_active, tool_name,
 *           tool_input: { command }, ... })
 *   Stop    stdout {"decision":"block","reason":"..."} keeps the agent working;
 *           no decision allows it to stop; "systemMessage" is shown to the user
 *   PreToolUse
 *           stdout {"hookSpecificOutput":{"hookEventName":"PreToolUse",
 *           "permissionDecision":"deny|ask","permissionDecisionReason":"..."}};
 *           exit 0 with no output = no decision (the normal permission flow)
 *
 * A hook this plugin ships NEVER prints `allow`: staying silent leaves the
 * user's own permission rules in charge, where `allow` would skip a prompt
 * the user asked for.
 */

/** Read and parse the JSON a hook receives on stdin. `{}` when there is none. */
function readInput(stream = process.stdin, timeoutMs = 5000) {
  return new Promise((resolve) => {
    if (stream.isTTY) { resolve({}); return; }
    const chunks = [];
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try {
        const text = Buffer.concat(chunks).toString('utf8').trim();
        const parsed = text ? JSON.parse(text) : {};
        resolve(parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {});
      } catch { resolve({}); } // error-ok — an unreadable payload is "no input"; the hook then checks nothing and says so
    };
    const timer = setTimeout(finish, timeoutMs);
    stream.on('data', (c) => chunks.push(c));
    stream.on('end', finish);
    stream.on('error', finish);
  });
}

const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

/** Stop hook: keep the agent working. */
const stopBlock = (reason) => ({ decision: 'block', reason });

/** A message for the user that blocks nothing. */
const note = (systemMessage) => ({ systemMessage });

/** PreToolUse: refuse the tool call; the reason is what the agent reads. */
const denyTool = (reason) => ({
  hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason },
});

/** PreToolUse: hand the call to the human. */
const askTool = (reason) => ({
  hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'ask', permissionDecisionReason: reason },
});

/** Print the result (if any) and leave. Exit 0 always: a crash must never wedge the agent. */
function finish(out) {
  if (out) process.stdout.write(`${JSON.stringify(out)}\n`);
  process.exitCode = 0;
}

/**
 * Run a hook's `run(input)` and print its result. An exception becomes a
 * non-blocking "not checked" message — a hook that dies silently would read
 * as a pass.
 */
async function main(run) {
  try {
    finish(await run(await readInput()));
  } catch (err) {
    finish(note(`GateTest: not checked — the hook failed (${String(err && err.message || err).slice(0, 160)})`));
  }
}

module.exports = { readInput, stopBlock, note, denyTool, askTool, finish, main, plural };
