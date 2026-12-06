'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const {
  resolvePrDiffScope,
  resolvePrDiffFromGit,
  filterFindingsToPrScope,
  normalizeRepoPath,
  applyComparePrDiffScope,
} = require('../src/core/pr-diff-scope');

const GIT_ID = ['-c', 'user.name=GateTest', '-c', 'user.email=test@gatetest.local'];

function cleanGitEnv() {
  const clean = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (!k.startsWith('GIT_')) clean[k] = v;
  }
  clean.GIT_OPTIONAL_LOCKS = '0';
  return clean;
}

function git(cwd, ...args) {
  return execFileSync('git', ['-c', 'core.fsmonitor=false', ...args], {
    cwd, encoding: 'utf8', env: cleanGitEnv(), stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function makeTempRepo(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-f262-pr-scope-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  git(dir, 'init', '-q', '-b', 'main');
  return dir;
}

function writeRepoFile(dir, rel, body) {
  const abs = path.join(dir, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, body, 'utf8');
}

function commitAll(dir, msg) {
  git(dir, 'add', '-A');
  git(dir, ...GIT_ID, 'commit', '-qm', msg);
  return git(dir, 'rev-parse', 'HEAD');
}

describe('GT-F.262: PR diff-scope resolver preserves PR scope across merge-main (KI 199)', () => {
  it('Control 1a: real git repo with git merge main returns ONLY PR files and excludes main-only files', (t) => {
    const dir = makeTempRepo(t);
    writeRepoFile(dir, 'src/base.js', 'module.exports = "base";\n');
    commitAll(dir, 'initial main commit');

    git(dir, 'checkout', '-qb', 'feat/pr');
    writeRepoFile(dir, 'src/pr-only.js', 'const a = 1;\nmodule.exports = a;\n');
    commitAll(dir, 'pr feature work');

    git(dir, 'checkout', '-q', 'main');
    writeRepoFile(dir, 'src/main-unrelated.js', 'module.exports = "main";\n');
    const mainSha = commitAll(dir, 'unrelated main commit');

    git(dir, 'checkout', '-q', 'feat/pr');
    git(dir, ...GIT_ID, 'merge', '-q', '--no-ff', '-m', 'Merge main into feat/pr', 'main');
    const headSha = git(dir, 'rev-parse', 'HEAD');

    const scope = resolvePrDiffFromGit({ repoDir: dir, baseRef: 'main', headRef: 'HEAD' });
    assert.equal(scope.status, 'scoped');
    assert.equal(scope.source, 'three_dot_merge_base');
    assert.equal(scope.headSha, headSha);
    assert.equal(scope.baseSha, mainSha);
    assert.equal(scope.mergeBaseSha, mainSha);
    assert.deepEqual(scope.files, ['src/pr-only.js']);
    assert.ok(!scope.files.includes('src/main-unrelated.js'));
    assert.deepEqual(scope.excludedMainFiles, ['src/main-unrelated.js']);
    assert.deepEqual(scope.addedLinesByFile['src/pr-only.js'], [1, 2]);
  });

  it('Control 1b: merge conflict resolution + later PR commit stays scoped while main advances further', (t) => {
    const dir = makeTempRepo(t);
    writeRepoFile(dir, 'src/shared.js', 'const v = "base";\n');
    commitAll(dir, 'base');

    git(dir, 'checkout', '-qb', 'feat/pr');
    writeRepoFile(dir, 'src/pr-only.js', 'module.exports = 1;\n');
    writeRepoFile(dir, 'src/shared.js', 'const v = "pr";\n');
    commitAll(dir, 'pr changes');

    git(dir, 'checkout', '-q', 'main');
    writeRepoFile(dir, 'src/main-unrelated.js', 'module.exports = 2;\n');
    writeRepoFile(dir, 'src/shared.js', 'const v = "main";\n');
    commitAll(dir, 'main changes');

    git(dir, 'checkout', '-q', 'feat/pr');
    try {
      git(dir, ...GIT_ID, 'merge', '-q', '--no-ff', '-m', 'Merge main', 'main');
    } catch {
      writeRepoFile(dir, 'src/shared.js', 'const v = "pr+main";\n');
      commitAll(dir, 'Merge main with conflict resolution');
    }
    writeRepoFile(dir, 'src/pr-later.js', 'module.exports = 3;\n');
    commitAll(dir, 'later PR commit');

    git(dir, 'checkout', '-q', 'main');
    writeRepoFile(dir, 'src/main-after-merge.js', 'module.exports = 4;\n');
    commitAll(dir, 'main advances after merge');

    git(dir, 'checkout', '-q', 'feat/pr');
    const scope = resolvePrDiffFromGit({ repoDir: dir, baseRef: 'main', headRef: 'HEAD' });
    assert.equal(scope.status, 'scoped');
    assert.equal(scope.source, 'three_dot_merge_base');
    assert.deepEqual(scope.files, ['src/pr-later.js', 'src/pr-only.js', 'src/shared.js']);
    assert.ok(!scope.files.includes('src/main-unrelated.js'));
    assert.ok(!scope.files.includes('src/main-after-merge.js'));
    assert.ok(scope.excludedMainFiles.includes('src/main-after-merge.js'));
  });

  it('Control 2: compare API takes priority over git fallback and filters findings strictly to PR scope', () => {
    const scope = resolvePrDiffScope({
      compareApiFiles: [
        {
          filename: 'src/pr-only.js',
          patch: '@@ -1,2 +1,3 @@\n const a = 1;\n+const b = 2;\n module.exports = a;\n',
        },
        'b/keep-top-level-b.js',
      ],
      mergeBaseDiffFiles: ['src/fallback-ignored.js'],
      twoDotDiffFiles: ['src/pr-only.js', 'b/keep-top-level-b.js', 'src/main-unrelated.js'],
      headSha: '1111111',
      baseSha: '2222222',
    });

    assert.equal(scope.status, 'scoped');
    assert.equal(scope.source, 'compare_api');
    assert.deepEqual(scope.files, ['b/keep-top-level-b.js', 'src/pr-only.js']);
    assert.deepEqual(scope.addedLinesByFile['src/pr-only.js'], [2]);
    assert.deepEqual(scope.excludedMainFiles, ['src/main-unrelated.js']);
    assert.equal(normalizeRepoPath('b/keep-top-level-b.js'), 'b/keep-top-level-b.js');

    const findings = [
      { id: 'f1', file: './src/pr-only.js', rule: 'sql-injection' },
      { id: 'f2', location: { file: 'b/keep-top-level-b.js' }, rule: 'xss' },
      { id: 'f3', file: 'src/main-unrelated.js', rule: 'eval-usage' },
      { id: 'f4', rule: 'repo-wide-advisory' },
    ];
    const filtered = filterFindingsToPrScope(findings, scope);
    assert.equal(filtered.scopeStatus, 'scoped');
    assert.deepEqual(filtered.inScope.map((f) => f.id), ['f1', 'f2']);
    assert.deepEqual(filtered.outOfScope.map((f) => f.id), ['f3', 'f4']);
  });

  it('Control 3: missing compare API and unresolvable merge-base report not_checked without false attribution', (t) => {
    const unavailable = resolvePrDiffScope({
      twoDotDiffFiles: ['src/main-unrelated.js', 'src/pr-only.js'],
      headSha: 'aaaaaaa',
      baseSha: 'bbbbbbb',
    });
    assert.equal(unavailable.status, 'not_checked');
    assert.equal(unavailable.source, 'unavailable');
    assert.deepEqual(unavailable.files, []);
    assert.match(unavailable.reason, /refusing two-dot or whole-repo fallback/);

    const findings = [{ id: 'f1', file: 'src/pr-only.js' }, { id: 'f2', file: 'src/main-unrelated.js' }];
    const filtered = filterFindingsToPrScope(findings, unavailable);
    assert.equal(filtered.scopeStatus, 'not_checked');
    assert.deepEqual(filtered.inScope, []);
    assert.deepEqual(filtered.outOfScope.map((f) => f.id), ['f1', 'f2']);

    const dir = makeTempRepo(t);
    writeRepoFile(dir, 'src/base.js', 'module.exports = 1;\n');
    commitAll(dir, 'main root');
    git(dir, 'checkout', '--orphan', 'orphan-branch');
    git(dir, 'rm', '-rfq', '.');
    writeRepoFile(dir, 'src/orphan.js', 'module.exports = 2;\n');
    commitAll(dir, 'unrelated history');

    const noMergeBase = resolvePrDiffFromGit({ repoDir: dir, baseRef: 'main', headRef: 'HEAD' });
    assert.equal(noMergeBase.status, 'not_checked');
    assert.equal(noMergeBase.source, 'unavailable');
    assert.deepEqual(noMergeBase.files, []);
  });

  it('Control 4: option-like and unsafe refs are rejected via isSafeRevision while valid refs resolve cleanly', (t) => {
    const dir = makeTempRepo(t);
    writeRepoFile(dir, 'src/base.js', 'module.exports = 1;\n');
    commitAll(dir, 'main root');
    git(dir, 'checkout', '-qb', 'feat/safe');
    writeRepoFile(dir, 'src/pr.js', 'module.exports = 2;\n');
    commitAll(dir, 'pr commit');

    const probeFile = path.join(dir, 'injected-by-option');
    const unsafeBase = resolvePrDiffFromGit({ repoDir: dir, baseRef: '--output=/tmp/x', headRef: 'HEAD' });
    assert.equal(unsafeBase.status, 'not_checked');
    assert.equal(unsafeBase.source, 'unavailable');
    assert.deepEqual(unsafeBase.files, []);
    assert.match(unsafeBase.reason, /invalid or unsafe git ref/);

    const unsafeHead = resolvePrDiffFromGit({ repoDir: dir, baseRef: 'main', headRef: `--output=${probeFile}` });
    assert.equal(unsafeHead.status, 'not_checked');
    assert.equal(unsafeHead.source, 'unavailable');
    assert.deepEqual(unsafeHead.files, []);
    assert.match(unsafeHead.reason, /invalid or unsafe git ref/);
    assert.equal(fs.existsSync(probeFile), false);

    const rangeInjection = resolvePrDiffFromGit({ repoDir: dir, baseRef: 'main..HEAD', headRef: 'HEAD' });
    assert.equal(rangeInjection.status, 'not_checked');
    assert.deepEqual(rangeInjection.files, []);

    const safeScope = resolvePrDiffFromGit({ repoDir: dir, baseRef: 'main', headRef: 'HEAD' });
    assert.equal(safeScope.status, 'scoped');
    assert.deepEqual(safeScope.files, ['src/pr.js']);
  });

  it('Control 5: applyComparePrDiffScope treats missing non-removed files as unreadable (never deleted) when headTreeIncomplete is true', () => {
    const base = { compareApiFiles: [{ filename: 'src/pr-present.js' }, { filename: 'src/pr-missing-from-tree.js' }], compareDeletedFiles: ['src/explicitly-removed.js'], twoDotChanged: new Map([['src/pr-present.js', new Set([1])]]), readable: [{ path: 'src/pr-present.js', content: 'const x = 1;\n' }], headTreePaths: ['src/pr-present.js'], unreadableChanged: [], headSha: 'a'.repeat(40), baseSha: 'b'.repeat(40), mergeBaseSha: 'b'.repeat(40) };
    const inc = applyComparePrDiffScope({ ...base, headTreeIncomplete: true });
    assert.equal(inc.applied, true);
    assert.deepEqual(inc.unreadableChanged, ['src/pr-missing-from-tree.js']);
    assert.deepEqual(inc.deletedFiles, ['src/explicitly-removed.js']);
    const full = applyComparePrDiffScope({ ...base, headTreeIncomplete: false });
    assert.equal(full.applied, true);
    assert.deepEqual(full.unreadableChanged, []);
    assert.deepEqual(full.deletedFiles, ['src/explicitly-removed.js', 'src/pr-missing-from-tree.js']);
  });
});
