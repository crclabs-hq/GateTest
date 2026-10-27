'use strict';

// =============================================================================
// `gatetest --init-claude-md` WRITES THE PLUGIN'S HOOKS (GT-D.3, one definition)
// =============================================================================
// The generator used to write flat {type, command} hook entries (no nested
// `hooks` array, which Claude Code rejects) that read $TOOL_NAME (Claude Code
// never sets it; hook input is JSON on stdin), so nothing ever blocked. It now
// writes plugins/claude-code/hooks/hooks.json - the same table the plugin
// ships - into .claude/settings.json, keeps hooks the user already had, and
// replaces its own older entries.
// =============================================================================

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const h = require('./claude-code-plugin-helpers');
const { ClaudeMdGenerator } = require('../src/core/claude-md-generator');
const { mergeHooks, settingsHooks, isOwnGroup } = require('../plugins/claude-code/lib/hooks-config');

const readJson = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));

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
