'use strict';
/**
 * Cursor hooks <-> the GateTest guards. UNVERIFIED PROTOCOL: cursor.com/docs
 * (hooks) was unreachable when this was written; the shapes below come from
 * the hook docs as remembered and from two third-party write-ups (GitButler's
 * "Cursor Hooks Deep Dive", the cursor-hooks npm package), which disagree on
 * details. plugins/adapters/README.md lists what to check against the live docs.
 *
 *   hooks.json   {"version":1,"hooks":{"<event>":[{"command":"..."}]}}
 *   beforeShellExecution  in: { command, cwd, workspace_roots, conversation_id, ... }
 *                         out: {"permission":"allow|deny|ask","user_message","agent_message"}
 *   stop                  in: { status: "completed|aborted|error", loop_count?, workspace_roots }
 *                         out: {"followup_message": "..."} sends the agent back to work
 */
const path = require('path');

const root = (p) => (p.cwd && String(p.cwd)) || (Array.isArray(p.workspace_roots) && p.workspace_roots[0]) || undefined;

// Both spellings of the message keys: the sources disagree (user_message / userMessage)
// and a key the agent does not read costs nothing.
const say = (permission, text) => ({ permission, user_message: text, agent_message: text, userMessage: text, agentMessage: text });

const stderrNote = (r) => ({ stdout: null, stderr: r.text, exitCode: 0 });

const events = {
  beforeShellExecution: {
    guard: 'shell',
    toClaude: (p) => ({ hook_event_name: 'PreToolUse', cwd: root(p), tool_name: 'Bash', tool_input: { command: p.command } }),
    render(r) {
      if (r.kind === 'deny' || r.kind === 'ask') return { stdout: say(r.kind, r.text), stderr: null, exitCode: 0 };
      // Cursor has no channel that shows a "not checked" message without also granting
      // the command, and a hook of ours never grants (the user's own rules stay in charge).
      if (r.kind === 'note') return stderrNote(r);
      return { stdout: null, stderr: null, exitCode: 0 };
    },
  },
  stop: {
    guard: 'stop',
    // An aborted or failed run is not "done": nothing to judge. loop_count > 0 means Cursor is
    // already continuing because a stop hook asked it to - blocking again would loop, so the
    // loop guard the Claude Code plugin uses (stop_hook_active) is set from it.
    toClaude: (p) => (p.status && p.status !== 'completed' ? null : {
      hook_event_name: 'Stop', cwd: root(p), stop_hook_active: Number(p.loop_count) > 0,
    }),
    render(r) {
      if (r.kind === 'block') return { stdout: { followup_message: r.text }, stderr: null, exitCode: 0 };
      if (r.kind === 'note') return stderrNote(r);
      return { stdout: null, stderr: null, exitCode: 0 };
    },
  },
};

module.exports = { agent: 'cursor', events, HOOK: path.join(__dirname, 'hook.js') };
