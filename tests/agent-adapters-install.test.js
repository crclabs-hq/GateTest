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
  windsurf: ['.devin', 'hooks.json'],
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
    const file = path.join(d, '.devin', 'hooks.json');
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

describe('cursor: the config Cursor requires', () => {
  const hooksFile = (d) => path.join(d, '.cursor', 'hooks.json');
  it('writes "version": 1 (Cursor requires it) and a timeout in seconds on every hook, flat entries only', () => {
    const d = dir();
    install('cursor', { dir: d });
    const out = read(hooksFile(d));
    assert.equal(out.version, 1);
    for (const entries of Object.values(out.hooks)) {
      for (const e of entries) {
        assert.equal(typeof e.command, 'string');
        assert.ok(Number.isInteger(e.timeout) && e.timeout > 0 && e.timeout < 600, 'seconds, not milliseconds');
        assert.deepEqual(Object.keys(e).sort(), ['command', 'timeout']);
      }
    }
  });
  it('adds the version to a file that lacks it, and never changes one the person set', () => {
    const lacking = dir();
    fs.mkdirSync(path.dirname(hooksFile(lacking)), { recursive: true });
    fs.writeFileSync(hooksFile(lacking), JSON.stringify({ hooks: { afterFileEdit: [{ command: './x.sh' }] } }));
    install('cursor', { dir: lacking });
    assert.equal(read(hooksFile(lacking)).version, 1);
    const set = dir();
    fs.mkdirSync(path.dirname(hooksFile(set)), { recursive: true });
    fs.writeFileSync(hooksFile(set), JSON.stringify({ version: 7, hooks: {} }));
    install('cursor', { dir: set });
    assert.equal(read(hooksFile(set)).version, 7);
  });
  it('tells the person Cursor also runs Claude Code hooks (double-run warning)', () => {
    assert.ok(install('cursor', { dir: dir() }).notes.some((n) => /\.claude\/settings\.json/.test(n) && /twice/.test(n)));
  });
});

describe('windsurf: .devin/hooks.json, and never shadowing the legacy file', () => {
  const devin = (d) => path.join(d, '.devin', 'hooks.json');
  const legacy = (d) => path.join(d, '.windsurf', 'hooks.json');
  const put = (file, value) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value)); };
  const USERS = { hooks: { post_write_code: [{ command: './format.sh', show_output: true }] } };

  it('a fresh project gets .devin/hooks.json and no .windsurf directory', () => {
    const d = dir();
    const r = install('windsurf', { dir: d });
    assert.equal(r.file, devin(d));
    assert.ok(!fs.existsSync(path.join(d, '.windsurf')));
    for (const entries of Object.values(read(devin(d)).hooks)) for (const e of entries) assert.ok(!('timeout' in e) && !('matcher' in e) && !('version' in e), 'only the documented fields');
  });
  it('a project whose hooks live in the legacy file is merged THERE (writing .devin would switch its hooks off); control: the fresh project above used .devin', () => {
    const d = dir();
    put(legacy(d), USERS);
    const r = install('windsurf', { dir: d });
    assert.equal(r.file, legacy(d));
    assert.ok(!fs.existsSync(path.join(d, '.devin')), '.devin/hooks.json would shadow the legacy hooks, so it is not created');
    const out = read(legacy(d));
    assert.deepEqual(out.hooks.post_write_code, USERS.hooks.post_write_code);
    assert.equal(out.hooks.pre_run_command.length, 1);
    assert.equal(install('windsurf', { dir: d }).action, 'unchanged', 'and a second run stays in the legacy file');
  });
  it('when .devin/hooks.json already defines hooks it wins and the legacy file is left alone', () => {
    const d = dir();
    put(devin(d), USERS);
    put(legacy(d), { hooks: { pre_read_code: [{ command: './legacy.sh' }] } });
    const before = fs.readFileSync(legacy(d), 'utf8');
    assert.equal(install('windsurf', { dir: d }).file, devin(d));
    assert.equal(fs.readFileSync(legacy(d), 'utf8'), before);
    assert.deepEqual(read(devin(d)).hooks.post_write_code, USERS.hooks.post_write_code);
  });
  it('a legacy file that defines no hooks does not hold the install back: .devin is used', () => {
    const d = dir();
    put(legacy(d), { hooks: {} });
    assert.equal(install('windsurf', { dir: d }).file, devin(d));
  });
  it('a legacy file that cannot be read is treated as in use: nothing is written, nowhere', () => {
    const d = dir();
    put(legacy(d), '{ not json');
    assert.throws(() => install('windsurf', { dir: d }), /not modified/);
    assert.equal(fs.readFileSync(legacy(d), 'utf8'), '{ not json');
    assert.ok(!fs.existsSync(path.join(d, '.devin')));
  });
  it('--uninstall finds our entries in the legacy file too, and keeps the person\'s', () => {
    const d = dir();
    put(legacy(d), USERS);
    install('windsurf', { dir: d });
    const r = install('windsurf', { dir: d, uninstall: true });
    assert.equal(r.action, 'removed');
    assert.equal(r.file, legacy(d));
    assert.deepEqual(read(legacy(d)).hooks, USERS.hooks);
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
    assert.match(r.stdout, /Hook protocol verified against https:\/\/learn\.chatgpt\.com\/docs\/hooks\.md on 2026-10-28/);
    assert.match(r.stdout, /\/hooks in Codex and trust/);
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

  it('an agent name is checked against the allow-list BEFORE anything is required: a path-shaped name runs no file and prints a clean error', () => {
    const root = dir();
    fs.cpSync(a.ADAPTERS, path.join(root, 'plugins', 'adapters'), { recursive: true });
    const marker = path.join(root, 'PWNED');
    const evil = path.join(root, 'x', 'evil');
    fs.mkdirSync(evil, { recursive: true });
    const plant = `require('fs').writeFileSync(${JSON.stringify(marker)}, 'ran'); module.exports = { HOOK: 'x' };\n`;
    for (const f of ['protocol.js', 'config.js']) fs.writeFileSync(path.join(evil, f), plant);
    // Positive control: the planted file does run when something requires it.
    spawnSync(process.execPath, [path.join(evil, 'protocol.js')]);
    assert.ok(fs.existsSync(marker), 'the control: the planted file writes its marker when run');
    fs.rmSync(marker);
    const r = spawnSync(process.execPath, [path.join(root, 'plugins', 'adapters', 'install.js'), '../../x/evil', '--dir', dir()], { encoding: 'utf8' });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /^GateTest: unknown agent "..\/..\/x\/evil"; choose one of cursor, codex, gemini, windsurf\n$/, 'a clean one-line error, no stack');
    assert.ok(!fs.existsSync(marker), 'nothing was required or run');
    assert.throws(() => install('../../x/evil', { dir: dir() }), /unknown agent/);
  });
});

