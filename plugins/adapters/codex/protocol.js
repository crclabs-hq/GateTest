'use strict';
/**
 * Codex CLI hooks <-> the GateTest guards. UNVERIFIED PROTOCOL: the official
 * page (developers.openai.com/codex/hooks) was unreachable when this was
 * written. Codex's hook schema is documented as the same event -> matcher
 * group -> handlers shape Claude Code uses, so the payload is passed through
 * and the answer is rendered in the same dialect; that sameness is the part
 * to confirm (see plugins/adapters/README.md).
 *
 *   hooks.json  {"hooks":{"PreToolUse":[{"matcher":"Bash","hooks":[{"type":"command","command":"..."}]}],"Stop":[...]}}
 *   PreToolUse  in: { tool_name, tool_input: { command }, cwd }   out: hookSpecificOutput.permissionDecision "deny"
 *   Stop        in: { cwd, stop_hook_active }                     out: {"decision":"block","reason":"..."}
 */
const path = require('path');
const { stopBlock, note, denyTool } = require(path.join(__dirname, '..', '..', 'claude-code', 'lib', 'hook-io'));

const passThrough = (p) => p;
const done = { stdout: null, stderr: null, exitCode: 0 };

const events = {
  PreToolUse: {
    guard: 'shell',
    toClaude: passThrough,
    render(r) {
      if (r.kind === 'deny') return { stdout: denyTool(r.text), stderr: null, exitCode: 0 };
      // Codex documents no confirm prompt for a hook; a package the install check wants a human to
      // confirm is refused with the reason, and the user runs the install themselves or turns the check off.
      if (r.kind === 'ask') return { stdout: denyTool(`${r.text} Codex cannot ask here: if you accept the risk, tell the user to run the install themselves.`), stderr: null, exitCode: 0 };
      if (r.kind === 'note') return { stdout: note(r.text), stderr: null, exitCode: 0 };
      return done;
    },
  },
  Stop: {
    guard: 'stop',
    toClaude: passThrough,
    render(r) {
      if (r.kind === 'block') return { stdout: stopBlock(r.text), stderr: null, exitCode: 0 };
      if (r.kind === 'note') return { stdout: note(r.text), stderr: null, exitCode: 0 };
      return done;
    },
  },
};

module.exports = { agent: 'codex', events, HOOK: path.join(__dirname, 'hook.js') };
