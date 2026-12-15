'use strict';

/**
 * GT-S.0: the Merjax AI autopilot pushes generated tests into src/__tests__/.
 * They never run (scripts/run-tests.js only runs tests/), npm pack would ship
 * them, and they inflate G7 LOC. Tests live in tests/.
 *
 * The same bot also wrote website/__tests__/presale-page.test.ts (bun:test),
 * which broke the website tsc lane on PR #11826. So the guard also forbids
 * website/__tests__/ and any *.test.{js,ts,tsx,mjs} outside tests/ that
 * imports bun:test. Tests under tests/ run on node:test; fixture strings that
 * mention bun:test there are legitimate and out of scope.
 */

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const { makeTempDir } = require('./helpers/tmp-dir');

const ROOT = path.join(__dirname, '..');
const BAD_DIR = 'src/__tests__';
const BAD_DIRS = [BAD_DIR, 'website/__tests__'];
const TEST_FILE = /\.test\.(js|ts|tsx|mjs)$/;
const BUN_IMPORT = /^\s*(?:import\b[^\n]*|(?:const|let|var)\b[^\n]*=\s*require\()\s*['"]bun:test['"]/m;
const CAUSE = 'Merjax AI autopilot test file; delete it, tests live in tests/';

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' });
}

/** Exact-segment match: the path sits directly under one of BAD_DIRS. */
function inBadDir(file) {
  return BAD_DIRS.some((d) => file.startsWith(`${d}/`));
}

function importsBunTest(src) {
  return BUN_IMPORT.test(src);
}

/** The one definition: tracked bot-authored test files in a repo. */
function trackedAutopilotFiles(cwd) {
  const files = git(cwd, ['ls-files']).split('\n').filter(Boolean);
  return files.filter((f) => {
    if (inBadDir(f)) return true;
    if (f.startsWith('tests/') || !TEST_FILE.test(f)) return false;
    return importsBunTest(fs.readFileSync(path.join(cwd, f), 'utf8'));
  });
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

  it('control: website/__tests__ and an off-tests bun:test import fire; tests/ and website/app stay quiet', () => {
    assert.equal(inBadDir('website/__tests__/x.test.ts'), true);
    assert.equal(inBadDir('src/__tests__/a.test.js'), true);
    assert.equal(inBadDir('tests/x.test.js'), false);
    assert.equal(inBadDir('website/app/foo.ts'), false);
    assert.equal(inBadDir('website/__tests__extra/x.ts'), false);
    assert.equal(importsBunTest('import { test } from "bun:test";\n'), true);
    assert.equal(importsBunTest("const { it } = require('bun:test');\n"), true);
    assert.equal(importsBunTest("import { test } from 'node:test';\n"), false);
    assert.equal(importsBunTest('// mentions bun:test only in a comment\n'), false);
  });

  it('control: detector fires on a tracked website/__tests__ file and a stray bun:test file', () => {
    const d = makeRepo(false);
    dirs.push(d);
    fs.mkdirSync(path.join(d, 'website', '__tests__'), { recursive: true });
    fs.writeFileSync(path.join(d, 'website', '__tests__', 'x.test.ts'), '// x\n');
    fs.mkdirSync(path.join(d, 'website', 'app'), { recursive: true });
    fs.writeFileSync(path.join(d, 'website', 'app', 'foo.ts'), 'export const a = 1;\n');
    fs.writeFileSync(path.join(d, 'website', 'app', 'b.test.ts'), 'import { test } from "bun:test";\n');
    fs.mkdirSync(path.join(d, 'tests'), { recursive: true });
    fs.writeFileSync(path.join(d, 'tests', 'x.test.js'), "const t = 'import x from \"bun:test\"';\n");
    git(d, ['add', '-A']);
    assert.deepEqual(trackedAutopilotFiles(d).sort(), ['website/__tests__/x.test.ts', 'website/app/b.test.ts']);
  });

  it('this repository tracks no bot-authored test files', () => {
    const found = trackedAutopilotFiles(ROOT);
    assert.deepEqual(found, [], `${CAUSE}: ${found.join(', ')}`);
  });

  it('package.json files list excludes raw src/ (and therefore src/__tests__) from npm pack', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    assert.ok(pkg.files.includes('dist/'), 'package.json files must ship compiled dist/');
    assert.ok(
      !pkg.files.some((f) => f === 'src' || f === 'src/' || f.startsWith('src/')),
      'package.json files must not include src/ (including src/__tests__)',
    );
  });
});
