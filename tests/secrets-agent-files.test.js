'use strict';

// =============================================================================
// secrets / security:secret read AI-agent artifacts (CLAUDE.md zero-trust)
// =============================================================================
// `.claude/` is in WALK_EXCLUDES (agent worktrees duplicate the repo's code), so
// until now no module ever read `.claude/settings.local.json` (pasted allow-rules
// and tokens), a transcript, or a tool trace. The secret modules alone ask for
// them through SECRET_SCAN_INCLUDES (src/core/walk-excludes.js, the one
// definition); every other module keeps the exclusion.
//
// Control pair: a live-shaped key in each agent file FIRES; a placeholder there
// stays quiet; `.claude/worktrees/` stays skipped; another module still skips
// `.claude/`. Findings never carry the secret. A file over the size ceiling is
// reported "not checked", never silently skipped.
// =============================================================================

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { makeTempDir } = require('./helpers/tmp-dir');
const SecretsModule = require('../src/modules/secrets');
const SecurityModule = require('../src/modules/security');
const BaseModule = require('../src/modules/base-module');
const SyntaxModule = require('../src/modules/syntax');
const { ScanLimits } = require('../src/core/scan-limits');
const { SECRET_SCAN_INCLUDES, isSecretScanPath, WALK_EXCLUDES } = require('../src/core/walk-excludes');

// Assembled at run time: this file holds no key-shaped literal of its own.
const LIVE = ['ghp', '_', 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8'].join('');
const AWS = ['AKIA', 'QYLPMN5HHHFPZAM2'].join('');
const PLACEHOLDER = ['ghp', '_', 'x'.repeat(36)].join('');

function project(files) {
  const dir = makeTempDir('gt-agent-files-');
  for (const [rel, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), body);
  }
  return dir;
}

const makeResult = () => ({ checks: [], addCheck(name, passed, d = {}) { this.checks.push({ name, passed, ...d }); } });

async function findings(dir, Mod) {
  const r = makeResult();
  await new Mod().run(r, { projectRoot: dir });
  const out = r.checks.filter((c) => !c.passed && c.file && c.severity !== 'info'
    && /^(secrets:(?!documented|commented|history)|security:secret:)/.test(c.name));
  return { out, files: [...new Set(out.map((c) => c.file))], json: JSON.stringify(r.checks) };
}

describe('the one definition', () => {
  it('names .claude, .mcp.json and mcp.json, and .claude is still a walk exclude', () => {
    assert.ok(SECRET_SCAN_INCLUDES.dirs.includes('.claude'));
    assert.ok(WALK_EXCLUDES.includes('.claude'), 'the exclusion every other module relies on stays');
    for (const f of ['.mcp.json', 'mcp.json']) assert.ok(SECRET_SCAN_INCLUDES.files.includes(f));
    assert.ok(SECRET_SCAN_INCLUDES.extensions.includes('.jsonl'));
  });
  it('isSecretScanPath is by segment, never substring', () => {
    assert.ok(isSecretScanPath('.claude/settings.local.json'));
    assert.ok(isSecretScanPath('pkg/.claude/projects/a/s.jsonl'));
    assert.ok(isSecretScanPath('.mcp.json'));
    assert.ok(!isSecretScanPath('.claude-notes/a.json'));
    assert.ok(!isSecretScanPath('src/claude/a.json'));
  });
});

for (const [label, Mod] of [['secrets', SecretsModule], ['security:secret', SecurityModule]]) {
  describe(`${label} reads agent files`, () => {
    it('fires: a live-shaped key in .claude/settings.local.json and in .mcp.json', async () => {
      const dir = project({
        '.claude/settings.local.json': `{\n  "env": { "GITHUB_TOKEN": "${LIVE}" }\n}\n`,
        '.mcp.json': `{\n  "mcpServers": { "gh": { "env": { "GITHUB_PERSONAL_ACCESS_TOKEN": "${LIVE}" } } }\n}\n`,
      });
      const { files } = await findings(dir, Mod);
      assert.deepEqual(files.sort(), ['.claude/settings.local.json', '.mcp.json']);
    });
    it('fires: mcp.json, and a transcript (.jsonl) and a trace (.log) under .claude', async () => {
      const dir = project({
        'mcp.json': `{\n  "env": { "K": "${LIVE}" }\n}\n`,
        '.claude/projects/t/session.jsonl': `{"type":"tool_result","content":"printed ${AWS} to the terminal"}\n`,
        '.claude/trace/run.log': `env GITHUB_TOKEN="${LIVE}" ran\n`,
      });
      const { files } = await findings(dir, Mod);
      assert.deepEqual(files.sort(), ['.claude/projects/t/session.jsonl', '.claude/trace/run.log', 'mcp.json']);
    });
    it('quiet: a placeholder in the same files', async () => {
      const dir = project({
        '.claude/settings.local.json': `{\n  "env": { "GITHUB_TOKEN": "${PLACEHOLDER}" }\n}\n`,
        '.mcp.json': '{\n  "mcpServers": { "gh": { "env": { "GITHUB_PERSONAL_ACCESS_TOKEN": "<your-token>" } } }\n}\n',
      });
      assert.deepEqual((await findings(dir, Mod)).files, []);
    });
    it('quiet: .claude/worktrees/ stays skipped (a copy of the repo, scanned at its real path)', async () => {
      const dir = project({ '.claude/worktrees/agent-1/config.json': `{\n  "env": { "K": "${LIVE}" }\n}\n` });
      assert.deepEqual((await findings(dir, Mod)).files, []);
    });
    it('never echoes the secret in a finding', async () => {
      const dir = project({ '.claude/settings.local.json': `{\n  "env": { "GITHUB_TOKEN": "${LIVE}" }\n}\n` });
      const { out, json } = await findings(dir, Mod);
      assert.ok(out.length > 0);
      assert.ok(!json.includes(LIVE), 'the full key must not appear in any check');
    });
  });
}

