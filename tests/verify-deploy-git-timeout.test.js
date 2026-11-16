// verify-deploy's git calls are bounded (GT-F.22 follow-up). Control pair:
//   - a git that hangs is killed at the bound and THROWS, and the compare
//     reads that as a failure (never in-sync, never exit 0);
//   - a fast git still returns its output through the same adapter.
'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { makeTempDir } = require('./helpers/tmp-dir');
const { defaultGit, GIT_TIMEOUT_MS } = require('../scripts/ops/verify-deploy');
const core = require('../src/core/verify-deploy');

const SKIP = process.platform === 'win32' ? 'fake git is a sh script' : false;
const DEPLOYED = 'a'.repeat(40);
const EXPECTED = 'b'.repeat(40);

function withFakeGit(body, fn) {
  const dir = makeTempDir('gt-fake-git-');
  const bin = path.join(dir, 'git');
  fs.writeFileSync(bin, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  const saved = process.env.PATH;
  process.env.PATH = `${dir}${path.delimiter}${saved}`;
  try { return fn(); } finally { process.env.PATH = saved; }
}

describe('defaultGit timeout', { skip: SKIP }, () => {
  test('the default bound is finite and positive', () => {
    assert.ok(Number.isFinite(GIT_TIMEOUT_MS) && GIT_TIMEOUT_MS > 0);
  });

  test('a hanging git is killed at the bound and throws', () => {
    withFakeGit('echo $$ > "$(dirname "$0")/pid"; exec sleep 120', () => {
      const t0 = Date.now();
      assert.throws(() => defaultGit(['fetch', '--unshallow'], 2000));
      // The fake git sleeps 120 s and the bound is 2 s; 30 s separates "killed at the bound" from
      // "waited out the sleep" with an order of magnitude to spare on a busy runner.
      assert.ok(Date.now() - t0 < 30_000, 'returned within the bound, not after the sleep');
      // exec: the killed process IS the sleeper, so no orphan outlives the test. On a loaded
      // machine the kill can land before the shell writes its pid (seen as ENOENT, 1 run in 3
      // under the sweep): then the shell never reached `exec sleep`, so no sleeper exists.
      const pidFile = path.join(process.env.PATH.split(path.delimiter)[0], 'pid');
      if (!fs.existsSync(pidFile)) return;
      const pid = Number(fs.readFileSync(pidFile, 'utf8'));
      assert.ok(pid > 0);
      assert.throws(() => process.kill(pid, 0), 'the hung child is gone');
    });
  });

  test('the compare reads a hung git as a failure, never a pass', () => {
    withFakeGit('echo $$ > "$(dirname "$0")/pid"; exec sleep 30', () => {
      const r = core.compare({ deployed: DEPLOYED, expected: EXPECTED, git: (a) => defaultGit(a, 300) });
      assert.notStrictEqual(r.state, 'in-sync');
      assert.notStrictEqual(r.exitCode, 0);
    });
  });

  test('control: a fast git still returns its trimmed output', () => {
    withFakeGit('echo "  ok-from-git  "', () => {
      assert.strictEqual(defaultGit(['rev-parse', 'HEAD'], 5000), 'ok-from-git');
    });
  });
});