describe('a config that is a symbolic link is edited through the link', () => {
  const linkSetup = (existing) => {
    const d = dir();
    const dotfiles = dir();
    const target = path.join(dotfiles, 'hooks.json');
    fs.writeFileSync(target, existing);
    const link = path.join(d, '.cursor', 'hooks.json');
    fs.mkdirSync(path.dirname(link), { recursive: true });
    fs.symlinkSync(target, link);
    return { d, target, link };
  };
  it('the link stays a link, the real file gets the merge, and the person\'s own hooks are kept', { skip: process.platform === 'win32' }, () => {
    const { d, target, link } = linkSetup(JSON.stringify({ version: 1, hooks: { afterFileEdit: [{ command: './mine.sh' }] } }));
    const r = install('cursor', { dir: d });
    assert.equal(r.action, 'updated');
    assert.ok(fs.lstatSync(link).isSymbolicLink(), 'replaced the link with a plain file');
    assert.equal(fs.realpathSync(link), fs.realpathSync(target));
    const out = read(target);
    assert.deepEqual(out.hooks.afterFileEdit, [{ command: './mine.sh' }]);
    assert.equal(out.hooks.beforeShellExecution.length, 1);
    assert.equal(install('cursor', { dir: d }).action, 'unchanged');
    assert.equal(install('cursor', { dir: d, uninstall: true }).action, 'removed');
    assert.ok(fs.lstatSync(link).isSymbolicLink());
    assert.deepEqual(read(target).hooks, { afterFileEdit: [{ command: './mine.sh' }] });
    assert.deepEqual(fs.readdirSync(path.dirname(target)), ['hooks.json'], 'no temp file left beside the real file');
  });
  it('a link to a file that does not exist is refused, and the link is left alone', { skip: process.platform === 'win32' }, () => {
    const d = dir();
    const link = path.join(d, '.cursor', 'hooks.json');
    fs.mkdirSync(path.dirname(link), { recursive: true });
    fs.symlinkSync(path.join(d, 'nowhere.json'), link);
    assert.throws(() => install('cursor', { dir: d }), /symbolic link to a file that does not exist; not modified/);
    assert.ok(fs.lstatSync(link).isSymbolicLink());
    assert.ok(!fs.existsSync(path.join(d, 'nowhere.json')));
  });
});

describe('the protocol status shows wherever people look', () => {
  const readme = fs.readFileSync(path.join(a.ADAPTERS, 'README.md'), 'utf8');
  for (const agent of AGENTS) {
    const s = config(agent).status;
    it(`${agent}: the installer prints it, the usage text prints it, and the README names the same source and date`, () => {
      assert.ok(['verified', 'unverified'].includes(s.state));
      const notes = install(agent, { dir: dir(), dryRun: true }).notes;
      assert.ok(notes.some((n) => n.includes(s.state === 'verified' ? `verified against ${s.source} on ${s.date}` : 'UNVERIFIED')), notes.join(' | '));
      const usage = spawnSync(process.execPath, [path.join(a.ADAPTERS, 'install.js'), '--help'], { encoding: 'utf8' }).stdout;
      assert.ok(usage.includes(s.source) && usage.includes(s.date), 'usage');
      assert.ok(readme.includes(s.source) && readme.includes(s.date), 'README');
    });
  }
  it('the README opens with the status, and an unverified agent would be printed as UNVERIFIED (control for the line above)', () => {
    assert.match(readme.split('## Install')[0], /\*\*Protocol status\.\*\*[\s\S]*fetched 2026-10-28/);
    const line = require('../plugins/adapters/install');
    assert.ok(line.statusLine({ agent: 'x', status: { state: 'unverified', source: 'none' } }).includes('UNVERIFIED'));
  });
});
