'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ENFORCER = path.resolve(__dirname, '..', 'scripts', 'enforce-goal-guardrails.mjs');
const git = (cwd, args) => execFileSync(
  'git',
  ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args],
  { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
).trim();

// The enforcer counts split(/\r?\n/).length, so a body of n-1 lines with a trailing newline counts as n.
const counted = (n) => Array.from({ length: n - 1 }, (_, i) => `// line ${i}`).join('\n') + '\n';

const writeAll = (dir, files) => {
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), content);
  }
};

const run = (dir) => {
  const res = spawnSync(process.execPath, [ENFORCER, '--mode=local', '--base=main', '--no-proof', `--cwd=${dir}`], { encoding: 'utf8' });
  const out = res.stdout + res.stderr;
  return { out, blocked: /\[BLOCKED\] G11:PR-SIZE/.test(out) };
};

/** base: files committed on main; head: files written on the branch. */
function scenario(base, head, check) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-g11-'));
  try {
    git(dir, ['init', '-q', '-b', 'main']);
    writeAll(dir, { 'README.md': '# Fixture\n', ...base });
    git(dir, ['add', '.']);
    git(dir, ['commit', '-q', '-m', 'chore: base']);
    git(dir, ['checkout', '-q', '-b', 'feat/probe']);
    writeAll(dir, head);
    git(dir, ['add', '.']);
    git(dir, ['commit', '-q', '-m', 'edit']);
    const r = run(dir);
    check(r.out, r.blocked);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe('G11:PR-SIZE ratchet', () => {
  it('blocks a new 600-line file', () => {
    scenario({}, { 'src/new.js': counted(600) }, (out, blocked) => {
      assert.ok(blocked, out);
      assert.match(out, /src\/new\.js exceeds 500 lines \(600\): new file/);
    });
  });

  it('blocks a legacy 600-line file grown by one and names both counts', () => {
    scenario({ 'src/legacy.js': counted(600) }, { 'src/legacy.js': counted(601) }, (out, blocked) => {
      assert.ok(blocked, out);
      assert.match(out, /legacy\.js is a legacy >500L file that grew \(base 600 -> head 601\)/);
    });
  });

  it('passes a legacy 600-line file edited with the same count, as an advisory line', () => {
    scenario({ 'src/legacy.js': counted(600) }, { 'src/legacy.js': counted(600).replace('line 3\n', 'LINE 3\n') }, (out, blocked) => {
      assert.ok(!blocked, out);
      assert.match(out, /advisory: legacy >500L file touched without growth: src\/legacy\.js \(base 600 -> head 600\)/);
    });
  });

  it('passes a legacy file that shrank', () => {
    scenario({ 'src/legacy.js': counted(600) }, { 'src/legacy.js': counted(550) }, (out, blocked) => {
      assert.ok(!blocked, out);
      assert.match(out, /touched without growth: src\/legacy\.js \(base 600 -> head 550\)/);
    });
  });

  it('blocks a file that crosses 500 (490 -> 510)', () => {
    scenario({ 'src/near.js': counted(490) }, { 'src/near.js': counted(510) }, (out, blocked) => {
      assert.ok(blocked, out);
      assert.match(out, /near\.js crosses 500 lines \(base 490 -> head 510\)/);
    });
  });

  it('stays quiet for a file that stays at or under 500 (control)', () => {
    scenario({ 'src/ok.js': counted(490) }, { 'src/ok.js': counted(500) }, (out, blocked) => {
      assert.ok(!blocked, out);
      assert.doesNotMatch(out, /advisory: legacy/);
    });
  });

  it('skips a binary webp with many newlines', () => {
    const webp = Buffer.concat([Buffer.from('RIFF\0\0\0\0WEBP', 'latin1'), Buffer.alloc(2000, 0x0a)]);
    scenario({}, { 'website/public/hero.webp': webp }, (out, blocked) => {
      assert.ok(!blocked, out);
    });
  });

  it('still blocks 41 changed files', () => {
    const files = {};
    for (let i = 0; i < 41; i += 1) files[`src/f${i}.js`] = 'x\n';
    scenario({}, files, (out, blocked) => {
      assert.ok(blocked, out);
      assert.match(out, /Too many changed files \(41 > 40\)/);
    });
  });

  it('reads NOT CHECKED and blocks when the base size is unreadable', () => {
    // At base the path is a gitlink whose commit object is absent, so git show cannot read it.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-g11-gl-'));
    try {
      git(dir, ['init', '-q', '-b', 'main']);
      writeAll(dir, { 'README.md': '# Fixture\n' });
      git(dir, ['add', '.']);
      git(dir, ['update-index', '--add', '--cacheinfo', '160000,1111111111111111111111111111111111111111,src/vendored.js']);
      git(dir, ['commit', '-q', '-m', 'base']);
      git(dir, ['checkout', '-q', '-b', 'feat/probe']);
      git(dir, ['rm', '-q', '--cached', 'src/vendored.js']);
      writeAll(dir, { 'src/vendored.js': counted(600) });
      git(dir, ['add', '.']);
      git(dir, ['commit', '-q', '-m', 'edit']);
      const r = run(dir);
      assert.ok(r.blocked, r.out);
      assert.match(r.out, /src\/vendored\.js: NOT CHECKED, base size unreadable/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
