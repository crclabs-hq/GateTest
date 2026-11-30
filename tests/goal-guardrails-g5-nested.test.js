'use strict';

// G5:NO-REGEX-SECURITY must judge new files at every depth under src/modules and src/core,
// and must stay quiet for nested files already on main (control pairs).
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

const RX = "'use strict';\nmodule.exports = (s) => new RegExp(s).test('x');\n";
const CLEAN = "'use strict';\nmodule.exports = (s) => s.length > 0;\n";

const writeAll = (dir, files) => {
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), content);
  }
};

/** base: committed on main; head: written on the branch; mv: [from, to] renamed with git mv. */
function scenario(base, head, mv, check) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-g5-'));
  try {
    git(dir, ['init', '-q', '-b', 'main']);
    writeAll(dir, { 'README.md': '# Fixture\n', ...base });
    git(dir, ['add', '.']);
    git(dir, ['commit', '-q', '-m', 'chore: base']);
    git(dir, ['checkout', '-q', '-b', 'feat/probe']);
    if (mv) { fs.mkdirSync(path.dirname(path.join(dir, mv[1])), { recursive: true }); git(dir, ['mv', mv[0], mv[1]]); }
    writeAll(dir, head);
    git(dir, ['add', '.']);
    git(dir, ['commit', '-q', '-m', 'edit']);
    const res = spawnSync(process.execPath, [ENFORCER, '--mode=local', '--base=main', '--no-proof', `--cwd=${dir}`], { encoding: 'utf8' });
    const out = res.stdout + res.stderr;
    check(out, /\[BLOCKED\] G5:NO-REGEX-SECURITY/.test(out));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe('G5:NO-REGEX-SECURITY nested directories', () => {
  it('FIRE: a new root file with new RegExp (existing behaviour)', () => {
    scenario({}, { 'src/modules/a.js': RX }, null, (out, b) => { assert.ok(b, out); });
  });
  it('FIRE: a new file in src/modules/<sub>/', () => {
    scenario({}, { 'src/modules/sub/a.js': RX }, null, (out, b) => {
      assert.ok(b, out);
      assert.match(out, /src\/modules\/sub\/a\.js/);
    });
  });
  it('FIRE: a new file two levels deep in src/core/', () => {
    scenario({}, { 'src/core/x/y/a.js': RX }, null, (out, b) => { assert.ok(b, out); });
  });
  it('FIRE: a file renamed into a subdirectory', () => {
    scenario({ 'src/modules/flat.js': RX }, {}, ['src/modules/flat.js', 'src/modules/sub/flat.js'], (out, b) => {
      assert.ok(b, out);
      assert.match(out, /src\/modules\/sub\/flat\.js/);
    });
  });
  it('QUIET: an existing nested file with new RegExp that is only touched', () => {
    scenario({ 'src/modules/sub/old.js': RX }, { 'src/modules/sub/old.js': RX + '// touched\n' }, null, (out, b) => {
      assert.ok(!b, out);
    });
  });
  it('QUIET: a new nested file without RegExp', () => {
    scenario({}, { 'src/modules/sub/clean.js': CLEAN }, null, (out, b) => { assert.ok(!b, out); });
  });
  it('QUIET: a new nested file with RegExp outside the two trees', () => {
    scenario({}, { 'src/other/sub/a.js': RX, 'src/modules-extra/a.js': RX }, null, (out, b) => { assert.ok(!b, out); });
  });
});
