'use strict';
/**
 * Gemini CLI hooks <-> the GateTest guards. VERIFIED against the official
 * hooks docs in the gemini-cli repository (docs/hooks/{index,reference,writing-hooks}.md and
 * docs/extensions/reference.md, https://github.com/google-gemini/gemini-cli, fetched 2026-10-28):
 *
 *   settings.json  {"hooks":{"<Event>":[{"matcher":"<regex>","hooks":[{"type":"command","command":"...","timeout":<ms>}]}]}}
 *   BeforeTool  in: { tool_name, tool_input, cwd, ... }   out: {"decision":"deny","reason":"..."}; exit 2 + stderr also blocks
 *   AfterAgent  in: { prompt, prompt_response, stop_hook_active, cwd }
 *               out: {"decision":"deny","reason":"..."} rejects the response and sends `reason` as a new prompt
 *   any event   out may carry "systemMessage" (shown to the user)
 *   decision is "allow" or "deny" (alias "block"); there is no "ask".
 *   timeout is in MILLISECONDS (default 60000); stdout must be the final JSON and nothing else.
 */
const path = require('path');

const SHELL_TOOL = 'run_shell_command';
const done = { stdout: null, stderr: null, exitCode: 0 };
const deny = (reason) => ({ stdout: { decision: 'deny', reason }, stderr: null, exitCode: 0 });
const message = (text) => ({ stdout: { systemMessage: text }, stderr: null, exitCode: 0 });

function render(r) {
  // Gemini has no "ask": a package the install check wants confirmed is refused with the reason.
  if (r.kind === 'block' || r.kind === 'deny' || r.kind === 'ask') return deny(r.text);
  if (r.kind === 'note') return message(r.text);
  return done;
}

const events = {
  BeforeTool: {
    guard: 'shell',
    // A payload that names no tool is passed on as a Bash call without a command: the runner reports it as "not checked".
    toClaude: (p) => (p.tool_name === SHELL_TOOL || p.tool_name === undefined
      ? { hook_event_name: 'PreToolUse', cwd: p.cwd, tool_name: 'Bash', tool_input: { command: p.tool_input && p.tool_input.command } }
      : null),
    render,
  },
  AfterAgent: {
    guard: 'stop',
    toClaude: (p) => ({ hook_event_name: 'Stop', cwd: p.cwd, stop_hook_active: p.stop_hook_active === true }),
    render,
  },
};

/** A failure inside the adapter is a warning in Gemini's own channel, never a block. */
const fail = (_event, text) => message(text);

module.exports = { agent: 'gemini', events, fail, HOOK: path.join(__dirname, 'hook.js'), SHELL_TOOL };
