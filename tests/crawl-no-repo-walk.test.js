'use strict';

/**
 * A crawl scans a URL, not the repository. Its summary used to walk the working directory's whole ignore tree anyway
 * (`countIgnoredFiles`), which on a checkout with worktrees beside it is tens of GB and took more than 100 s.
 * Control pair: a crawl-shaped run never calls the walk and says "not counted (no repository scan)" (never 0, never
 * silent); a normal repository scan over the SAME tree still counts its ignored files.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { makeTempDir, tempDirEnv } = require('./helpers/tmp-dir');
const gitignore = require('../src/core/gitignore');
const { GateTestRunner } = require('../src/core/runner');

const BIN = path.join(__dirname, '..', 'bin', 'gatetest.js');
const NOT_COUNTED = 'not counted (no repository scan)';

/** A tree with a gitignored build directory holding many files, plus a source file. */
function plantTree() {
  const dir = makeTempDir('gt-crawl-walk-');
  fs.writeFileSync(path.join(dir, 'package.json'), '{ "name": "fx", "version": "1.0.0" }\n');
  fs.writeFileSync(path.join(dir, '.gitignore'), 'out-build/\n');
  fs.writeFileSync(path.join(dir, 'index.js'), 'module.exports = 1;\n');
  for (let d = 0; d < 20; d++) {
    const sub = path.join(dir, 'out-build', `d${d}`);
    fs.mkdirSync(sub, { recursive: true });
    for (let f = 0; f < 25; f++) fs.writeFileSync(path.join(sub, `f${f}.js`), 'x\n');
  }
  return dir;
}

async function runWith(projectRoot, options) {
  gitignore.clearScanIgnoreMatcherCache();
  const real = gitignore.countIgnoredFiles;
  let calls = 0;
  gitignore.countIgnoredFiles = (...a) => { calls++; return real(...a); };
  try {
    const runner = new GateTestRunner({ projectRoot, get: () => undefined }, { silent: true, ...options });
    runner.register('probe', { async run(r) { r.addCheck('probe', true); } });
    const summary = await runner.run(['probe']);
    return { summary, calls };
  } finally {
    gitignore.countIgnoredFiles = real;
  }
}

describe('a crawl run never walks the working directory ignore tree', () => {
  it('noRepositoryFileSet: the walk is not called and the summary says not counted, not 0', async () => {
    const { summary, calls } = await runWith(plantTree(), { noRepositoryFileSet: true });
    assert.equal(calls, 0, 'countIgnoredFiles must not run for a run with no repository file set');
    assert.deepEqual(summary.gitignoreSkip, { count: null, notCounted: NOT_COUNTED });
  });

  it('control: a normal repository scan over the same tree still counts its ignored files', async () => {
    const { summary, calls } = await runWith(plantTree(), {});
    assert.equal(calls, 1, 'the ignored-file count is still taken once per repository scan');
    assert.ok(summary.gitignoreSkip && summary.gitignoreSkip.count >= 500, `expected the 500 planted ignored files, got ${JSON.stringify(summary.gitignoreSkip)}`);
    assert.equal(summary.gitignoreSkip.notCounted, undefined);
  });

  it('the CLI --crawl says so on the console, from a working directory holding the planted tree', () => {
    const dir = plantTree();
    const env = { ...process.env, ...tempDirEnv(makeTempDir('gt-crawl-walk-env-')), GATETEST_NO_TELEMETRY: '1', GATETEST_NO_ARTIFACTS: '1', NO_COLOR: '1' };
    const r = spawnSync(process.execPath, [BIN, '--crawl', 'http://127.0.0.1:1', '--crawl-max', '1'], { cwd: dir, env, encoding: 'utf8', timeout: 60000 });
    assert.ok(`${r.stdout}${r.stderr}`.includes(NOT_COUNTED), `crawl output must carry "${NOT_COUNTED}":\n${r.stdout}\n${r.stderr}`);
  });
});
