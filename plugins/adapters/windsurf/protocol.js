'use strict';
/**
 * Windsurf (now Devin Desktop) Cascade hooks <-> the GateTest guards. VERIFIED against the Cascade
 * hooks page (https://docs.devin.ai/desktop/cascade/hooks.md, fetched 2026-10-28):
 *
 *   hooks.json         {"hooks":{"<event>":[{"command","powershell","show_output","working_directory"}]}}
 *                      (no version, matcher or timeout field)
 *   pre_write_code     in: { agent_action_name, tool_info: { file_path, edits: [{ old_string, new_string }] } }
 *   pre_run_command    in: { agent_action_name, tool_info: { command_line, cwd } }
 *   block              exit code 2, the message on stderr (the agent sees it). Only pre-hooks can block.
 *                      There is no stdout protocol and no "ask"; any other exit code lets the action proceed.
 *   post_cascade_response, post_cascade_response_with_transcript: asynchronous and notify-only,
 *                      so the agent has no done gate.
 */
const path = require('path');

const info = (p) => (p.tool_info && typeof p.tool_info === 'object' ? p.tool_info : {});
const done = { stdout: null, stderr: null, exitCode: 0 };

function render(r) {
  // Windsurf has no confirm prompt, so an "ask" is a refusal with its reason.
  if (r.kind === 'deny' || r.kind === 'ask' || r.kind === 'block') return { stdout: null, stderr: r.text, exitCode: 2 };
  if (r.kind === 'note') return { stdout: null, stderr: r.text, exitCode: 0 };
  return done;
}

const events = {
  pre_run_command: {
    guard: 'shell',
    toClaude: (p) => ({ hook_event_name: 'PreToolUse', cwd: info(p).cwd || undefined, tool_name: 'Bash', tool_input: { command: info(p).command_line } }),
    render,
  },
  pre_write_code: {
    guard: 'write',
    toClaude: (p) => ({ cwd: info(p).cwd || undefined, file_path: info(p).file_path, edits: info(p).edits }),
    render,
  },
};

module.exports = { agent: 'windsurf', events, HOOK: path.join(__dirname, 'hook.js') };
