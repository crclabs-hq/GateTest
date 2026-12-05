'use strict';
/**
 * GT-F.279 / KI 217 — Tree-walking tests skip registered and nested git
 * worktrees, while real source files are still walked.
 *
 * Control pairs:
 *   1. Real git repo with a nested registered worktree (`git worktree add`):
 *      `src/real.js` and `src/sub/file.js` ARE walked; every file inside
 *      `.nested-wt/` IS skipped; walking from inside the linked worktree
 *      still walks its own files (never excludes `repoRoot` itself).
 *   2. Non-git directory without `git worktree list` output: a directory
 *      carrying a `.git` file (worktree marker) IS skipped; normal
 *      `src/sub/file.js` IS still walked.
 *   3. Wiring check: `tests/model-centralisation.test.js` and
 *      `tests/helpers/repo-files.js` import the shared helper.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const { makeTempDir, removeTempDir } = require('./helpers/tmp-dir');
const {
  getRegisteredWorktreePaths,
  hasDotGitMarker,
  isInsideWorktree,
  walkRepoFiles,
} = require('./helpers/worktree-skip');

const REPO_ROOT = path.resolve(__dirname, '..');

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

function writeFile(root, rel, content) {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf8');
  return full;
}

describe('GT-F.279 — tree-walking helper skips registered and nested git worktrees (KI 217)', () => {
  it('positive + negative control: skips registered nested git worktree while walking real source files', (t) => {
    const tmp = makeTempDir('gt-f279-wt-');
    t.after(() => removeTempDir(tmp));

    const repo = path.join(tmp, 'repo');
    fs.mkdirSync(repo, { recursive: true });
    runGit(repo, ['init', '-q']);
    writeFile(repo, 'src/real.js', 'module.exports = { ok: true };\n');
    writeFile(repo, 'src/sub/file.js', 'module.exports = { sub: true };\n');
    writeFile(repo, '.nested-wt-sibling/keep.js', 'module.exports = { sibling: true };\n');
    runGit(repo, ['add', '-A']);
    runGit(repo, ['commit', '-q', '-m', 'seed']);

    const nestedWt = path.join(repo, '.nested-wt');
    runGit(repo, ['worktree', 'add', '-q', nestedWt, '-b', 'wt-branch']);
    writeFile(nestedWt, 'src/worktree-only.js', 'const BAD = "FALLBACK_" + "MODEL";\n');

    const realRepo = fs.realpathSync(repo);
    const realWt = fs.realpathSync(nestedWt);
    const registered = getRegisteredWorktreePaths(repo);

    assert.deepEqual(registered, [realWt], 'must return only nested secondary worktrees');
    assert.ok(!registered.includes(realRepo), 'must never exclude repoRoot itself');

    // Boundary checks on isInsideWorktree
    assert.equal(isInsideWorktree(nestedWt, registered), true);
    assert.equal(isInsideWorktree(path.join(nestedWt, 'src/real.js'), registered), true);
    assert.equal(isInsideWorktree(path.join(repo, 'src/real.js'), registered), false);
    assert.equal(isInsideWorktree(path.join(repo, '.nested-wt-sibling/keep.js'), registered), false);

    // Control: the nested worktree really exists on disk with duplicate files
    assert.ok(fs.existsSync(path.join(nestedWt, 'src/real.js')));
    assert.ok(fs.existsSync(path.join(nestedWt, 'src/worktree-only.js')));

    const walked = walkRepoFiles(repo, { relative: true, exts: new Set(['.js']) });
    assert.deepEqual(walked, ['.nested-wt-sibling/keep.js', 'src/real.js', 'src/sub/file.js']);

    // Walking FROM the linked worktree itself must still walk its own files
    const walkedFromWt = walkRepoFiles(nestedWt, { relative: true, exts: new Set(['.js']) });
    assert.ok(walkedFromWt.includes('src/real.js'), 'linked worktree root itself must still be walked');
    assert.ok(walkedFromWt.includes('src/worktree-only.js'), 'linked worktree own files must be walked');
  });

  it('fallback control: skips directories with a .git file marker even without git output, keeps normal subdirs', (t) => {
    const tmp = makeTempDir('gt-f279-nogit-');
    t.after(() => removeTempDir(tmp));

    const dir = path.join(tmp, 'plain-dir');
    fs.mkdirSync(dir, { recursive: true });
    writeFile(dir, 'src/sub/file.js', 'module.exports = 1;\n');
    writeFile(dir, 'fake-worktree/.git', 'gitdir: /nonexistent/worktrees/fake\n');
    writeFile(dir, 'fake-worktree/leaked.js', 'module.exports = 2;\n');
    fs.mkdirSync(path.join(dir, 'nested-clone', '.git'), { recursive: true });
    writeFile(dir, 'nested-clone/leaked-clone.js', 'module.exports = 3;\n');
    writeFile(dir, 'node_modules/pkg/index.js', 'module.exports = 4;\n');
    writeFile(dir, '.next/server.js', 'module.exports = 5;\n');

    assert.deepEqual(getRegisteredWorktreePaths(dir), [], 'non-git dir returns empty list gracefully');
    assert.equal(hasDotGitMarker(path.join(dir, 'fake-worktree')), true);
    assert.equal(hasDotGitMarker(path.join(dir, 'nested-clone')), true);
    assert.equal(hasDotGitMarker(path.join(dir, 'src/sub')), false);

    const walked = walkRepoFiles(dir, { relative: true, worktreePaths: [] });
    assert.deepEqual(walked, ['src/sub/file.js']);
  });

  it('model-centralisation and repo-files share the canonical worktree-skip helper and walk this checkout', () => {
    const modelTestSrc = fs.readFileSync(path.join(REPO_ROOT, 'tests/model-centralisation.test.js'), 'utf8');
    const repoFilesSrc = fs.readFileSync(path.join(REPO_ROOT, 'tests/helpers/repo-files.js'), 'utf8');
    assert.match(modelTestSrc, /require\(['"]\.\/helpers\/worktree-skip['"]\)/);
    assert.match(modelTestSrc, /\bwalkRepoFiles\(/);
    assert.match(repoFilesSrc, /require\(['"]\.\/worktree-skip['"]\)/);

    const helperFiles = walkRepoFiles(REPO_ROOT, {
      under: 'tests/helpers',
      relative: true,
      exts: new Set(['.js']),
    });
    assert.ok(helperFiles.includes('tests/helpers/worktree-skip.js'), 'real repo helper file must be walked');
    assert.ok(helperFiles.includes('tests/helpers/repo-files.js'), 'real repo helper file must be walked');
  });
});
