'use strict';
/**
 * Cursor hooks <-> the GateTest guards. VERIFIED against Cursor's hooks page
 * (https://cursor.com/docs/hooks.md, fetched 2026-10-28):
 *
 *   hooks.json   {"version":1,"hooks":{"<event>":[{"command","timeout"(s),"matcher","loop_limit","failClosed"}]}}
 *                `version` is required.
 *   beforeShellExecution  in:  { command, cwd, sandbox, + common fields incl. workspace_roots }
 *                         out: {"permission":"allow|deny|ask","user_message","agent_message"}
 *                         A permission hook whose stdout is not valid JSON in that shape BLOCKS the
 *                         action, so every answer here is JSON, "allow" included. Exit 2 also denies;
 *                         other non-zero exits fail open unless failClosed is set.
 *   stop         in:  { status: "completed"|"aborted"|"error", loop_count, + common fields }
 *                out: {"followup_message":"..."} is submitted as the next user message (capped by
 *                     loop_limit, default 5). Nothing to say = no output.
 *
 * Cursor also loads Claude Code hooks from .claude/settings.json (third-party hooks, on by default):
 * see the double-run warning in plugins/adapters/README.md.
 */
const path = require('path');

const root = (p) => (p.cwd && String(p.cwd)) || (Array.isArray(p.workspace_roots) && p.workspace_roots[0]) || undefined;

const say = (permission, text) => ({ permission, user_message: text, agent_message: text });
const out = (stdout, stderr = null) => ({ stdout, stderr, exitCode: 0 });

const events = {
  beforeShellExecution: {
    guard: 'shell',
    toClaude: (p) => ({ hook_event_name: 'PreToolUse', cwd: root(p), tool_name: 'Bash', tool_input: { command: p.command } }),
    render(r) {
      if (r.kind === 'deny' || r.kind === 'ask') return out(say(r.kind, r.text));
      // Nothing to object to is still an answer: an empty stdout would read as invalid JSON, a block.
      // A "not checked" note rides on the allow, so the person and the agent both see it.
      if (r.kind === 'note') return out(say('allow', r.text));
      return out({ permission: 'allow' });
    },
  },
  stop: {
    guard: 'stop',
    // An aborted or failed run is not "done": nothing to judge. loop_count > 0 means Cursor is
    // already continuing because a stop hook asked it to - blocking again would loop, so the loop
    // guard the Claude Code plugin uses (stop_hook_active) is set from it.
    toClaude: (p) => (p.status && p.status !== 'completed' ? null : {
      hook_event_name: 'Stop', cwd: root(p), stop_hook_active: Number(p.loop_count) > 0,
    }),
    render(r) {
      if (r.kind === 'block') return out({ followup_message: r.text });
      // The stop hook has no message channel for the person except followup_message, which would
      // restart the agent: a pass or a "not checked" goes to the hook log (stderr) and nowhere else.
      if (r.kind === 'note') return out(null, r.text);
      return out(null);
    },
  },
};

/** A failure inside the adapter: a permission hook still answers with valid JSON, and allows. */
function fail(event, text) {
  return event === 'beforeShellExecution' ? out(say('allow', text), text) : null;
}

module.exports = { agent: 'cursor', events, fail, HOOK: path.join(__dirname, 'hook.js') };
