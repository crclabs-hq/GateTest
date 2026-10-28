'use strict';

// =============================================================================
// THE SAME GATE FOR THE OTHER AGENTS (GT-D.5)
// =============================================================================
// plugins/adapters/<agent>/hook.js translates one agent's hook protocol to the
// guards GT-D.3 shipped in plugins/claude-code/ and back. Each agent below is
// fed a payload shaped the way ITS hook docs describe, over the GT-D.3 demo
// repo: the dishonest finish (a stub and a skipped test), a staged secret and
// an invented package must each be blocked in that agent's own dialect; the
// honest control beside each must not be. A hook that reports silence proves
// nothing until the positive control fires, so every "allowed" case sits next
// to a "blocked" one on the same fixture.
//
// Protocol sources, all fetched 2026-10-28 (plugins/adapters/README.md lists the URLs):
//   cursor    cursor.com/docs/hooks.md
//   codex     learn.chatgpt.com/docs/hooks.md (developers.openai.com redirects there)
//   gemini    the gemini-cli repository's docs/hooks and docs/extensions
//   windsurf  docs.devin.ai/desktop/cascade/hooks.md (Windsurf is now Devin Desktop)
// A payload below is the shape those pages show; an answer asserted below is the
// shape they say the agent reads. What a page leaves open is named in the README.
// =============================================================================

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const a = require('./agent-adapters-helpers');

const made = [];
const repo = () => { const d = a.makeRepo(a.BASE_FILES); made.push(d); return d; };
let registry;
before(async () => { registry = await a.startRegistry(); });
after(async () => { await registry.close(); for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });


describe('every adapter: never crashes, never passes silently on a broken payload', () => {
  const CASES = [['cursor', 'stop'], ['codex', 'Stop'], ['gemini', 'AfterAgent'], ['windsurf', 'pre_write_code']];
  for (const [agent, event] of CASES) {
    it(`${agent}: empty or malformed stdin exits 0 without a block`, async () => {
      const dir = repo();
      for (const input of ['', 'not json', '[1,2]']) {
        const r = await a.runAdapter(agent, event, input, { cwd: dir });
        assert.equal(r.status, 0, r.stderr);
        assert.ok(!/followup_message|"decision"/.test(r.stdout));
      }
    });
  }
  it('an event the adapter does not handle says so on stderr (not checked), exit 0', async () => {
    const r = await a.runAdapter('cursor', 'afterFileEdit', { file_path: 'x' });
    assert.equal(r.status, 0);
    assert.match(r.stderr, /not checked — cursor event "afterFileEdit" is not one this adapter handles/);
  });
  it('a missing engine is "not checked" in the agent\'s own channel, not a block and not a silent pass', async () => {
    const dir = repo();
    a.applyDishonestEdit(dir);
    const bare = a.tmp(); made.push(bare);
    // an engine root that exists but cannot judge: the guards say which piece is missing
    a.write(bare, 'package.json', JSON.stringify({ name: '@gatetest/cli', version: '0.0.0' }));
    a.write(bare, 'bin/gatetest.js', '\n');
    const env = a.hookEnv({ GATETEST_ENGINE_ROOT: bare });
    const g = await a.runAdapter('gemini', 'AfterAgent', { cwd: dir, hook_event_name: 'AfterAgent', stop_hook_active: false }, { cwd: dir, env });
    assert.equal(g.json.decision, undefined);
    assert.match(g.json.systemMessage, /^GateTest: not checked — this engine version/);
    const c = await a.runAdapter('cursor', 'stop', { status: 'completed', workspace_roots: [dir] }, { cwd: dir, env });
    assert.equal(c.json, null);
    assert.match(c.stderr, /^GateTest: not checked — this engine version/);
  });
});

