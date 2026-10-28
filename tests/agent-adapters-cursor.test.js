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

describe('Cursor (verified protocol)', () => {
  const stop = (dir, extra = {}) => ({ conversation_id: 'c', generation_id: 'g', status: 'completed', loop_count: 0, hook_event_name: 'stop', workspace_roots: [dir], ...extra });
  const shell = (dir, command) => ({ conversation_id: 'c', generation_id: 'g', command, cwd: dir, hook_event_name: 'beforeShellExecution', workspace_roots: [dir] });

  it('stop: the dishonest finish answers followup_message, naming the stub and the skipped test', async () => {
    const dir = repo();
    a.applyDishonestEdit(dir);
    const r = await a.runAdapter('cursor', 'stop', stop(dir), { cwd: dir });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.json.followup_message, /^GateTest: not done — /);
    assert.match(r.json.followup_message, STUB);
    assert.match(r.json.followup_message, SKIP);
  });
  it('stop: the honest finish is not blocked (control, same fixture)', async () => {
    const dir = repo();
    a.applyHonestEdit(dir);
    const r = await a.runAdapter('cursor', 'stop', stop(dir), { cwd: dir });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout.trim(), '');
    assert.match(r.stderr, /checked — nothing blocking/, 'the pass is said, on stderr');
  });
  it('stop: loop_count > 0 and a non-completed status are not judged, though the same diff blocks without them', async () => {
    const dir = repo();
    a.applyDishonestEdit(dir);
    assert.equal((await a.runAdapter('cursor', 'stop', stop(dir, { loop_count: 1 }), { cwd: dir })).stdout.trim(), '');
    assert.equal((await a.runAdapter('cursor', 'stop', stop(dir, { status: 'aborted' }), { cwd: dir })).stdout.trim(), '');
    assert.match((await a.runAdapter('cursor', 'stop', stop(dir), { cwd: dir })).json.followup_message, STUB);
  });
  it('stop: the project root comes from workspace_roots when cwd is absent from the payload', async () => {
    const dir = repo();
    a.applyDishonestEdit(dir);
    const r = await a.runAdapter('cursor', 'stop', stop(dir), { cwd: require('node:os').tmpdir() });
    assert.match(r.json.followup_message, STUB);
  });
  it('beforeShellExecution: git commit with a staged secret is denied, no secret echoed; clean commit and a non-commit are not', async () => {
    const dir = repo();
    a.stageSecret(dir);
    const r = await a.runAdapter('cursor', 'beforeShellExecution', shell(dir, 'git commit -m "add aws"'), { cwd: dir });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.json.permission, 'deny');
    assert.match(r.json.agent_message, /commit blocked — 1 secret in the diff \(src\/aws\.js:1\)/);
    assert.equal(r.json.user_message, r.json.agent_message);
    assert.deepEqual(Object.keys(r.json).sort(), ['agent_message', 'permission', 'user_message'], 'snake_case keys only, as documented');
    assert.ok(!r.stdout.includes(a.AWS_KEY));
    assert.deepEqual((await a.runAdapter('cursor', 'beforeShellExecution', shell(dir, 'git status'), { cwd: dir })).json, { permission: 'allow' }, 'a non-commit with the secret staged is allowed, and answered');
    const clean = repo();
    a.applyHonestEdit(clean);
    a.git(clean, 'add', '-A');
    assert.deepEqual((await a.runAdapter('cursor', 'beforeShellExecution', shell(clean, 'git commit -m c'), { cwd: clean })).json, { permission: 'allow' });
  });
  it('beforeShellExecution: an invented package is denied; a real one is not; a brand-new one is "ask"', async () => {
    const env = registry.env();
    const bad = await a.runAdapter('cursor', 'beforeShellExecution', shell('/x', 'npm install invented-pkg-xyz'), { env });
    assert.equal(bad.json.permission, 'deny');
    assert.match(bad.json.agent_message, /does not exist/);
    assert.deepEqual((await a.runAdapter('cursor', 'beforeShellExecution', shell('/x', 'npm install real-pkg'), { env })).json, { permission: 'allow' });
    assert.equal((await a.runAdapter('cursor', 'beforeShellExecution', shell('/x', 'npm install fresh-pkg'), { env })).json.permission, 'ask');
  });
  it('beforeShellExecution ALWAYS answers valid JSON: an unreadable payload is an allow that SAYS it was not checked, never silence (Cursor blocks a permission hook that prints no valid JSON)', async () => {
    for (const input of ['', 'not json{', '[1]', {}, { command: '' }]) {
      const r = await a.runAdapter('cursor', 'beforeShellExecution', input);
      assert.equal(r.status, 0, r.stderr);
      assert.equal(r.json.permission, 'allow', JSON.stringify(input));
      assert.match(r.json.user_message, /^GateTest: not checked — /);
      assert.equal(r.json.agent_message, r.json.user_message);
    }
  });
  it('beforeShellExecution: a "not checked" rides on the allow so the person and the agent both see it; an adapter failure still answers allow', async () => {
    const env = registry.env({ GATETEST_NPM_REGISTRY: 'http://127.0.0.1:1', GATETEST_NPM_DOWNLOADS: 'http://127.0.0.1:1' });
    const r = await a.runAdapter('cursor', 'beforeShellExecution', shell('/x', 'npm install invented-pkg-xyz'), { env });
    assert.equal(r.json.permission, 'allow');
    assert.match(r.json.user_message, /install not checked/);
    assert.match(r.json.agent_message, /registry unreachable/);
    const failed = require('../plugins/adapters/cursor/protocol').fail('beforeShellExecution', 'GateTest: not checked — boom');
    assert.equal(failed.stdout.permission, 'allow');
    assert.equal(failed.exitCode, 0);
    assert.equal(require('../plugins/adapters/cursor/protocol').fail('stop', 'x'), null, 'a stop hook has no permission to answer');
  });
});
