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
const { spawnSync } = require('node:child_process');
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

  it('a settings.json that does not parse is left BYTE-IDENTICAL; the hooks block is printed to merge by hand', async () => {
    const dir = project();
    const broken = '{\n  // my rules\n  "permissions": { "allow": ["Bash(npm test)",], },\n}\n';
    h.write(dir, '.claude/settings.json', broken);
    const gen = new ClaudeMdGenerator(dir);
    const written = [];
    const real = process.stderr.write;
    process.stderr.write = (chunk) => { written.push(String(chunk)); return true; };
    try { await gen.generateAndWrite(); } finally { process.stderr.write = real; }
    assert.equal(fs.readFileSync(path.join(dir, '.claude', 'settings.json'), 'utf8'), broken, 'not one byte changed');
    assert.equal(gen.settingsReport.status, 'untouched');
    assert.match(gen.settingsReport.reason, /left untouched: it is not valid JSON/);
    const said = written.join('');
    assert.match(said, /left untouched/);
    assert.ok(said.includes('plugins/claude-code/scripts/stop.js'), 'the hooks block to merge is printed');
    assert.ok(fs.existsSync(path.join(dir, 'CLAUDE.md')), 'the rest of the init still ran');
  });

  it('a top-level JSON array is not a settings object: left untouched too', async () => {
    const dir = project();
    h.write(dir, '.claude/settings.json', '[1, 2]');
    const real = process.stderr.write;
    process.stderr.write = () => true;
    try { await new ClaudeMdGenerator(dir).generateAndWrite(); } finally { process.stderr.write = real; }
    assert.equal(fs.readFileSync(path.join(dir, '.claude', 'settings.json'), 'utf8'), '[1, 2]');
  });

  it('control: a valid settings.json keeps EVERY existing key (permissions.allow included)', async () => {
    const dir = project();
    const mine = { permissions: { allow: ['Bash(npm test)'], deny: ['Read(.env)'] }, env: { A: '1' }, model: 'x' };
    h.write(dir, '.claude/settings.json', JSON.stringify(mine));
    const gen = new ClaudeMdGenerator(dir);
    await gen.generateAndWrite();
    const s = readJson(path.join(dir, '.claude', 'settings.json'));
    assert.deepEqual({ permissions: s.permissions, env: s.env, model: s.model }, mine);
    assert.ok(s.hooks.Stop, 'and the hooks were added');
    assert.equal(gen.settingsReport.status, 'written');
  });

  it('control: no settings.json at all is created', async () => {
    const dir = project();
    await new ClaudeMdGenerator(dir).generateAndWrite();
    assert.ok(readJson(path.join(dir, '.claude', 'settings.json')).hooks.Stop);
  });

  it('every path in the commands it writes is quoted: a directory with spaces and a quote still works', { skip: process.platform === 'win32' }, async () => {
    const parent = h.tmp(); made.push(parent);
    const dir = path.join(parent, "my proj's dir");
    fs.mkdirSync(dir);
    h.write(dir, 'package.json', '{"name":"demo"}');
    await new ClaudeMdGenerator(dir).generateAndWrite();
    const settings = readJson(path.join(dir, '.claude', 'settings.json'));
    const health = settings.hooks.SessionStart.flatMap((g) => g.hooks).map((x) => x.command).find((c) => c.includes('session-health-check.sh'));
    assert.ok(health, 'the session check is wired');
    const run = spawnSync('bash', ['-c', health], { encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /SESSION START/, `the unquoted form would split at the space: ${run.stdout}${run.stderr}`);
    assert.match(run.stdout, /PROJECT: my proj's dir/);
    const scan = fs.readFileSync(path.join(dir, 'gatetest-scan.js'), 'utf8');
    assert.ok(!/execSync\(`node /.test(scan), 'the scan script runs its commands without a shell line');
    assert.doesNotThrow(() => new (require('node:vm').Script)(scan), 'and still parses');
  });

  it('N1, through the CLI: an unparseable settings.json is not "installed" - no success line, exit 1; control: a valid one says installed, exit 0', () => {
    const cli = path.join(__dirname, '..', 'bin', 'gatetest.js');
    const runCli = (dir) => spawnSync(process.execPath, [cli, '--init-claude-md', '--project', dir], {
      encoding: 'utf8', timeout: 60000, env: { ...process.env, GATETEST_NO_TELEMETRY: '1' },
    });
    const broken = project();
    const text = '{\n  // my rules\n  "permissions": { "allow": ["Bash(npm test)",], },\n}\n';
    h.write(broken, '.claude/settings.json', text);
    const bad = runCli(broken);
    assert.equal(bad.status, 1, `${bad.stdout}${bad.stderr}`);
    assert.ok(!/Hooks installed/.test(bad.stdout + bad.stderr), 'no success line for a run that did not install the hooks');
    assert.match(bad.stderr, /Hooks NOT installed: .*left untouched: it is not valid JSON/);
    assert.equal(fs.readFileSync(path.join(broken, '.claude', 'settings.json'), 'utf8'), text, 'and the file is byte-identical');
    assert.ok(fs.existsSync(path.join(broken, 'CLAUDE.md')), 'the rest of the init still ran');

    const good = project();
    const ok = runCli(good);
    assert.equal(ok.status, 0, `${ok.stdout}${ok.stderr}`);
    assert.match(ok.stdout, /Hooks installed at: \.claude\/settings\.json/);
    assert.ok(readJson(path.join(good, '.claude', 'settings.json')).hooks.Stop, 'the hooks really are there');
    assert.ok(!/NOT installed/.test(ok.stdout + ok.stderr));
  });

  it('mergeHooks: a group is "ours" only by a GateTest marker (control pair)', () => {
    assert.equal(isOwnGroup({ hooks: [{ command: 'node "/x/plugins/claude-code/scripts/stop.js"' }] }), true);
    assert.equal(isOwnGroup({ hooks: [{ command: 'node scripts/stop.js' }] }), false);
    assert.deepEqual(mergeHooks({ Stop: [{ hooks: [{ command: 'echo mine' }] }] }, {}).Stop.length, 1);
  });
});
