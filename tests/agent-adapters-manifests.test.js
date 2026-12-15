'use strict';

// =============================================================================
// THE ADAPTERS ARE THIN, CONSISTENT AND SHIPPED (GT-D.5)
// =============================================================================
// Doctrine #4 (one definition, imported): the adapters translate protocols and
// hold no rule, so nothing in plugins/adapters may spell out one the engine or
// plugins/claude-code owns. Each event an installer writes must be one the
// adapter handles (an installed hook that answers "not handled" is a gate that
// is silently off), the Gemini extension's hooks.json is generated from the
// installer's own table, and the package ships the adapters and the command.
// =============================================================================

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const a = require('./agent-adapters-helpers');
const { AGENTS } = require('../plugins/adapters/install');
const { GROUPS } = require('../plugins/claude-code/lib/verdict');
const { FORBIDDEN, GLOBAL_ALLOW, stripIdentifiers } = require('./helpers/vendor-names');

const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]));
const FILES = walk(a.ADAPTERS);

describe('events the installer writes are events the adapter handles', () => {
  for (const agent of AGENTS) {
    it(`${agent}: every event in config.table() is in protocol.events, and each names a real guard`, () => {
      const cfg = require(`../plugins/adapters/${agent}/config`);
      const protocol = require(`../plugins/adapters/${agent}/protocol`);
      const guards = require('../plugins/adapters/lib/guards');
      assert.deepEqual(Object.keys(cfg.table()).sort(), Object.keys(protocol.events).sort());
      for (const spec of Object.values(protocol.events)) {
        assert.equal(typeof guards[spec.guard], 'function', `guard ${spec.guard}`);
        assert.equal(typeof spec.toClaude, 'function');
        assert.equal(typeof spec.render, 'function');
      }
      assert.ok(fs.existsSync(protocol.HOOK), 'the hook script the config names exists');
      assert.equal(protocol.agent, agent);
    });
  }
});

describe('Doctrine #4: no rule is copied into an adapter', () => {
  it('no adapter source names a rule id the verdict owns', () => {
    const ids = GROUPS.flatMap((g) => g.rules);
    assert.ok(ids.length > 5, 'the control list is not empty');
    for (const f of FILES.filter((p) => /\.js$/.test(p))) {
      const src = fs.readFileSync(f, 'utf8');
      for (const id of ids) assert.ok(!src.includes(id), `${path.relative(a.ROOT, f)} names rule ${id}`);
    }
  });
  it('no adapter source holds a secret pattern or its own TODO / skip regex', () => {
    for (const f of FILES.filter((p) => /\.js$/.test(p))) {
      const src = fs.readFileSync(f, 'utf8');
      assert.ok(!/AKIA[0-9A-Z]{8}/.test(src) && !/\.skip\b.*\/[gimsuy]*\)/.test(src) && !/\bTODO\|FIXME/.test(src), path.relative(a.ROOT, f));
    }
  });
  it('the guards come from plugins/claude-code (the require path is the proof)', () => {
    const src = fs.readFileSync(path.join(a.ADAPTERS, 'lib', 'guards.js'), 'utf8');
    for (const s of ['stop.js', 'guard-git.js', 'guard-install.js']) assert.ok(src.includes(s), s);
  });
});

describe('the Gemini CLI extension', () => {
  const cfg = require('../plugins/adapters/gemini/config');
  const dir = path.join(a.ADAPTERS, 'gemini');
  it('hooks/hooks.json is exactly what the installer\'s table generates for an extension', () => {
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'hooks', 'hooks.json'), 'utf8')), cfg.extensionHooks());
  });
  it('its commands run hook.js through ${extensionPath}, and that file exists beside the manifest', () => {
    const text = fs.readFileSync(path.join(dir, 'hooks', 'hooks.json'), 'utf8');
    assert.equal((text.match(/\$\{extensionPath\}\$\{\/\}hook\.js/g) || []).length, 2);
    assert.ok(fs.existsSync(path.join(dir, 'hook.js')));
  });
  it('gemini-extension.json has the documented identity fields and no hooks (those live in hooks/hooks.json)', () => {
    const m = JSON.parse(fs.readFileSync(path.join(dir, 'gemini-extension.json'), 'utf8'));
    assert.match(m.name, /^[a-z0-9-]+$/);
    assert.match(m.version, /^\d+\.\d+\.\d+$/);
    assert.equal(typeof m.description, 'string');
    assert.equal(m.hooks, undefined);
  });
});

