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
// Protocol sources (README.md in each adapter says which are verified):
//   gemini    verified against gemini-cli docs/hooks/reference.md
//   cursor, codex, windsurf   UNVERIFIED: the official pages were unreachable
//             when written, so these tests pin the shape the adapter emits and
//             cannot prove the agent reads it that way.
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
