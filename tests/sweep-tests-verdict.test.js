'use strict';
// How the Stop-hook sweep (.claude/scripts/sweep.sh) reads the test step. Measured 2026-11-20: a
// suite killed at 785/1315 files (no SUITE line) was reported as "Tests failing:" with an empty
// list. A suite that never reported judged nothing: it is NOT CHECKED, still a finding (exit 2),
// never a pass and never "failing". These run the real sweep.sh in a throwaway checkout with a
// stub `node` whose run-tests.js behaviour each case sets; every other step passes.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { makeTempDir } = require('./helpers/tmp-dir');

const SCRIPTS = path.join(__dirname, '..', '.claude', 'scripts');

function sweep(runTestsBody) {
  const dir = makeTempDir('sweep-tests-');
  const repo = path.join(dir, 'repo');
  fs.mkdirSync(path.join(repo, '.claude', 'scripts'), { recursive: true });
  for (const f of ['sweep.sh', 'sweep-verdict.sh', 'sweep-build.sh']) fs.copyFileSync(path.join(SCRIPTS, f), path.join(repo, '.claude', 'scripts', f));
  fs.mkdirSync(path.join(dir, 'bin'));
  fs.mkdirSync(path.join(dir, 'tmp'));
  const node = `#!/usr/bin/env bash\nif [ "$1" = "scripts/run-tests.js" ]; then\n${runTestsBody}\nfi\nexit 0\n`;
  fs.writeFileSync(path.join(dir, 'bin', 'node'), node);
  fs.chmodSync(path.join(dir, 'bin', 'node'), 0o755);
  spawnSync('git', ['init', '-q'], { cwd: repo });
  fs.writeFileSync(path.join(repo, 'changed.txt'), 'a change, so the tree is not clean\n');
  return spawnSync('bash', [path.join(repo, '.claude', 'scripts', 'sweep.sh')], {
    encoding: 'utf8',
    env: { ...process.env, PATH: `${path.join(dir, 'bin')}:${process.env.PATH}`, SWEEP_TMP_DIR: path.join(dir, 'tmp') },
  });
}

describe('sweep.sh test step: a suite that never reported is NOT CHECKED, not failing', () => {
  it('CONTROL: a passing suite lets the sweep pass', () => {
    const r = sweep('echo "SUITE: PASSED — every one of 3 file(s) reported its summary"; exit 0');
    assert.strictEqual(r.status, 0, r.stderr);
  });

  it('CONTROL: a failing suite is "Tests failing" and names the file', () => {
    const r = sweep('echo "✗ tests/a.test.js: 1 failing, 0 cancelled"; echo "SUITE: FAILED — 1 of 3 file(s) failed or did not finish"; exit 1');
    assert.strictEqual(r.status, 2, r.stderr);
    assert.match(r.stderr, /Tests failing:/);
    assert.match(r.stderr, /tests\/a\.test\.js/);
    assert.doesNotMatch(r.stderr, /NOT CHECKED: the suite stopped/);
  });

  it('a suite killed before its SUITE line is NOT CHECKED with its last progress, and still blocks', () => {
    const r = sweep('echo "# runner: heartbeat 785/1315 files done, 4 running"; kill -TERM $$');
    assert.strictEqual(r.status, 2, r.stderr);
    assert.match(r.stderr, /Tests NOT CHECKED: the suite stopped before it reported \(exit 143/);
    assert.match(r.stderr, /785\/1315 files done/);
    assert.doesNotMatch(r.stderr, /Tests failing/);
  });

  it('a runner that exits non-zero with no output at all is NOT CHECKED, never a pass', () => {
    const r = sweep('exit 1');
    assert.strictEqual(r.status, 2, r.stderr);
    assert.match(r.stderr, /Tests NOT CHECKED/);
  });
});
