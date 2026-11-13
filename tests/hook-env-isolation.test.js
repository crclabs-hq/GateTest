'use strict';

// A suite run from Claude Code's Stop hook (.claude/scripts/sweep.sh) inherits
// CLAUDE_PROJECT_DIR, and the plugin and adapter scripts prefer it over the
// directory they run in. Before the fix the hook children judged this repo
// instead of each test's temp repo: 4 failures that only the sweep saw
// (agent-adapters-windsurf, claude-code-plugin-stop; 2026-11-06).

const { describe, it } = require('node:test');
const assert = require('node:assert');
const h = require('./claude-code-plugin-helpers');
const a = require('./agent-adapters-helpers');

const HOST = { CLAUDE_PROJECT_DIR: __dirname, CLAUDE_PLUGIN_DATA: __dirname, CLAUDE_PLUGIN_OPTION_INSTALL_CHECK: 'x' };

function withHostVars(fn) {
  const saved = {};
  for (const k of Object.keys(HOST)) { saved[k] = process.env[k]; process.env[k] = HOST[k]; }
  return Promise.resolve().then(fn).finally(() => {
    for (const k of Object.keys(HOST)) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  });
}

describe('hook children do not inherit the host Claude Code hook variables', () => {
  it('hookEnv() drops them; an explicit value in extra still wins', () => withHostVars(() => {
    const env = h.hookEnv();
    for (const k of Object.keys(HOST)) assert.strictEqual(env[k], undefined, `${k} leaked from the host`);
    assert.strictEqual(h.hookEnv({ CLAUDE_PROJECT_DIR: '/chosen' }).CLAUDE_PROJECT_DIR, '/chosen');
  }));

  it('a stub written in a temp repo is named relative to that repo while the host sets CLAUDE_PROJECT_DIR', () => withHostVars(async () => {
    const dir = a.makeRepo(a.BASE_FILES);
    try {
      const stub = { agent_action_name: 'pre_write_code', trajectory_id: 't', execution_id: 'e', timestamp: '2026-11-06T00:00:00Z',
        tool_info: { file_path: `${dir}/src/a.js`, edits: [{ old_string: 'module.exports = { a };\n', new_string: 'function b() {\n  return true;\n}\nmodule.exports = { a, b };\n' }] } };
      const r = await a.runAdapter('windsurf', 'pre_write_code', stub, { cwd: dir });
      assert.strictEqual(r.status, 2, r.stderr);
      assert.match(r.stderr, /write blocked — 1 stub added \(src\/a\.js:\d+\)/, 'named relative to the temp repo, not the host project');
    } finally {
      require('node:fs').rmSync(dir, { recursive: true, force: true });
    }
  }));
});