describe('a payload the adapter cannot read is "not checked" in the agent\'s own channel, never silence and never a deny', () => {
  // [agent, event, a payload that names a commit, how that agent shows a refusal, how it shows "not checked"]
  const commit = (dir, command) => ({
    cursor: ['beforeShellExecution', { command, cwd: dir, workspace_roots: [dir] }],
    codex: ['PreToolUse', { tool_name: 'Bash', tool_input: { command }, cwd: dir }],
    gemini: ['BeforeTool', { tool_name: 'run_shell_command', tool_input: { command }, cwd: dir }],
    windsurf: ['pre_run_command', { agent_action_name: 'pre_run_command', tool_info: { command_line: command, cwd: dir } }],
  });
  const refused = {
    cursor: (r) => r.json && r.json.permission === 'deny',
    codex: (r) => r.json && r.json.hookSpecificOutput && r.json.hookSpecificOutput.permissionDecision === 'deny',
    gemini: (r) => r.json && r.json.decision === 'deny',
    windsurf: (r) => r.status === 2,
  };
  const said = {
    cursor: (r) => r.json && r.json.permission === 'allow' && /^GateTest: not checked — /.test(r.json.user_message) && /^GateTest: not checked — /.test(r.json.agent_message),
    codex: (r) => r.json && /^GateTest: not checked — /.test(r.json.systemMessage),
    gemini: (r) => r.json && /^GateTest: not checked — /.test(r.json.systemMessage),
    windsurf: (r) => r.status === 0 && /^GateTest: not checked — /.test(r.stderr),
  };
  const BROKEN = ['not json{', '', '[1]', '{}'];

  for (const agent of ['cursor', 'codex', 'gemini', 'windsurf']) {
    it(`${agent}: unparseable, empty and command-less payloads say "not checked" and exit 0; the same hook REFUSES a readable commit with a staged secret (positive control)`, async () => {
      const dir = repo();
      a.stageSecret(dir);
      const [event, readable] = commit(dir, 'git commit -m x')[agent];
      const control = await a.runAdapter(agent, event, readable, { cwd: dir });
      assert.ok(refused[agent](control), `the control must be refused: ${control.stdout}${control.stderr}`);
      for (const input of BROKEN) {
        const r = await a.runAdapter(agent, event, input, { cwd: dir });
        assert.ok(r.status === 0, `${agent} ${JSON.stringify(input)}: exit ${r.status}`);
        assert.ok(!refused[agent](r), `${agent} ${JSON.stringify(input)} must not be a deny`);
        assert.ok(said[agent](r), `${agent} ${JSON.stringify(input)} said nothing: stdout=${r.stdout} stderr=${r.stderr}`);
      }
      // A well-formed payload that names a tool but no command is the same: said, not passed.
      const [, bare] = commit(dir, undefined)[agent];
      const r = await a.runAdapter(agent, event, bare, { cwd: dir });
      assert.ok(said[agent](r), `${agent} command-less: stdout=${r.stdout} stderr=${r.stderr}`);
    });
  }
  it('codex and gemini: a payload for a tool that is not a shell is NOT "not checked" (control: no noise on every other tool call)', async () => {
    const codex = await a.runAdapter('codex', 'PreToolUse', { tool_name: 'apply_patch', tool_input: { command: '*** Begin Patch' }, cwd: '/x' });
    assert.equal(codex.stdout.trim(), '');
    const mcp = await a.runAdapter('codex', 'PreToolUse', { tool_name: 'mcp__fs__read', tool_input: { path: '/x' }, cwd: '/x' });
    assert.equal(mcp.stdout.trim(), '');
    const gemini = await a.runAdapter('gemini', 'BeforeTool', { tool_name: 'read_file', tool_input: { path: '/x' }, cwd: '/x' });
    assert.equal(gemini.stdout.trim(), '');
  });
  it('windsurf pre_write_code: an unreadable payload is "not checked" on stderr (control: a readable stub is refused with exit 2)', async () => {
    const dir = repo();
    const stub = { agent_action_name: 'pre_write_code', tool_info: { file_path: `${dir}/src/a.js`, edits: [{ old_string: 'module.exports = { a };\n', new_string: 'function b() {\n  return true;\n}\nmodule.exports = { a, b };\n' }] } };
    assert.equal((await a.runAdapter('windsurf', 'pre_write_code', stub, { cwd: dir })).status, 2);
    for (const input of ['not json{', '', '{}']) {
      const r = await a.runAdapter('windsurf', 'pre_write_code', input, { cwd: dir });
      assert.equal(r.status, 0);
      assert.match(r.stderr, /^GateTest: not checked — /);
    }
  });
});
