'use strict';

// =============================================================================
// THE ONE-COMMAND INSTALLER MERGES, IT NEVER CLOBBERS (GT-D.5)
// =============================================================================
// plugins/adapters/install.js writes each agent's hook config. The person's own
// hooks and settings are theirs: the installer adds GateTest's entries and
// nothing else, is idempotent, replaces a stale copy of its own entries rather
// than stacking a second set, and leaves a file it cannot parse byte-for-byte
// as it found it. Every "kept" assertion sits next to an "added" one on the
// same file, so a no-op installer cannot pass.
// =============================================================================

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const a = require('./agent-adapters-helpers');
const { install, cli, AGENTS } = require('../plugins/adapters/install');

const made = [];
const dir = () => { const d = a.tmp('gt-adapters-'); made.push(d); return d; };
after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });

const EXPECTED_FILE = {
  cursor: ['.cursor', 'hooks.json'],
  codex: ['.codex', 'hooks.json'],
  gemini: ['.gemini', 'settings.json'],
  windsurf: ['.windsurf', 'hooks.json'],
};
const USER_FILE = {
  cursor: ['.cursor', 'hooks.json'],
  codex: ['.codex', 'hooks.json'],
  gemini: ['.gemini', 'settings.json'],
  windsurf: ['.codeium', 'windsurf', 'hooks.json'],
};
const read = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const config = (agent) => require(`../plugins/adapters/${agent}/config`);
const commandsIn = (hooks) => JSON.stringify(hooks).match(/plugins\/adapters\/\w+\/hook\.js/g) || [];

describe('a fresh project', () => {
  for (const agent of AGENTS) {
    it(`${agent}: writes the documented file, with exactly the table its config defines`, () => {
      const d = dir();
      const r = install(agent, { dir: d });
      assert.equal(r.action, 'created');
      assert.equal(r.file, path.join(d, ...EXPECTED_FILE[agent]));
      assert.deepEqual(read(r.file).hooks, config(agent).table());
      assert.ok(commandsIn(read(r.file).hooks).length >= 2, 'at least two hook commands point at the adapter');
    });
    it(`${agent}: running it again changes nothing, byte for byte (idempotent)`, () => {
      const d = dir();
      const first = install(agent, { dir: d });
      const bytes = fs.readFileSync(first.file);
      const second = install(agent, { dir: d });
      assert.equal(second.action, 'unchanged');
      assert.ok(bytes.equals(fs.readFileSync(first.file)));
    });
    it(`${agent}: --user targets the home directory, not the project`, () => {
      const d = dir();
      const home = dir();
      const r = install(agent, { dir: d, user: true, home });
      assert.equal(r.file, path.join(home, ...USER_FILE[agent]));
      assert.ok(!fs.existsSync(path.join(d, EXPECTED_FILE[agent][0])));
    });
    it(`${agent}: --dry-run reports the action and writes nothing`, () => {
      const d = dir();
      const r = install(agent, { dir: d, dryRun: true });
      assert.equal(r.action, 'created');
      assert.ok(!fs.existsSync(r.file));
    });
  }
  it('an unknown agent is refused, naming the choices', () => {
    assert.throws(() => install('emacs', { dir: dir() }), /unknown agent "emacs".*cursor, codex, gemini, windsurf/);
  });
});

