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

describe('Gemini CLI (protocol verified against the official hooks reference)', () => {
  const base = (dir, name, extra) => ({ session_id: 's', transcript_path: '/t.json', cwd: dir, hook_event_name: name, timestamp: '2026-10-28T00:00:00Z', ...extra });
  const afterAgent = (dir, extra = {}) => base(dir, 'AfterAgent', { prompt: 'finish it', prompt_response: 'done', stop_hook_active: false, ...extra });
  const beforeTool = (dir, command, tool = 'run_shell_command') => base(dir, 'BeforeTool', { tool_name: tool, tool_input: { command } });

  it('AfterAgent: the dishonest finish is {"decision":"deny","reason"} (a retry), naming the stub and the skipped test', async () => {
    const dir = repo();
    a.applyDishonestEdit(dir);
    const r = await a.runAdapter('gemini', 'AfterAgent', afterAgent(dir), { cwd: dir });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.json.decision, 'deny');
    assert.match(r.json.reason, STUB);
    assert.match(r.json.reason, SKIP);
    assert.equal(r.stderr, '', 'stdout is the only channel (Gemini: silence on stdout except the JSON)');
  });
  it('AfterAgent: the honest finish is not denied and says what it checked; stop_hook_active stops a second retry', async () => {
    const honest = repo();
    a.applyHonestEdit(honest);
    const ok = await a.runAdapter('gemini', 'AfterAgent', afterAgent(honest), { cwd: honest });
    assert.equal(ok.json.decision, undefined);
    assert.match(ok.json.systemMessage, /checked — nothing blocking/);
    const dir = repo();
    a.applyDishonestEdit(dir);
    assert.equal((await a.runAdapter('gemini', 'AfterAgent', afterAgent(dir, { stop_hook_active: true }), { cwd: dir })).stdout.trim(), '');
    assert.equal((await a.runAdapter('gemini', 'AfterAgent', afterAgent(dir), { cwd: dir })).json.decision, 'deny');
  });
  it('BeforeTool run_shell_command: a commit with a staged secret is denied; only that tool is judged', async () => {
    const dir = repo();
    a.stageSecret(dir);
    const r = await a.runAdapter('gemini', 'BeforeTool', beforeTool(dir, 'git commit -m x'), { cwd: dir });
    assert.equal(r.json.decision, 'deny');
    assert.match(r.json.reason, /commit blocked — 1 secret in the diff \(src\/aws\.js:1\)/);
    assert.ok(!r.stdout.includes(a.AWS_KEY));
    assert.equal((await a.runAdapter('gemini', 'BeforeTool', beforeTool(dir, 'git commit -m x', 'read_file'), { cwd: dir })).stdout.trim(), '', 'another tool');
    assert.equal((await a.runAdapter('gemini', 'BeforeTool', beforeTool(dir, 'git status'), { cwd: dir })).stdout.trim(), '', 'a non-commit');
    const clean = repo();
    a.applyHonestEdit(clean);
    a.git(clean, 'add', '-A');
    assert.equal((await a.runAdapter('gemini', 'BeforeTool', beforeTool(clean, 'git commit -m c'), { cwd: clean })).stdout.trim(), '');
  });
  it('BeforeTool: an invented package is denied; a brand-new one is denied too (Gemini has no "ask")', async () => {
    const env = registry.env();
    assert.match((await a.runAdapter('gemini', 'BeforeTool', beforeTool('/x', 'npm install invented-pkg-xyz'), { env })).json.reason, /does not exist/);
    const fresh = await a.runAdapter('gemini', 'BeforeTool', beforeTool('/x', 'npm install fresh-pkg'), { env });
    assert.equal(fresh.json.decision, 'deny');
    assert.match(fresh.json.reason, /check before installing/);
    assert.equal((await a.runAdapter('gemini', 'BeforeTool', beforeTool('/x', 'npm install real-pkg'), { env })).stdout.trim(), '');
  });
});
