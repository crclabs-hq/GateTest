'use strict';

// =============================================================================
// THE PLUGIN'S MANIFESTS MATCH CLAUDE CODE'S DOCUMENTED SHAPE (GT-D.3)
// =============================================================================
// Shapes: https://code.claude.com/docs/en/plugins/manifest-reference (plugin.json,
// hooks/hooks.json, .mcp.json) and .../plugins/marketplace-reference
// (marketplace.json: name, owner, plugins[].name + source "./relative").
// When the `claude` CLI is installed, its own `plugin validate` is run too.
//
// And ONE definition of the hook table (Doctrine #4): `gatetest --init-claude-md`
// writes the plugin's hooks/hooks.json into .claude/settings.json - it does not
// keep a second list. The hooks it used to write had no nested `hooks` array
// and read $TOOL_NAME, which Claude Code never sets, so nothing ever blocked.
// =============================================================================

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const h = require('./claude-code-plugin-helpers');
const { ClaudeMdGenerator } = require('../src/core/claude-md-generator');
const { mergeHooks, settingsHooks, isOwnGroup } = require('../plugins/claude-code/lib/hooks-config');

const readJson = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));
const pluginJson = readJson(path.join(h.PLUGIN, '.claude-plugin', 'plugin.json'));
const hooksJson = readJson(path.join(h.PLUGIN, 'hooks', 'hooks.json'));
const mcpJson = readJson(path.join(h.PLUGIN, '.mcp.json'));
const market = readJson(path.join(h.ROOT, '.claude-plugin', 'marketplace.json'));

const ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const EVENTS = new Set(['SessionStart', 'PreToolUse', 'Stop', 'PostToolUse', 'UserPromptSubmit', 'SubagentStop']);

