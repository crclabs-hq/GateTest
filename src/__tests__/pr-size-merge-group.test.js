'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { describe, expect, test, afterEach } = require('bun:test');

const {
  readEventName,
  resolveMergeBatchChain,
  detectMergeBatch,
  evaluateMergeBatch,
  getSliceDiff,
  sliceContentDiffArgs,
  hasSliceBypass,
  fileExistsAtCommit,
  isGeneratedBaselineAtCommit,
} = require('../core/pr-size-merge-group');

const tempDirs = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function cleanGitEnv() {
  const env = { ...process.env };
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  delete env.GIT_INDEX_FILE;
  delete env.GIT_COMMON_DIR;
  delete env.GIT_OBJECT_DIRECTORY;
  delete env.GIT_ALTERNATE_OBJECT_DIRECTORIES;
  env.GIT_AUTHOR_NAME = 'Test User';
  env.GIT_AUTHOR_EMAIL = 'test@example.com';
  env.GIT_COMMITTER_NAME = 'Test User';
  env.GIT_COMMITTER_EMAIL = 'test@example.com';
  return env;
}

function git(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: cleanGitEnv(),
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function writeRepoFile(repo, relPath, content) {
  const full = path.join(repo, relPath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf8');
}

function initRepo(defaultBranch = 'main') {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-size-merge-group-'));
  tempDirs.push(repo);
  git(repo, ['init']);
  git(repo, ['checkout', '-b', defaultBranch]);
  git(repo, ['config', 'user.name', 'Test User']);
  git(repo, ['config', 'user.email', 'test@example.com']);
  git(repo, ['config', 'commit.gpgsign', 'false']);
  git(repo, ['config', 'tag.gpgsign', 'false']);
  writeRepoFile(repo, 'README.md', '# repo\n');
  git(repo, ['add', 'README.md']);
  git(repo, ['commit', '-m', 'chore: initial commit']);
  const baseSha = git(repo, ['rev-parse', 'HEAD']);
  return { repo, baseSha };
}

function createTwoPrBatchRepo() {
  const { repo, baseSha } = initRepo('main');

  git(repo, ['checkout', '-b', 'pr-1', 'main']);
  writeRepoFile(repo, 'src/pr1.js', 'const a = 1;\nmodule.exports = a;\n');
  git(repo, ['add', 'src/pr1.js']);
  git(repo, ['commit', '-m', 'feat: add pr1']);

  git(repo, ['checkout', '-b', 'pr-2', 'main']);
  writeRepoFile(repo, 'lib/pr2.js', 'const b = 2;\nmodule.exports = b;\n');
  git(repo, ['add', 'lib/pr2.js']);
  git(repo, ['commit', '-m', 'feat: add pr2']);

  git(repo, ['checkout', '-b', 'merge-group', 'main']);
  git(repo, ['merge', '--no-ff', 'pr-1', '-m', 'Merge pull request #1 from test/pr-1']);
  const merge1 = git(repo, ['rev-parse', 'HEAD']);
  git(repo, ['merge', '--no-ff', 'pr-2', '-m', 'Merge pull request #2 from test/pr-2']);
  const merge2 = git(repo, ['rev-parse', 'HEAD']);

  return { repo, baseSha, merge1, merge2 };
}

describe('readEventName', () => {
  test('prefers GITHUB_EVENT_NAME, then MERJAX_EVENT_NAME, then GLUECRON_EVENT_NAME', () => {
    expect(readEventName({
      GITHUB_EVENT_NAME: 'merge_group',
      MERJAX_EVENT_NAME: 'push',
      GLUECRON_EVENT_NAME: 'pull_request',
    })).toBe('merge_group');

    expect(readEventName({
      MERJAX_EVENT_NAME: 'merge_group',
      GLUECRON_EVENT_NAME: 'pull_request',
    })).toBe('merge_group');

    expect(readEventName({
      GLUECRON_EVENT_NAME: 'merge_group',
    })).toBe('merge_group');
  });

  test('trims whitespace and returns empty string when unset or null', () => {
    expect(readEventName({ GITHUB_EVENT_NAME: '  merge_group \n' })).toBe('merge_group');
    expect(readEventName({})).toBe('');
    expect(readEventName(null)).toBe('');
  });
});

describe('sliceContentDiffArgs', () => {
  test('returns git diff args scoped to base..sha', () => {
    expect(sliceContentDiffArgs('aaa111', 'bbb222')).toEqual([
      'diff',
      '-U0',
      '--no-color',
      '--no-ext-diff',
      '-M',
      '-C',
      'aaa111..bbb222',
    ]);
  });
});

describe('resolveMergeBatchChain', () => {
  test('resolves chronological chain for a multi-PR merge-train batch', () => {
    const { repo, baseSha, merge1, merge2 } = createTwoPrBatchRepo();
    expect(resolveMergeBatchChain(repo, 'main')).toEqual([
      { sha: merge1, base: baseSha },
      { sha: merge2, base: merge1 },
    ]);
  });

  test('returns null for missing, unsafe, or unknown baseRef', () => {
    const { repo } = createTwoPrBatchRepo();
    expect(resolveMergeBatchChain(repo, '')).toBeNull();
    expect(resolveMergeBatchChain(repo, null)).toBeNull();
    expect(resolveMergeBatchChain(repo, '--all')).toBeNull();
    expect(resolveMergeBatchChain(repo, 'nonexistent-ref')).toBeNull();
  });

  test('returns null when fewer than 2 merge commits exist ahead of base', () => {
    const { repo } = initRepo('main');
    expect(resolveMergeBatchChain(repo, 'main')).toBeNull();

    git(repo, ['checkout', '-b', 'pr-1', 'main']);
    writeRepoFile(repo, 'src/one.js', 'module.exports = 1;\n');
    git(repo, ['add', 'src/one.js']);
    git(repo, ['commit', '-m', 'feat: single pr']);

    git(repo, ['checkout', '-b', 'merge-group', 'main']);
    git(repo, ['merge', '--no-ff', 'pr-1', '-m', 'Merge PR #1']);

    expect(resolveMergeBatchChain(repo, 'main')).toBeNull();
  });

  test('returns null when first-parent history contains a non-merge commit', () => {
    const { repo } = initRepo('main');

    git(repo, ['checkout', '-b', 'pr-1', 'main']);
    writeRepoFile(repo, 'src/one.js', 'module.exports = 1;\n');
    git(repo, ['add', 'src/one.js']);
    git(repo, ['commit', '-m', 'feat: pr1']);

    git(repo, ['checkout', '-b', 'merge-group', 'main']);
    git(repo, ['merge', '--no-ff', 'pr-1', '-m', 'Merge PR #1']);
    writeRepoFile(repo, 'src/direct.js', 'module.exports = 2;\n');
    git(repo, ['add', 'src/direct.js']);
    git(repo, ['commit', '-m', 'chore: direct non-merge commit']);

    expect(resolveMergeBatchChain(repo, 'main')).toBeNull();
  });
});

describe('detectMergeBatch', () => {
  test('detects multi-PR batch on merge_group events across supported env aliases', () => {
    const { repo, baseSha, merge1, merge2 } = createTwoPrBatchRepo();
    const expected = [
      { sha: merge1, base: baseSha },
      { sha: merge2, base: merge1 },
    ];

    expect(detectMergeBatch({
      projectRoot: repo,
      moduleConfig: { baseBranch: 'main', against: 'main' },
      runnerOptions: {},
      hosted: false,
      env: { GITHUB_EVENT_NAME: 'merge_group' },
    })).toEqual(expected);

    expect(detectMergeBatch({
      projectRoot: repo,
      moduleConfig: {},
      runnerOptions: { baseBranch: 'main', against: 'main' },
      hosted: false,
      env: { MERJAX_EVENT_NAME: 'merge_group' },
    })).toEqual(expected);

    expect(detectMergeBatch({
      projectRoot: repo,
      moduleConfig: { against: 'main' },
      runnerOptions: {},
      hosted: false,
      env: { GLUECRON_EVENT_NAME: 'merge_group' },
    })).toEqual(expected);
  });

  test('returns null when hosted, explicit diff is provided, or event is not merge_group', () => {
    const { repo } = createTwoPrBatchRepo();

    expect(detectMergeBatch({
      projectRoot: repo,
      moduleConfig: { baseBranch: 'main', against: 'main' },
      runnerOptions: {},
      hosted: true,
      env: { GITHUB_EVENT_NAME: 'merge_group' },
    })).toBeNull();

    expect(detectMergeBatch({
      projectRoot: repo,
      moduleConfig: { baseBranch: 'main', diff: '' },
      runnerOptions: {},
      hosted: false,
      env: { GITHUB_EVENT_NAME: 'merge_group' },
    })).toBeNull();

    expect(detectMergeBatch({
      projectRoot: repo,
      moduleConfig: { baseBranch: 'main' },
      runnerOptions: { diff: '1\t0\tfile.js' },
      hosted: false,
      env: { GITHUB_EVENT_NAME: 'merge_group' },
    })).toBeNull();

    expect(detectMergeBatch({
      projectRoot: repo,
      moduleConfig: { baseBranch: 'main', against: 'main' },
      runnerOptions: {},
      hosted: false,
      env: { GITHUB_EVENT_NAME: 'pull_request' },
    })).toBeNull();
  });
});

describe('git slice helpers', () => {
  test('getSliceDiff isolates numstat diff per PR slice and returns empty string on error', () => {
    const { repo, baseSha, merge1, merge2 } = createTwoPrBatchRepo();

    const diff1 = getSliceDiff(repo, baseSha, merge1);
    expect(diff1).toContain('2\t0\tsrc/pr1.js');
    expect(diff1).not.toContain('lib/pr2.js');

    const diff2 = getSliceDiff(repo, merge1, merge2);
    expect(diff2).toContain('2\t0\tlib/pr2.js');
    expect(diff2).not.toContain('src/pr1.js');

    expect(getSliceDiff(repo, 'missing-base', 'missing-head')).toBe('');
  });

  test('hasSliceBypass detects [pr-size-ok] strictly within each slice', () => {
    const { repo, baseSha } = initRepo('main');

    git(repo, ['checkout', '-b', 'pr-1', 'main']);
    writeRepoFile(repo, 'src/a.js', 'module.exports = 1;\n');
    git(repo, ['add', 'src/a.js']);
    git(repo, ['commit', '-m', 'feat: large refactor [pr-size-ok]']);

    git(repo, ['checkout', '-b', 'pr-2', 'main']);
    writeRepoFile(repo, 'src/b.js', 'module.exports = 2;\n');
    git(repo, ['add', 'src/b.js']);
    git(repo, ['commit', '-m', 'feat: normal pr']);

    git(repo, ['checkout', '-b', 'merge-group', 'main']);
    git(repo, ['merge', '--no-ff', 'pr-1', '-m', 'Merge PR #1']);
    const merge1 = git(repo, ['rev-parse', 'HEAD']);
    git(repo, ['merge', '--no-ff', 'pr-2', '-m', 'Merge PR #2']);
    const merge2 = git(repo, ['rev-parse', 'HEAD']);

    expect(hasSliceBypass(repo, baseSha, merge1)).toBe(true);
    expect(hasSliceBypass(repo, merge1, merge2)).toBe(false);
    expect(hasSliceBypass(repo, 'bad-a', 'bad-b')).toBe(false);
  });

  test('fileExistsAtCommit checks existence at a specific commit and normalizes backslashes', () => {
    const { repo, baseSha, merge1, merge2 } = createTwoPrBatchRepo();

    expect(fileExistsAtCommit(repo, baseSha, 'src/pr1.js')).toBe(false);
    expect(fileExistsAtCommit(repo, merge1, 'src/pr1.js')).toBe(true);
    expect(fileExistsAtCommit(repo, merge1, 'src\\pr1.js')).toBe(true);
    expect(fileExistsAtCommit(repo, merge1, 'lib/pr2.js')).toBe(false);
    expect(fileExistsAtCommit(repo, merge2, 'lib/pr2.js')).toBe(true);
  });

  test('isGeneratedBaselineAtCommit validates extension, header within 300 chars, and generator file at commit', () => {
    const { repo } = initRepo('main');
    const headerRe = /"_generatedBy"\s*:\s*"([^"]+)"/;

    writeRepoFile(repo, 'scripts/gen.js', 'module.exports = () => {};\n');
    writeRepoFile(repo, 'baselines/valid.json', '{"_generatedBy":"scripts/gen.js","rows":[1]}\n');
    writeRepoFile(repo, 'baselines/not-json.txt', '{"_generatedBy":"scripts/gen.js"}\n');
    writeRepoFile(repo, 'baselines/missing-gen.json', '{"_generatedBy":"scripts/nope.js"}\n');
    writeRepoFile(
      repo,
      'baselines/late-header.json',
      `{"pad":"${'x'.repeat(320)}","_generatedBy":"scripts/gen.js"}\n`,
    );
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'chore: add baselines']);
    const commit1 = git(repo, ['rev-parse', 'HEAD']);

    git(repo, ['rm', 'scripts/gen.js']);
    git(repo, ['commit', '-m', 'chore: remove generator']);
    const commit2 = git(repo, ['rev-parse', 'HEAD']);

    expect(isGeneratedBaselineAtCommit(repo, commit1, 'baselines/valid.json', headerRe)).toBe(true);
    expect(isGeneratedBaselineAtCommit(repo, commit1, 'baselines\\valid.json', headerRe)).toBe(true);
    expect(isGeneratedBaselineAtCommit(repo, commit1, 'baselines/not-json.txt', headerRe)).toBe(false);
    expect(isGeneratedBaselineAtCommit(repo, commit1, 'baselines/missing-gen.json', headerRe)).toBe(false);
    expect(isGeneratedBaselineAtCommit(repo, commit1, 'baselines/late-header.json', headerRe)).toBe(false);
    expect(isGeneratedBaselineAtCommit(repo, commit1, 'baselines/unknown.json', headerRe)).toBe(false);
    expect(isGeneratedBaselineAtCommit(repo, commit2, 'baselines/valid.json', headerRe)).toBe(false);
  });
});

