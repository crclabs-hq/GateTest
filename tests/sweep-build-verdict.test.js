'use strict';

// How the Stop-hook sweep (.claude/scripts/sweep.sh) reads the website build
// step's exit code. Review of c93da2fd: sweep.sh tested `-eq 1`, so a crash
// (127 command not found, 143 SIGTERM, 2 a bash usage error) counted as a
// pass, and exit 10 (another build was running) recorded nothing, so the
// sweep could say "all green" with the build never judged. Only 0 is a pass.

const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const HELPER = path.join(__dirname, '..', '.claude', 'scripts', 'sweep-verdict.sh');
const SWEEP = path.join(__dirname, '..', '.claude', 'scripts', 'sweep.sh');

function finding(rc, errs = '    some error') {
  const r = spawnSync('bash', ['-c', 'source "$1"; sweep_build_finding "$2" "$3"', 'verdict', HELPER, String(rc), errs], { encoding: 'utf8' });
  assert.strictEqual(r.status, 0, r.stderr);
  return r.stdout;
}

describe('sweep build verdict — only an explicit pass is a pass', () => {
  it('CONTROL: exit 0 is a pass and records nothing', () => {
    assert.strictEqual(finding(0), '');
  });

  it('exit 1, the build failed: a failing finding with the error lines', () => {
    const f = finding(1, '    Type error: x');
    assert.match(f, /Website build failing/);
    assert.match(f, /Type error: x/);
  });

  for (const rc of [2, 127, 128, 137, 143, 255]) {
    it(`exit ${rc} (a crash, a signal or a usage error) fails the sweep, never a pass`, () => {
      const f = finding(rc, '');
      assert.match(f, /Website build failing/);
      assert.match(f, new RegExp(`exit ${rc}`));
      if (rc > 128) assert.match(f, new RegExp(`signal ${rc - 128}`));
    });
  }

  it('exit 10, another build was running: recorded as NOT CHECKED, not as green and not as failing', () => {
    const f = finding(10, '');
    assert.match(f, /Website build NOT CHECKED/);
    assert.doesNotMatch(f, /failing/);
  });

  it('sweep.sh reads the step through this helper, with no single-code comparison left', () => {
    const src = fs.readFileSync(SWEEP, 'utf8').split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');
    assert.match(src, /sweep_build_finding/);
    assert.doesNotMatch(src, /\[\s*"\$\?"\s*-eq\s*1\s*\]/);
  });
});