describe('every other module keeps the exclusion', () => {
  it('a default walk skips .claude, the agent walk reads it', () => {
    const dir = project({ '.claude/a.json': '{}\n', '.claude/projects/s.jsonl': '{}\n', 'src/b.json': '{}\n' });
    const m = new BaseModule('t');
    const rel = (files) => files.map((f) => path.relative(dir, f).split(path.sep).join('/')).sort();
    assert.deepEqual(rel(m._collectFiles(dir, ['.json', '.jsonl'])), ['src/b.json']);
    assert.deepEqual(rel(m._collectFiles(dir, ['.json'], [], { agentFiles: true })), ['.claude/a.json', '.claude/projects/s.jsonl', 'src/b.json']);
  });
  it('the syntax module does not report a broken file under .claude', async () => {
    const dir = project({ 'package.json': '{"name":"t","version":"1.0.0"}\n', '.claude/bad.js': 'function (\n' });
    const r = makeResult();
    await new SyntaxModule().run(r, { projectRoot: dir });
    assert.ok(!r.checks.some((c) => /\.claude/.test(JSON.stringify(c))), 'syntax must not read .claude');
    // positive control: the same broken file outside .claude IS reported
    const dir2 = project({ 'package.json': '{"name":"t","version":"1.0.0"}\n', 'src/bad.js': 'function (\n' });
    const r2 = makeResult();
    await new SyntaxModule().run(r2, { projectRoot: dir2 });
    assert.ok(r2.checks.some((c) => !c.passed && /src\/bad\.js/.test(JSON.stringify(c))), 'positive control: syntax reports src/bad.js');
  });
});

describe('bounded: a transcript over the size ceiling is not checked, and says so', () => {
  it('is listed in the scan limits ledger, never silently skipped', async () => {
    const big = `{"c":"${'a'.repeat(1024 * 1024 + 10)}"}\n`;
    const dir = project({ '.claude/projects/t/huge.jsonl': `${big}{"c":"${LIVE}"}\n` });
    const mod = new SecretsModule();
    mod._scanLimits = new ScanLimits({ projectRoot: dir }); // the runner sets one ledger per scan; a bare module makes a fresh one per call
    const r = makeResult();
    await mod.run(r, { projectRoot: dir });
    assert.deepEqual(r.checks.filter((c) => !c.passed && c.file && /^secrets:/.test(c.name)), []);
    const refused = mod._sizeLimits(dir).notChecked().map((n) => n.path.split(path.sep).join('/'));
    assert.ok(refused.some((p) => p.endsWith('.claude/projects/t/huge.jsonl')), JSON.stringify(refused));
  });
});

// Why a gitignored agent file stays out of scope: `.claude/settings.local.json`
// and `.mcp.json` are where a developer's LOCAL tokens are meant to live, and the
// repo's own .gitignore keeps them off the remote. The rule's job is the file
// that is NOT ignored (it would be committed): that one is scanned as a credential
// file, in pretty-printed and in compact single-line JSON alike.
describe('an agent file that is not ignored is scanned, whatever its layout', () => {
  it('fires on compact single-line JSON, quiet on the same line with a placeholder', async () => {
    const one = project({ '.claude/settings.local.json': `{"env":{"GITHUB_TOKEN":"${LIVE}"},"permissions":{"allow":["Bash(ls)"]}}\n` });
    assert.deepEqual((await findings(one, SecretsModule)).files, ['.claude/settings.local.json']);
    const none = project({ '.claude/settings.local.json': '{"env":{"GITHUB_TOKEN":"your-token-here"},"permissions":{"allow":["Bash(ls)"]}}\n' });
    assert.deepEqual((await findings(none, SecretsModule)).files, []);
    const mcp = project({ '.mcp.json': `{"mcpServers":{"x":{"env":{"API_KEY":"${LIVE}"}}}}\n` });
    assert.deepEqual((await findings(mcp, SecretsModule)).files, ['.mcp.json']);
  });
});

describe('the repo .gitignore still decides what is committed', () => {
  it('a gitignored settings.local.json is out of scope; --include-ignored brings it back', async () => {
    const { setIncludeIgnored } = require('../src/core/gitignore');
    const dir = project({
      '.gitignore': '/.claude/settings.local.json\n',
      '.claude/settings.local.json': `{\n  "env": { "GITHUB_TOKEN": "${LIVE}" }\n}\n`,
    });
    assert.deepEqual((await findings(dir, SecretsModule)).files, []);
    setIncludeIgnored(true);
    try {
      assert.deepEqual((await findings(dir, SecretsModule)).files, ['.claude/settings.local.json']);
    } finally { setIncludeIgnored(false); }
  });
});
