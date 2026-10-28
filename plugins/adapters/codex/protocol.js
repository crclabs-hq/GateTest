'use strict';
/**
 * Codex CLI hooks <-> the GateTest guards. VERIFIED against Codex's hooks page
 * (https://learn.chatgpt.com/docs/hooks.md, which developers.openai.com redirects to; fetched 2026-10-28).
 * The schema is Claude Code's, so payloads pass straight through:
 *
 *   hooks.json  {"hooks":{"PreToolUse":[{"matcher":"Bash","hooks":[{"type":"command","command":"...","timeout":<seconds>}]}],"Stop":[...]}}
 *   PreToolUse  in:  { tool_name: "Bash", tool_input: { command }, cwd, ... }
 *               out: hookSpecificOutput.permissionDecision "deny" (+ permissionDecisionReason); exit 2 + stderr also blocks.
 *                    `permissionDecision: "ask"` is NOT supported: Codex marks the hook failed and CONTINUES THE TOOL CALL.
 *                    This adapter therefore never emits "ask" (tests/agent-adapters-codex.test.js pins it).
 *   Stop        in:  { cwd, stop_hook_active, last_assistant_message, ... }
 *               out: {"decision":"block","reason"} makes Codex continue with `reason` as a new prompt.
 *                    JSON only: plain text on stdout is invalid for Stop, and exit 0 with no output is a success.
 *   both        out may carry "systemMessage" (shown as a warning).
 */
const path = require('path');
const { stopBlock, note, denyTool } = require(path.join(__dirname, '..', '..', 'claude-code', 'lib', 'hook-io'));

const passThrough = (p) => p;
const done = { stdout: null, stderr: null, exitCode: 0 };
const json = (stdout) => ({ stdout, stderr: null, exitCode: 0 });

const events = {
  PreToolUse: {
    guard: 'shell',
    toClaude: passThrough,
    render(r) {
      if (r.kind === 'deny') return json(denyTool(r.text));
      // Codex has no confirm step for a hook, and an "ask" would let the call through. A package the
      // install check wants a human to confirm (new or barely used) is therefore refused with the reason.
      if (r.kind === 'ask') return json(denyTool(`${r.text} Codex cannot ask for confirmation here, so this install is refused: if you accept the risk, tell the user to run it themselves.`));
      if (r.kind === 'note') return json(note(r.text));
      return done;
    },
  },
  Stop: {
    guard: 'stop',
    toClaude: passThrough,
    render(r) {
      if (r.kind === 'block') return json(stopBlock(r.text));
      if (r.kind === 'note') return json(note(r.text));
      return done;
    },
  },
};

/** A failure inside the adapter is a warning, as JSON: the agent is never blocked on our own problem. */
const fail = (_event, text) => json(note(text));

module.exports = { agent: 'codex', events, fail, HOOK: path.join(__dirname, 'hook.js') };
