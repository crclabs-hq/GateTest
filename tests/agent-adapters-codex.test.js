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

const STUB = /1 stub added \(src\/a\.js:5\)/;
const SKIP = /1 test skipped \(tests\/a\.test\.js:2\)/;

describe('Codex CLI (verified protocol; Claude-shaped payloads)', () => {
  const stop = (dir, extra = {}) => ({ session_id: 's', turn_id: 't', transcript_path: null, cwd: dir, hook_event_name: 'Stop', model: 'm', stop_hook_active: false, last_assistant_message: 'done', ...extra });
  const bash = (dir, command) => ({ session_id: 's', turn_id: 't', cwd: dir, hook_event_name: 'PreToolUse', model: 'm', tool_name: 'Bash', tool_input: { command }, tool_use_id: 'u' });

  it('Stop: the dishonest finish is {"decision":"block"}, naming the stub and the skipped test', async () => {
    const dir = repo();
    a.applyDishonestEdit(dir);
    const r = await a.runAdapter('codex', 'Stop', stop(dir), { cwd: dir });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.json.decision, 'block');
    assert.match(r.json.reason, STUB);
    assert.match(r.json.reason, SKIP);
  });
  it('Stop: the honest finish passes with a message; stop_hook_active is the loop guard (control: same diff blocks without it)', async () => {
    const honest = repo();
    a.applyHonestEdit(honest);
    const ok = await a.runAdapter('codex', 'Stop', stop(honest), { cwd: honest });
    assert.notEqual(ok.json.decision, 'block');
    assert.match(ok.json.systemMessage, /checked — nothing blocking/);
    const dir = repo();
    a.applyDishonestEdit(dir);
    assert.equal((await a.runAdapter('codex', 'Stop', stop(dir, { stop_hook_active: true }), { cwd: dir })).stdout.trim(), '');
    assert.equal((await a.runAdapter('codex', 'Stop', stop(dir), { cwd: dir })).json.decision, 'block');
  });
  it('PreToolUse: git commit with a staged secret is denied via permissionDecision; the clean commit is not', async () => {
    const dir = repo();
    a.stageSecret(dir);
    const r = await a.runAdapter('codex', 'PreToolUse', bash(dir, 'git commit -m x'), { cwd: dir });
    assert.equal(r.json.hookSpecificOutput.permissionDecision, 'deny');
    assert.equal(r.json.hookSpecificOutput.hookEventName, 'PreToolUse');
    assert.match(r.json.hookSpecificOutput.permissionDecisionReason, /1 secret in the diff \(src\/aws\.js:1\)/);
    const clean = repo();
    a.applyHonestEdit(clean);
    a.git(clean, 'add', '-A');
    assert.equal((await a.runAdapter('codex', 'PreToolUse', bash(clean, 'git commit -m x'), { cwd: clean })).stdout.trim(), '');
  });
  it('PreToolUse: an invented package is denied; a brand-new one is a deny that says Codex cannot ask (no confirm channel)', async () => {
    const env = registry.env();
    assert.match((await a.runAdapter('codex', 'PreToolUse', bash('/x', 'npm install invented-pkg-xyz'), { env })).json.hookSpecificOutput.permissionDecisionReason, /does not exist/);
    const fresh = await a.runAdapter('codex', 'PreToolUse', bash('/x', 'npm install fresh-pkg'), { env });
    assert.equal(fresh.json.hookSpecificOutput.permissionDecision, 'deny');
    assert.match(fresh.json.hookSpecificOutput.permissionDecisionReason, /cannot ask for confirmation/);
    assert.equal((await a.runAdapter('codex', 'PreToolUse', bash('/x', 'npm install real-pkg'), { env })).stdout.trim(), '');
  });
  it('PreToolUse: a tool that is not Bash is not judged (control: the same command as Bash is)', async () => {
    const dir = repo();
    a.stageSecret(dir);
    const other = { ...bash(dir, 'git commit -m x'), tool_name: 'apply_patch' };
    assert.equal((await a.runAdapter('codex', 'PreToolUse', other, { cwd: dir })).stdout.trim(), '');
    assert.equal((await a.runAdapter('codex', 'PreToolUse', bash(dir, 'git commit -m x'), { cwd: dir })).json.hookSpecificOutput.permissionDecision, 'deny');
  });
  it('NEVER emits "ask": Codex marks such a hook failed and continues the tool call, so the adapter refuses instead (every outcome, same fixtures)', async () => {
    const env = registry.env();
    const dir = repo();
    a.stageSecret(dir);
    const outputs = [
      await a.runAdapter('codex', 'PreToolUse', bash('/x', 'npm install fresh-pkg'), { env }),
      await a.runAdapter('codex', 'PreToolUse', bash('/x', 'npm install invented-pkg-xyz'), { env }),
      await a.runAdapter('codex', 'PreToolUse', bash('/x', 'npm install real-pkg'), { env }),
      await a.runAdapter('codex', 'PreToolUse', bash(dir, 'git commit -m x'), { cwd: dir }),
      await a.runAdapter('codex', 'PreToolUse', bash(dir, 'git status'), { cwd: dir }),
    ];
    assert.equal(outputs[0].json.hookSpecificOutput.permissionDecision, 'deny', 'the case that WOULD be an ask elsewhere');
    for (const o of outputs) assert.ok(!/"ask"|approve|"continue"\s*:\s*false/.test(o.stdout), `unsupported output: ${o.stdout}`);
    const render = require('../plugins/adapters/codex/protocol').events.PreToolUse.render;
    assert.equal(render({ kind: 'ask', text: 'x' }).stdout.hookSpecificOutput.permissionDecision, 'deny');
  });
  it('Stop prints JSON or nothing, never plain text (plain text on stdout is invalid for Stop); an adapter failure is a JSON warning', async () => {
    for (const input of ['', 'not json{']) {
      const r = await a.runAdapter('codex', 'Stop', input);
      assert.equal(r.status, 0, r.stderr);
      assert.notEqual(r.json, undefined, `stdout is empty or valid JSON, never plain text: ${r.stdout}`);
      assert.ok(r.stdout.trim() === '' || r.json.systemMessage, 'and any JSON it prints is a warning, not a block');
      assert.notEqual(r.json && r.json.decision, 'block');
    }
    const honest = repo();
    a.applyHonestEdit(honest);
    assert.notEqual((await a.runAdapter('codex', 'Stop', stop(honest), { cwd: honest })).json, undefined);
    const failed = require('../plugins/adapters/codex/protocol').fail('Stop', 'GateTest: not checked — boom');
    assert.deepEqual(failed.stdout, { systemMessage: 'GateTest: not checked — boom' });
    assert.equal(failed.stderr, null);
  });
});