describe('an existing config is merged, not overwritten', () => {
  const USERS_CURSOR = {
    version: 1,
    hooks: {
      afterFileEdit: [{ command: './audit.sh' }],
      stop: [{ command: './notify.sh' }],
    },
    somethingElse: { keep: true },
  };
  it('cursor: the person\'s hooks and keys stay, ours are added beside them, in the same file', () => {
    const d = dir();
    const file = path.join(d, '.cursor', 'hooks.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(USERS_CURSOR, null, 2));
    const r = install('cursor', { dir: d });
    assert.equal(r.action, 'updated');
    const out = read(file);
    assert.deepEqual(out.hooks.afterFileEdit, [{ command: './audit.sh' }], 'an event we do not use is untouched');
    assert.equal(out.hooks.stop[0].command, './notify.sh', 'their own stop hook is still first');
    assert.match(out.hooks.stop[1].command, /plugins\/adapters\/cursor\/hook\.js.* stop$/, 'ours is added after it');
    assert.equal(out.hooks.beforeShellExecution.length, 1);
    assert.deepEqual(out.somethingElse, { keep: true });
    assert.equal(out.version, 1);
    install('cursor', { dir: d });
    assert.equal(read(file).hooks.stop.length, 2, 'a second run does not stack a third entry');
  });

  it('gemini: unrelated settings and another tool\'s hook group stay; ours are added', () => {
    const d = dir();
    const file = path.join(d, '.gemini', 'settings.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const theirs = { mcpServers: { x: { command: 'x' } }, theme: 'dark', hooks: { BeforeTool: [{ matcher: 'write_file', hooks: [{ type: 'command', command: './lint.sh' }] }] } };
    fs.writeFileSync(file, JSON.stringify(theirs));
    install('gemini', { dir: d });
    const out = read(file);
    assert.deepEqual(out.mcpServers, theirs.mcpServers);
    assert.equal(out.theme, 'dark');
    assert.equal(out.hooks.BeforeTool.length, 2);
    assert.deepEqual(out.hooks.BeforeTool[0], theirs.hooks.BeforeTool[0]);
    assert.equal(out.hooks.BeforeTool[1].matcher, 'run_shell_command');
    assert.equal(out.hooks.AfterAgent.length, 1);
  });

  it('codex: a person\'s hook that shares a group with ours is kept when ours is replaced', () => {
    const d = dir();
    const file = path.join(d, '.codex', 'hooks.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const stale = { type: 'command', command: 'node "/old/place/node_modules/@gatetest/cli/plugins/adapters/codex/hook.js" Stop' };
    const mine = { type: 'command', command: './my-stop.sh' };
    fs.writeFileSync(file, JSON.stringify({ hooks: { Stop: [{ hooks: [mine, stale] }] } }));
    install('codex', { dir: d });
    const stops = read(file).hooks.Stop;
    const all = stops.flatMap((g) => g.hooks);
    assert.ok(all.some((h) => h.command === './my-stop.sh'), 'theirs kept');
    assert.ok(!all.some((h) => h.command.includes('/old/place/')), 'the stale copy of ours is gone');
    assert.equal(all.filter((h) => h.command.includes('plugins/adapters/codex/hook.js')).length, 1, 'exactly one of ours, current path');
  });

  it('windsurf: a moved checkout replaces its old paths instead of adding a second set', () => {
    const d = dir();
    install('windsurf', { dir: d, hookJs: '/old/checkout/plugins/adapters/windsurf/hook.js' });
    const file = path.join(d, '.windsurf', 'hooks.json');
    assert.ok(read(file).hooks.pre_write_code[0].command.includes('/old/checkout/'));
    install('windsurf', { dir: d });
    const out = read(file);
    assert.equal(out.hooks.pre_write_code.length, 1);
    assert.equal(out.hooks.pre_run_command.length, 1);
    assert.ok(!JSON.stringify(out).includes('/old/checkout/'));
  });

  it('CRLF line endings and a BOM in the person\'s file survive the merge', () => {
    const d = dir();
    const file = path.join(d, '.cursor', 'hooks.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `﻿${JSON.stringify({ version: 1, hooks: { afterFileEdit: [{ command: './a.sh' }] } }, null, 2).replace(/\n/g, '\r\n')}\r\n`);
    install('cursor', { dir: d });
    const text = fs.readFileSync(file, 'utf8');
    assert.equal(text.charCodeAt(0), 0xfeff);
    assert.ok(text.includes('\r\n') && !/[^\r]\n/.test(text), 'every line ending is still CRLF');
    assert.ok(text.includes('./a.sh') && text.includes('beforeShellExecution'));
  });
});

describe('a file it cannot merge into is left exactly as it was', () => {
  const cases = {
    'invalid JSON': '{ "hooks": { // a comment\n',
    'an array at the top': '[1, 2]',
    '"hooks" is a string': '{"hooks": "none"}',
    'an event that is not a list': '{"hooks": {"stop": {"command": "x"}}}',
  };
  for (const [name, text] of Object.entries(cases)) {
    it(`${name}: throws, and the bytes on disk do not change`, () => {
      const d = dir();
      const file = path.join(d, '.cursor', 'hooks.json');
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, text);
      assert.throws(() => install('cursor', { dir: d }), /not modified|cannot merge/);
      assert.equal(fs.readFileSync(file, 'utf8'), text);
      assert.deepEqual(fs.readdirSync(path.dirname(file)), ['hooks.json'], 'no temp file left behind');
    });
  }
  it('control: the same file shape with valid JSON merges', () => {
    const d = dir();
    const file = path.join(d, '.cursor', 'hooks.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{"hooks": {"afterFileEdit": []}}');
    assert.equal(install('cursor', { dir: d }).action, 'updated');
  });
});

describe('--uninstall removes only GateTest\'s entries', () => {
  for (const agent of AGENTS) {
    it(`${agent}: ours go, the person's stay (control: they were both there before)`, () => {
      const d = dir();
      const cfg = config(agent);
      const file = cfg.file({ dir: d, user: false });
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const event = Object.keys(cfg.table())[0];
      const mine = cfg.shape === 'flat' ? { command: './mine.sh' } : { hooks: [{ type: 'command', command: './mine.sh' }] };
      fs.writeFileSync(file, JSON.stringify({ keep: 1, hooks: { [event]: [mine] } }));
      install(agent, { dir: d });
      assert.ok(commandsIn(read(file).hooks).length >= 2);
      const r = install(agent, { dir: d, uninstall: true });
      assert.equal(r.action, 'removed');
      const out = read(file);
      assert.deepEqual(commandsIn(out.hooks), []);
      assert.deepEqual(out.hooks, { [event]: [mine] });
      assert.equal(out.keep, 1);
    });
  }
  it('uninstalling where nothing was installed does nothing and creates no file', () => {
    const d = dir();
    assert.equal(install('cursor', { dir: d, uninstall: true }).action, 'absent');
    assert.ok(!fs.existsSync(path.join(d, '.cursor')));
  });
});

describe('the command line', () => {
  const script = path.join(a.ADAPTERS, 'install.js');
  const run = (args, opts = {}) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', ...opts });

  it('installs, says what it wrote, and prints the agent\'s one-time step', () => {
    const d = dir();
    const r = run(['codex', '--dir', d]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /Created .*\.codex.hooks\.json/);
    assert.match(r.stdout, /codex_hooks/);
    assert.ok(fs.existsSync(path.join(d, '.codex', 'hooks.json')));
    assert.match(run(['codex', '--dir', d]).stdout, /Already up to date/);
  });
  it('usage on no arguments (exit 0), an error on a bad agent or option (exit 1, nothing written)', () => {
    assert.match(run([]).stdout, /Usage: gatetest-agent-hooks/);
    const d = dir();
    assert.equal(run(['emacs', '--dir', d]).status, 1);
    assert.equal(run(['cursor', '--bogus']).status, 1);
    assert.equal(run(['cursor', '--dir']).status, 1);
    assert.deepEqual(fs.readdirSync(d), []);
    assert.equal(cli(['cursor', '--help']), 0);
  });
  it('refuses to run from a temporary npx cache (the hooks would point at a folder that is cleaned up); control: the same files elsewhere install', () => {
    const cache = dir();
    const temp = path.join(cache, '_npx', 'abc', 'node_modules', '@gatetest', 'cli', 'plugins');
    const elsewhere = path.join(dir(), 'node_modules', '@gatetest', 'cli', 'plugins');
    for (const where of [temp, elsewhere]) fs.cpSync(a.ADAPTERS, path.join(where, 'adapters'), { recursive: true });
    const project = dir();
    const refused = spawnSync(process.execPath, [path.join(temp, 'adapters', 'install.js'), 'cursor', '--dir', project], { encoding: 'utf8' });
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /temporary npx cache/);
    assert.ok(!fs.existsSync(path.join(project, '.cursor')));
    const ok = spawnSync(process.execPath, [path.join(elsewhere, 'adapters', 'install.js'), 'cursor', '--dir', project], { encoding: 'utf8' });
    assert.equal(ok.status, 0, ok.stderr);
    assert.match(fs.readFileSync(path.join(project, '.cursor', 'hooks.json'), 'utf8'), /node_modules\/@gatetest\/cli\/plugins\/adapters\/cursor\/hook\.js/);
  });
});
