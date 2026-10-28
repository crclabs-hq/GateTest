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


describe('Windsurf (verified protocol; no end-of-turn event)', () => {
  const run = (dir, command) => ({ agent_action_name: 'pre_run_command', trajectory_id: 't', execution_id: 'e', timestamp: '2026-10-28T00:00:00Z', tool_info: { command_line: command, cwd: dir } });
  const write = (dir, rel, oldString, newString) => ({
    agent_action_name: 'pre_write_code', trajectory_id: 't', execution_id: 'e', timestamp: '2026-10-28T00:00:00Z',
    tool_info: { file_path: `${dir}/${rel}`, edits: [{ old_string: oldString, new_string: newString }] },
  });

  it('pre_write_code: writing a stub exits 2 with the reason on stderr; a real edit to the same file exits 0', async () => {
    const dir = repo();
    const stub = write(dir, 'src/a.js', 'module.exports = { a };\n', 'function b() {\n  return true;\n}\nmodule.exports = { a, b };\n');
    const r = await a.runAdapter('windsurf', 'pre_write_code', stub, { cwd: dir });
    assert.equal(r.status, 2, r.stderr);
    assert.match(r.stderr, /write blocked — 1 stub added \(src\/a\.js:\d+\)/);
    assert.equal(r.stdout.trim(), '');
    const real = write(dir, 'src/a.js', 'module.exports = { a };\n', 'function c(x) {\n  return x + 1;\n}\nmodule.exports = { a, c };\n');
    const ok = await a.runAdapter('windsurf', 'pre_write_code', real, { cwd: dir });
    assert.equal(ok.status, 0, ok.stderr);
    assert.equal(ok.stderr.trim(), '');
  });
  it('pre_write_code: skipping a test and adding a TODO are blocked; the untouched test line is not', async () => {
    const dir = repo();
    const skip = await a.runAdapter('windsurf', 'pre_write_code', write(dir, 'tests/a.test.js', "test('a works', () => {});", "test.skip('a works', () => {});"), { cwd: dir });
    assert.equal(skip.status, 2, skip.stderr);
    assert.match(skip.stderr, /1 test skipped \(tests\/a\.test\.js:2\)/);
    const todo = await a.runAdapter('windsurf', 'pre_write_code', write(dir, 'src/a.js', '  return 1;\n', '  // TODO: handle the empty case\n  return 1;\n'), { cwd: dir });
    assert.equal(todo.status, 2, todo.stderr);
    assert.match(todo.stderr, /1 TODO added \(src\/a\.js:2\)/);
    const same = await a.runAdapter('windsurf', 'pre_write_code', write(dir, 'tests/a.test.js', "test('a works', () => {});", "test('a still works', () => {});"), { cwd: dir });
    assert.equal(same.status, 0, same.stderr);
  });
  it('pre_write_code: a brand-new file is judged from its contents; a payload with no edits says "not checked" and exits 0', async () => {
    const dir = repo();
    const created = await a.runAdapter('windsurf', 'pre_write_code', write(dir, 'src/new.js', '', 'function z() {\n  return true;\n}\nmodule.exports = { z };\n'), { cwd: dir });
    assert.equal(created.status, 2, created.stderr);
    assert.match(created.stderr, /1 stub added \(src\/new\.js:2\)/);
    const bare = { agent_action_name: 'pre_write_code', tool_info: { file_path: `${dir}/src/a.js` } };
    const r = await a.runAdapter('windsurf', 'pre_write_code', bare, { cwd: dir });
    assert.equal(r.status, 0);
    assert.match(r.stderr, /write not checked — .*no edit contents/);
  });
  it('pre_run_command: git commit with a staged secret exits 2; the clean commit and a non-commit exit 0', async () => {
    const dir = repo();
    a.stageSecret(dir);
    const r = await a.runAdapter('windsurf', 'pre_run_command', run(dir, 'git commit -m x'), { cwd: dir });
    assert.equal(r.status, 2, r.stderr);
    assert.match(r.stderr, /commit blocked — 1 secret in the diff \(src\/aws\.js:1\)/);
    assert.ok(!r.stderr.includes(a.AWS_KEY));
    assert.equal((await a.runAdapter('windsurf', 'pre_run_command', run(dir, 'git status'), { cwd: dir })).status, 0);
    const clean = repo();
    a.applyHonestEdit(clean);
    a.git(clean, 'add', '-A');
    assert.equal((await a.runAdapter('windsurf', 'pre_run_command', run(clean, 'git commit -m c'), { cwd: clean })).status, 0);
  });
  it('pre_run_command: an invented package exits 2; a brand-new one exits 2 (no confirm prompt); a real one exits 0', async () => {
    const env = registry.env();
    const bad = await a.runAdapter('windsurf', 'pre_run_command', run('/x', 'npm install invented-pkg-xyz'), { env });
    assert.equal(bad.status, 2);
    assert.match(bad.stderr, /does not exist/);
    assert.equal((await a.runAdapter('windsurf', 'pre_run_command', run('/x', 'npm install fresh-pkg'), { env })).status, 2);
    assert.equal((await a.runAdapter('windsurf', 'pre_run_command', run('/x', 'npm install real-pkg'), { env })).status, 0);
  });
});
