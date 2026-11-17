'use strict';

// =============================================================================
// AI-agent artifacts are ignored by THIS repository's .gitignore (ADR-015,
// GT-S.5; CLAUDE.md zero-trust invariants). The operator's global gitignore
// hid the gap for months, so every probe runs with the global file disabled.
// Control pair: plugins/claude-code/.mcp.json is committed on purpose and must
// stay tracked and not ignored.
// =============================================================================

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');

function git(args) {
  return spawnSync('git', ['-c', 'core.excludesFile=/dev/null', ...args], { cwd: ROOT, encoding: 'utf8' });
}

// `check-ignore -q`: exit 0 = ignored, 1 = not ignored, 128 = git failed.
function ignored(p) {
  const r = git(['check-ignore', '-q', '--no-index', p]);
  assert.ok(r.status === 0 || r.status === 1, `git check-ignore failed for ${p}: ${r.stderr}`);
  return r.status === 0;
}

describe('agent artifacts are ignored without any global gitignore', () => {
  const MUST_IGNORE = [
    'CLAUDE.local.md',
    '.claude/settings.local.json',
    '.aider.chat.history.md',
    '.aider.conf.yml',
    '.cursor/mcp.json',
    '.mcp.json',
    'mcp.json',
    'session.transcript.jsonl',
    'docs/handoff/run-1.transcript.jsonl',
  ];
  for (const p of MUST_IGNORE) it(`${p} is ignored`, () => assert.equal(ignored(p), true));
});

describe('control: the committed plugin config stays tracked', () => {
  it('plugins/claude-code/.mcp.json is not ignored', () => assert.equal(ignored('plugins/claude-code/.mcp.json'), false));

  it('plugins/claude-code/.mcp.json is tracked', () => {
    const r = git(['ls-files', '--', 'plugins/claude-code/.mcp.json']);
    assert.equal(r.stdout.trim(), 'plugins/claude-code/.mcp.json');
  });

  it('an ordinary source file is not ignored (the probe can say no)', () => assert.equal(ignored('src/core/runner.js'), false));
});
