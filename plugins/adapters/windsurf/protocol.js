'use strict';
/**
 * Windsurf (Cascade hooks) <-> the GateTest guards. UNVERIFIED PROTOCOL:
 * docs.windsurf.com/windsurf/cascade/hooks was unreachable when this was
 * written. What a search snippet of that page did confirm: hooks exist per
 * event (pre_write_code among them), receive JSON on stdin with a `tool_info`
 * object, and a pre-hook blocks by exiting with code 2. The rest is from
 * memory (plugins/adapters/README.md lists what to confirm).
 *
 *   hooks.json         {"hooks":{"<event>":[{"command":"...","show_output":true}]}}
 *   pre_write_code     in: { agent_action_name, tool_info: { file_path, edits: [{ old_string, new_string }] } }
 *   pre_run_command    in: { agent_action_name, tool_info: { command_line, cwd } }
 *   block              exit code 2, the reason on stderr
 * There is no stop-style event, so "done" itself cannot be gated here.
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
