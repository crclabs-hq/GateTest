'use strict';

/**
 * GT-S.0: the Merjax AI autopilot pushes generated tests into src/__tests__/.
 * They never run (scripts/run-tests.js only runs tests/), npm pack would ship
 * them, and they inflate G7 LOC. Tests live in tests/.
 */

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const { makeTempDir } = require('./helpers/tmp-dir');

const ROOT = path.join(__dirname, '..');
const BAD_DIR = 'src/__tests__';
const CAUSE = 'Merjax AI autopilot test file; delete it, tests live in tests/';

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' });
}

/** The one definition: tracked files under src/__tests__ in a repo. */
function trackedAutopilotFiles(cwd) {
  return git(cwd, ['ls-files', '--', BAD_DIR]).split('\n').filter(Boolean);
}

function makeRepo(withDir) {
  const dir = makeTempDir('no-src-tests-');
  git(dir, ['init', '-q']);
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'a.js'), 'module.exports = 1;\n');
  if (withDir) {
    fs.mkdirSync(path.join(dir, BAD_DIR), { recursive: true });
    fs.writeFileSync(path.join(dir, BAD_DIR, 'a.test.js'), '// generated\n');
  }
  git(dir, ['add', '-A']);
  return dir;
}

describe('no src/__tests__ autopilot files', () => {
  const dirs = [];
  after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });

  it('control: detector fires on a repo that tracks src/__tests__', () => {
    const d = makeRepo(true);
    dirs.push(d);
    assert.deepEqual(trackedAutopilotFiles(d), [`${BAD_DIR}/a.test.js`]);
  });

  it('control: detector stays quiet on a repo without the directory', () => {
    const d = makeRepo(false);
    dirs.push(d);
    assert.deepEqual(trackedAutopilotFiles(d), []);
  });

  it('this repository tracks nothing under src/__tests__', () => {
    const found = trackedAutopilotFiles(ROOT);
    assert.deepEqual(found, [], `${CAUSE}: ${found.join(', ')}`);
  });

  it('package.json files list excludes src/__tests__ from npm pack', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    assert.ok(pkg.files.includes(`!${BAD_DIR}`), 'package.json files must contain !src/__tests__');
  });
});