describe('plugin.json', () => {
  it('has a kebab-case name Claude Code accepts, and is not named like one of its own', () => {
    assert.match(pluginJson.name, /^[a-z0-9]+(?:-[a-z0-9]+)*$/);
    assert.ok(!/^(?:claude-|anthropic-|anthropics-|cc-plugin-)/i.test(pluginJson.name));
    assert.ok(!['claude', 'anthropic', 'anthropics', 'claude-code', 'claude-mods'].includes(pluginJson.name));
  });
  it('carries only fields the manifest reference lists', () => {
    const known = new Set(['$schema', 'name', 'displayName', 'version', 'description', 'author', 'homepage', 'repository', 'license', 'keywords', 'userConfig']);
    for (const k of Object.keys(pluginJson)) assert.ok(known.has(k), `unrecognised top-level key ${k}`);
    assert.equal(typeof pluginJson.author.name, 'string');
    assert.match(pluginJson.homepage, /^https:\/\//);
  });
  it('declares install_check as an OFF-by-default boolean userConfig option', () => {
    const o = pluginJson.userConfig.install_check;
    assert.deepEqual(Object.keys(o).sort(), ['default', 'description', 'title', 'type']);
    assert.equal(o.type, 'boolean');
    assert.equal(o.default, false);
    assert.match(Object.keys(pluginJson.userConfig)[0], /^[A-Za-z_][A-Za-z0-9_]*$/);
  });
  it('names no AI vendor or model in customer-readable text', () => {
    assert.ok(!/claude|anthropic|sonnet|opus|fable/i.test(JSON.stringify({ ...pluginJson, name: '' })));
  });
});

describe('hooks/hooks.json', () => {
  it('is event -> matcher groups -> hooks array, under a top-level "hooks" key', () => {
    assert.deepEqual(Object.keys(hooksJson).sort(), ['description', 'hooks']);
    for (const [event, groups] of Object.entries(hooksJson.hooks)) {
      assert.ok(EVENTS.has(event), `unknown event ${event}`);
      assert.ok(Array.isArray(groups) && groups.length);
      for (const g of groups) {
        assert.ok(Array.isArray(g.hooks) && g.hooks.length, `${event}: a group needs a nested hooks array`);
        for (const hook of g.hooks) {
          assert.equal(hook.type, 'command');
          assert.equal(typeof hook.command, 'string');
          assert.ok(Number.isInteger(hook.timeout) && hook.timeout > 0, `${event}: timeout is whole seconds`);
        }
      }
    }
  });
  it('Stop has no matcher (the docs: Stop always fires), PreToolUse matches Bash', () => {
    for (const g of hooksJson.hooks.Stop) assert.equal(g.matcher, undefined);
    assert.ok(hooksJson.hooks.PreToolUse.every((g) => g.matcher === 'Bash'));
  });
  it('every command runs a script that exists, through a quoted ${CLAUDE_PLUGIN_ROOT}', () => {
    const commands = Object.values(hooksJson.hooks).flat().flatMap((g) => g.hooks.map((x) => x.command));
    assert.ok(commands.length >= 4);
    for (const c of commands) {
      const m = /^node "\$\{CLAUDE_PLUGIN_ROOT\}\/(scripts\/[a-z-]+\.js)"$/.exec(c);
      assert.ok(m, `unexpected command shape: ${c}`);
      assert.ok(fs.existsSync(path.join(h.PLUGIN, m[1])), `${m[1]} does not exist`);
    }
  });
  it('stays inside its timeouts: the Stop hook budget (55s) fits its 90s hook timeout', () => {
    assert.ok(hooksJson.hooks.Stop[0].hooks[0].timeout >= 60);
  });
});

describe('.mcp.json', () => {
  it('registers the GateTest MCP server through npx', () => {
    assert.deepEqual(mcpJson, { mcpServers: { gatetest: { command: 'npx', args: ['-y', '@gatetest/mcp-server'] } } });
    const pkg = readJson(path.join(h.ROOT, 'packages', 'mcp-server', 'package.json'));
    assert.equal(pkg.name, '@gatetest/mcp-server', 'the package .mcp.json names is the one in this repo');
  });
});

describe('.claude-plugin/marketplace.json', () => {
  it('has the required name, owner and plugins, and a name Claude Code can install from', () => {
    assert.match(market.name, ID);
    assert.ok(!market.name.includes('..'));
    assert.ok(!/^(?:claude|anthropic)/i.test(market.name));
    assert.equal(typeof market.owner.name, 'string');
    assert.ok(Array.isArray(market.plugins) && market.plugins.length === 1);
  });
  it('lists the plugin by a relative ./ source that exists, under the plugin.json name', () => {
    const [entry] = market.plugins;
    assert.equal(entry.name, pluginJson.name, 'the entry name and the manifest name must match');
    assert.match(entry.name, ID);
    assert.match(entry.source, /^\.\//);
    assert.ok(!entry.source.includes('..'));
    assert.ok(fs.existsSync(path.join(h.ROOT, entry.source, '.claude-plugin', 'plugin.json')));
    assert.equal(typeof entry.description, 'string');
  });
  it('the install the README documents is plugin@marketplace', () => {
    const readme = fs.readFileSync(path.join(h.PLUGIN, 'README.md'), 'utf8');
    assert.match(readme, new RegExp(`/plugin install ${pluginJson.name}@${market.name}`));
    assert.match(readme, /\/plugin marketplace add /);
    const root = fs.readFileSync(path.join(h.ROOT, 'README.md'), 'utf8');
    assert.match(root, new RegExp(`/plugin install ${pluginJson.name}@${market.name}`));
  });
});

describe('the real Claude Code validator (skipped when `claude` is not installed)', () => {
  const have = spawnSync('claude', ['--version'], { encoding: 'utf8' }).status === 0;
  it('accepts the marketplace and the plugin', { skip: have ? false : 'claude CLI not installed' }, () => {
    // The CLI makes a `claude-<uid>` directory under TMPDIR; give it ours and remove it.
    const scratch = h.tmp();
    try {
      for (const target of [h.ROOT, h.PLUGIN]) {
        const r = spawnSync('claude', ['plugin', 'validate', target], { encoding: 'utf8', timeout: 60000, env: { ...process.env, TMPDIR: scratch } });
        assert.equal(r.status, 0, `${target}\n${r.stdout}${r.stderr}`);
        assert.match(r.stdout, /Validation passed/);
      }
    } finally { fs.rmSync(scratch, { recursive: true, force: true }); }
  });
});

describe('the package ships what the init hooks and the plugin run', () => {
  it('package.json "files" includes plugins/claude-code/', () => {
    assert.ok(readJson(path.join(h.ROOT, 'package.json')).files.includes('plugins/claude-code/'));
  });
});

describe('gatetest --init-claude-md writes the plugin\'s hooks (one definition)', () => {
  const made = [];
  after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
  const project = () => { const d = h.tmp(); made.push(d); h.write(d, 'package.json', '{"name":"demo","scripts":{"test":"node --test"}}'); return d; };
  const commandsOf = (hooks) => Object.values(hooks).flat().flatMap((g) => (g.hooks || []).map((x) => x.command));

  it('writes valid, nested hooks that point at the plugin scripts - Stop, PreToolUse, SessionStart', async () => {
    const dir = project();
    await new ClaudeMdGenerator(dir).generateAndWrite();
    const settings = readJson(path.join(dir, '.claude', 'settings.json'));
    for (const [event, groups] of Object.entries(settings.hooks)) {
      for (const g of groups) assert.ok(Array.isArray(g.hooks), `${event}: flat {type,command} entries are not valid`);
    }
    const all = commandsOf(settings.hooks).join('\n').replace(/\\/g, '/');
    for (const script of ['stop.js', 'guard-git.js', 'guard-install.js']) {
      assert.ok(all.includes(`plugins/claude-code/scripts/${script}`), `${script} is wired`);
    }
    assert.ok(!all.includes('$TOOL_NAME'), 'the broken $TOOL_NAME advisory is gone');
    assert.ok(!all.includes('fix-these.md'), 'the advisory Stop check is gone');
    // Same table as hooks.json: the commands are the plugin's, with the root made concrete.
    const expected = commandsOf(settingsHooks()).map((c) => c.replace(/\\/g, '/'));
    for (const c of expected) assert.ok(all.includes(c), `missing ${c}`);
    assert.ok(!all.includes('${CLAUDE_PLUGIN_ROOT}'));
    assert.ok(expected.every((c) => fs.existsSync(/"([^"]+\.js)"/.exec(c)[1])), 'the written scripts exist');
  });

  it('keeps hooks the user already had, replaces its own, and is idempotent', async () => {
    const dir = project();
    const mine = { hooks: [{ type: 'command', command: 'echo mine' }] };
    const old = { type: 'command', command: `if [ "$TOOL_NAME" = "Edit" ]; then echo '{"systemMessage": "REMINDER: GateTest is ACTIVE."}'; fi` };
    h.write(dir, '.claude/settings.json', JSON.stringify({ model: 'x', hooks: { PreToolUse: [old, mine], Stop: [mine] } }));
    await new ClaudeMdGenerator(dir).generateAndWrite();
    const once = fs.readFileSync(path.join(dir, '.claude', 'settings.json'), 'utf8');
    const s = JSON.parse(once);
    assert.equal(s.model, 'x');
    assert.ok(s.hooks.Stop.some((g) => g.hooks[0].command === 'echo mine'));
    assert.ok(s.hooks.PreToolUse.some((g) => g.hooks[0].command === 'echo mine'));
    assert.ok(!JSON.stringify(s).includes('$TOOL_NAME'), 'the old flat advisory entry was replaced');
    await new ClaudeMdGenerator(dir).generateAndWrite();
    assert.equal(fs.readFileSync(path.join(dir, '.claude', 'settings.json'), 'utf8'), once, 'a second run changes nothing');
  });

  it('mergeHooks: a group is "ours" only by a GateTest marker (control pair)', () => {
    assert.equal(isOwnGroup({ hooks: [{ command: 'node "/x/plugins/claude-code/scripts/stop.js"' }] }), true);
    assert.equal(isOwnGroup({ hooks: [{ command: 'node scripts/stop.js' }] }), false);
    assert.deepEqual(mergeHooks({ Stop: [{ hooks: [{ command: 'echo mine' }] }] }, {}).Stop.length, 1);
  });
});