describe('shipping', () => {
  const pkg = require('../package.json');
  it('package.json ships plugins/adapters/ and the compiled one-command installer, and the installer is a node script with a shebang', () => {
    assert.ok(pkg.files.includes('plugins/adapters/'));
    assert.ok(pkg.files.includes('plugins/claude-code/'), 'the adapters import it, so it ships too');
    assert.equal(pkg.bin['gatetest-agent-hooks'], 'dist/gatetest-agent-hooks.js');
    assert.ok(pkg.files.includes('dist/'), 'compiled dist/ ships the gatetest-agent-hooks bin');
    if (!fs.existsSync(path.join(a.ROOT, pkg.bin['gatetest-agent-hooks']))) {
      const built = require('child_process').spawnSync(process.execPath, [path.join(a.ROOT, 'scripts/build-dist.mjs')], { cwd: a.ROOT, encoding: 'utf8' });
      assert.equal(built.status, 0, built.stderr);
    }
    assert.match(fs.readFileSync(path.join(a.ROOT, pkg.bin['gatetest-agent-hooks']), 'utf8'), /^#!\/usr\/bin\/env node\n/);
  });
});

describe('public copy: agents are named, AI models and vendors are not', () => {
  it('the README and manifests pass the same vendor-neutral rule as every public surface', () => {
    const texts = FILES.filter((p) => /\.(md|json)$/.test(p));
    assert.ok(texts.length >= 3);
    for (const f of texts) {
      let src = fs.readFileSync(f, 'utf8');
      // 'Claude Code' is the sibling client this adapter set mirrors: a client name, which the
      // vendor-neutral rule admits on every non-website surface (as is the `.claude/` config path) (tests/public-copy-vendor-neutral.test.js).
      for (const allowed of [...GLOBAL_ALLOW, 'Claude Code', '.claude/']) src = src.split(allowed).join(' ');
      assert.ok(!FORBIDDEN.test(stripIdentifiers(src)), `${path.relative(a.ROOT, f)} names an AI vendor or model`);
    }
  });
  it('control: the README does name the four agents', () => {
    const readme = fs.readFileSync(path.join(a.ADAPTERS, 'README.md'), 'utf8');
    for (const name of ['Cursor', 'Codex CLI', 'Gemini CLI', 'Windsurf']) assert.ok(readme.includes(name), name);
    assert.ok(FORBIDDEN.test('powered by Claude'), 'the rule itself still fires on a vendor name');
  });
  it('every agent is marked verified in the README with its source and fetch date, and no adapter still says unverified', () => {
    const readme = fs.readFileSync(path.join(a.ADAPTERS, 'README.md'), 'utf8');
    for (const name of ['Cursor', 'Codex CLI', 'Gemini CLI', 'Windsurf \\(Devin Desktop\\)']) {
      assert.match(readme, new RegExp(`\\*\\*${name}\\*\\* \\| \\*\\*verified\\*\\*[^\\n]*fetched 2026-10-28`), name);
    }
    for (const agent of AGENTS) {
      const src = fs.readFileSync(path.join(a.ADAPTERS, agent, 'protocol.js'), 'utf8');
      assert.match(src, /VERIFIED against/);
      assert.match(src, /fetched 2026-10-28/);
      assert.ok(!/UNVERIFIED/.test(src), agent);
    }
    assert.ok(!/unverified protocol/i.test(readme), 'no leftover "unverified protocol" label');
  });
});