describe('evaluateMergeBatch', () => {
  test('evaluates each non-empty PR slice with commit-pinned helpers and aggregates summary check', () => {
    const { repo, baseSha } = initRepo('main');
    const headerRe = /"_generatedBy"\s*:\s*"([^"]+)"/;

    git(repo, ['checkout', '-b', 'pr-1', 'main']);
    writeRepoFile(repo, 'src/a.js', 'const a = 1;\nmodule.exports = a;\n');
    writeRepoFile(repo, 'scripts/gen.js', 'module.exports = 1;\n');
    writeRepoFile(repo, 'baselines/snap.json', '{"_generatedBy":"scripts/gen.js"}\n');
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'feat: add baseline [pr-size-ok]']);

    git(repo, ['checkout', '-b', 'pr-2', 'main']);
    git(repo, ['commit', '--allow-empty', '-m', 'chore: empty pr']);

    git(repo, ['checkout', '-b', 'merge-group', 'main']);
    git(repo, ['merge', '--no-ff', 'pr-1', '-m', 'Merge PR #1']);
    const merge1 = git(repo, ['rev-parse', 'HEAD']);
    git(repo, ['merge', '--no-ff', 'pr-2', '-m', 'Merge PR #2']);
    const merge2 = git(repo, ['rev-parse', 'HEAD']);

    git(repo, ['checkout', '-b', 'pr-3', 'merge-group']);
    writeRepoFile(repo, 'docs/guide.md', '# guide\n');
    git(repo, ['rm', 'scripts/gen.js']);
    git(repo, ['add', 'docs/guide.md']);
    git(repo, ['commit', '-m', 'docs: add guide and drop generator']);

    git(repo, ['checkout', 'merge-group']);
    git(repo, ['merge', '--no-ff', 'pr-3', '-m', 'Merge PR #3']);
    const merge3 = git(repo, ['rev-parse', 'HEAD']);

    const batchChain = resolveMergeBatchChain(repo, 'main');
    expect(batchChain).toEqual([
      { sha: merge1, base: baseSha },
      { sha: merge2, base: merge1 },
      { sha: merge3, base: merge2 },
    ]);

    const checks = [];
    const result = {
      addCheck(name, ok, meta) {
        checks.push({ name, ok, meta });
      },
    };

    const allExcludes = ['package-lock.json'];
    const thresholds = { maxFiles: 20, maxLines: 500 };
    const observedCalls = [];

    evaluateMergeBatch({
      result,
      projectRoot: repo,
      batchChain,
      allExcludes,
      thresholds,
      headerRe,
      evaluateSlice(ctx) {
        observedCalls.push({
          sliceMeta: ctx.sliceMeta,
          bypass: ctx.bypass,
          diffBaseRef: ctx.diffBaseRef,
          contentDiffArgs: ctx.contentDiffArgs,
          diff: ctx.diff,
          allExcludes: ctx.allExcludes,
          thresholds: ctx.thresholds,
          genExistsAtSlice: ctx.fileExists('scripts/gen.js'),
          snapIsGeneratedAtSlice: ctx.isGenerated('baselines/snap.json'),
        });
        if (ctx.sliceMeta.index === 1) {
          return {
            totalFiles: 2,
            totalAdded: 3,
            totalRemoved: 0,
            excludedCount: 1,
            topDirs: new Set(['src', 'scripts']),
          };
        }
        return {
          totalFiles: 2,
          totalAdded: 1,
          totalRemoved: 1,
          excludedCount: 0,
          topDirs: new Set(['docs', 'scripts']),
        };
      },
    });

    expect(observedCalls).toHaveLength(2);
    expect(observedCalls[0]).toMatchObject({
      sliceMeta: { index: 1, total: 3, sha: merge1, base: baseSha },
      bypass: true,
      diffBaseRef: baseSha,
      contentDiffArgs: sliceContentDiffArgs(baseSha, merge1),
      allExcludes,
      thresholds,
      genExistsAtSlice: true,
      snapIsGeneratedAtSlice: true,
    });
    expect(observedCalls[0].diff).toContain('src/a.js');

    expect(observedCalls[1]).toMatchObject({
      sliceMeta: { index: 3, total: 3, sha: merge3, base: merge2 },
      bypass: false,
      diffBaseRef: merge2,
      contentDiffArgs: sliceContentDiffArgs(merge2, merge3),
      allExcludes,
      thresholds,
      genExistsAtSlice: false,
      snapIsGeneratedAtSlice: false,
    });
    expect(observedCalls[1].diff).toContain('docs/guide.md');

    expect(checks).toEqual([
      {
        name: 'pr-size:summary',
        ok: true,
        meta: {
          severity: 'info',
          message: 'merge_group batch (3 PRs checked individually): 4 file(s), +4/-1 line(s) counted; 1 excluded file(s) (lockfiles/build/snap)',
          files: 4,
          added: 4,
          removed: 1,
          excluded: 1,
          topLevelDirs: ['docs', 'scripts', 'src'],
          mergeGroupBatch: 3,
          prsChecked: 3,
        },
      },
    ]);
  });
});
