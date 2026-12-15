'use strict';
// GT-1.2 — Regression guard for the parallel CI `ENOENT` race where
// `tests/lint.test.js` created `.gt-lint-fixture-*` directly inside the repo
// root while sibling tree-walking tests (`tests/model-centralisation.test.js`)
// walked the repo root concurrently and crashed opening
// `.gt-lint-fixture-*/eslint.config.js` after it was removed.
//
// Control pairs:
//   1. `walkRepoFiles` / `repoFiles` skip ephemeral `.gt-*-fixture-*` and
//      `.gt-lint-nc-*` dot-directories, while continuing to walk real source
//      files and non-ephemeral dot-directories (e.g. `.github`, `.nested-wt-sibling`).
//   2. Ephemeral test suites (`lint.test.js`, `unit-tests-env-not-checked.test.js`,
//      `privacy-no-code-execution.test.js`) never create temp dirs inside the
//      repo checkout.
//   3. Concurrent execution of `tests/lint.test.js` alongside
//      `tests/model-centralisation.test.js` completes with exit code 0 and zero
//      repo-root `.gt-lint-fixture-*` entries.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync, spawn } = require('node:child_process');

const { makeTempDir, removeTempDir, tempDirEnv } = require('./helpers/tmp-dir');
const {
  isEphemeralFixtureDir,
  walkRepoFiles,
} = require('./helpers/worktree-skip');
const { repoFiles } = require('./helpers/repo-files');

const REPO_ROOT = path.resolve(__dirname, '..');

function writeFile(root, rel, content) {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf8');
  return full;
}

function cleanGitEnv() {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (!k.startsWith('GIT_')) env[k] = v;
  }
  return env;
}

function runGit(cwd, args) {
  return execFileSync(
    'git',
    ['-c', 'user.name=gt-test', '-c', 'user.email=gt@example.invalid', '-c', 'commit.gpgsign=false', ...args],
    { cwd, encoding: 'utf8', env: cleanGitEnv(), stdio: ['ignore', 'pipe', 'pipe'] },
  );
}

function spawnNodeTest(testRelPath, childTmp) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--test', path.join(REPO_ROOT, testRelPath)], {
      cwd: REPO_ROOT,
      env: { ...process.env, ...tempDirEnv(childTmp) },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

describe('GT-1.2 — parallel CI ENOENT race fix (.gt-lint-fixture-* temp dir isolation)', () => {
  it('control pair: walkRepoFiles and repoFiles skip ephemeral .gt-*-fixture-* dirs without dropping real dirs', (t) => {
    const tmp = makeTempDir('gt-12-walk-');
    t.after(() => removeTempDir(tmp));

    const root = path.join(tmp, 'checkout');
    fs.mkdirSync(root, { recursive: true });

    // Ephemeral fixture dot-directories that MUST be skipped
    writeFile(root, '.gt-lint-fixture-WLOgut/eslint.config.js', 'module.exports = [];\n');
    writeFile(root, '.gt-fixture-abc123/index.js', 'module.exports = 1;\n');
    writeFile(root, '.gt-scan-fixture-99/bad.js', 'const x = 1;\n');
    writeFile(root, '.gt-lint-nc-xyz789/eslint.config.js', 'module.exports = [];\n');

    // Real source files and non-ephemeral dot-directories that MUST still be walked
    writeFile(root, 'src/real.js', 'module.exports = { ok: true };\n');
    writeFile(root, '.github/helper.js', 'module.exports = { gh: true };\n');
    writeFile(root, '.nested-wt-sibling/keep.js', 'module.exports = { keep: true };\n');
    writeFile(root, 'gt-lint-fixture-named/keep.js', 'module.exports = { nonDot: true };\n');

    // Direct predicate checks (positive + negative)
    assert.equal(isEphemeralFixtureDir('.gt-lint-fixture-WLOgut'), true);
    assert.equal(isEphemeralFixtureDir('.gt-fixture-abc123'), true);
    assert.equal(isEphemeralFixtureDir('.gt-scan-fixture-99'), true);
    assert.equal(isEphemeralFixtureDir('.gt-lint-nc-xyz789'), true);
    assert.equal(isEphemeralFixtureDir('.github'), false);
    assert.equal(isEphemeralFixtureDir('.nested-wt-sibling'), false);
    assert.equal(isEphemeralFixtureDir('gt-lint-fixture-named'), false);
    assert.equal(isEphemeralFixtureDir('src'), false);

    const expected = [
      '.github/helper.js',
      '.nested-wt-sibling/keep.js',
      'gt-lint-fixture-named/keep.js',
      'src/real.js',
    ];

    const walked = walkRepoFiles(root, { relative: true, exts: new Set(['.js']), worktreePaths: [] });
    assert.deepEqual(walked, expected);

    const fromRepoHelper = repoFiles(root).files;
    assert.deepEqual(fromRepoHelper, expected);

    // Git-backed control: even when git ls-files --others sees an untracked
    // ephemeral fixture dir in a real git checkout, repoFiles() skips it while
    // keeping tracked and normal untracked files.
    const gitRoot = path.join(tmp, 'git-checkout');
    fs.mkdirSync(gitRoot, { recursive: true });
    runGit(gitRoot, ['init', '-q']);
    writeFile(gitRoot, 'src/tracked.js', 'module.exports = 1;\n');
    runGit(gitRoot, ['add', '-A']);
    runGit(gitRoot, ['commit', '-q', '-m', 'seed']);
    writeFile(gitRoot, 'src/untracked-real.js', 'module.exports = 2;\n');
    writeFile(gitRoot, '.gt-lint-fixture-WLOgut/eslint.config.js', 'module.exports = [];\n');
    writeFile(gitRoot, '.gt-lint-nc-abc123/eslint.config.js', 'module.exports = [];\n');

    const gitRepoResult = repoFiles(gitRoot);
    assert.equal(gitRepoResult.source, 'git');
    assert.deepEqual(gitRepoResult.files, ['src/tracked.js', 'src/untracked-real.js']);
  });

  it('lint, env-not-checked, and privacy tests never call mkdtempSync inside the repo checkout', () => {
    const guarded = [
      'tests/lint.test.js',
      'tests/unit-tests-env-not-checked.test.js',
      'tests/privacy-no-code-execution.test.js',
    ];
    for (const rel of guarded) {
      const src = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
      assert.doesNotMatch(
        src,
        /mkdtempSync\s*\(\s*path\.join\s*\(\s*(?:__dirname\s*,\s*['"]\.\.['"]|ROOT\b)/,
        `${rel} must create ephemeral fixtures under os.tmpdir()/makeTempDir(), never inside the repo checkout`,
      );
    }
  });

  it('parallel control pair: tests/lint.test.js and tests/model-centralisation.test.js pass concurrently with zero repo-root pollution', async (t) => {
    const lintTmp1 = makeTempDir('gt-12-lint-1-');
    const lintTmp2 = makeTempDir('gt-12-lint-2-');
    const modelTmp1 = makeTempDir('gt-12-model-1-');
    const modelTmp2 = makeTempDir('gt-12-model-2-');
    t.after(() => {
      removeTempDir(lintTmp1);
      removeTempDir(lintTmp2);
      removeTempDir(modelTmp1);
      removeTempDir(modelTmp2);
    });

    const leaked = [];
    const poll = setInterval(() => {
      for (const name of fs.readdirSync(REPO_ROOT)) {
        if (isEphemeralFixtureDir(name)) leaked.push(name);
      }
    }, 10);

    try {
      const results = await Promise.all([
        spawnNodeTest('tests/lint.test.js', lintTmp1),
        spawnNodeTest('tests/model-centralisation.test.js', modelTmp1),
        spawnNodeTest('tests/lint.test.js', lintTmp2),
        spawnNodeTest('tests/model-centralisation.test.js', modelTmp2),
      ]);

      for (const [idx, res] of results.entries()) {
        assert.equal(
          res.code,
          0,
          `parallel child #${idx} failed (exit ${res.code}):\nSTDOUT:\n${res.stdout}\nSTDERR:\n${res.stderr}`,
        );
        assert.doesNotMatch(res.stderr + res.stdout, /ENOENT/, `parallel child #${idx} hit ENOENT`);
      }
    } finally {
      clearInterval(poll);
    }

    const remaining = fs.readdirSync(REPO_ROOT).filter(isEphemeralFixtureDir);
    assert.deepEqual(leaked, [], `repo root must never see ephemeral .gt-*-fixture-* dirs during lint.test.js: ${leaked.join(', ')}`);
    assert.deepEqual(remaining, [], `repo root must have zero leftover ephemeral dirs: ${remaining.join(', ')}`);
  });
});
