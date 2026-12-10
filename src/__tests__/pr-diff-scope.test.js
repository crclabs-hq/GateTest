'use strict';

const { describe, it, expect, beforeAll, afterAll } = require('bun:test');
const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  resolvePrDiffScope,
  resolvePrDiffFromGit,
  filterFindingsToPrScope,
  partitionDiffOnlyFindings,
  evaluateDiffOnlyGate,
  diffOnlyBlockingEnabled,
  DIFF_ONLY_OPT_OUT_ENV,
  parsePatchAddedLines,
  normalizeRepoPath,
  COMPARE_API_FILE_CAP,
  parseCompareApiResponse,
  selectCompareBase,
  applyComparePrDiffScope,
  summarizePrDiffScope,
} = require('../core/pr-diff-scope');

const scoped = (files, addedLinesByFile = {}) => ({ status: 'scoped', files, addedLinesByFile });

describe('normalizeRepoPath', () => {
  it('normalizes separators, whitespace and leading prefixes', () => {
    expect(normalizeRepoPath('  .\\src\\a.js ')).toBe('src/a.js');
    expect(normalizeRepoPath('././src/a.js')).toBe('src/a.js');
    expect(normalizeRepoPath('//src/a.js')).toBe('src/a.js');
  });

  it('returns an empty string for non-strings', () => {
    expect(normalizeRepoPath(null)).toBe('');
    expect(normalizeRepoPath(42)).toBe('');
  });
});

describe('parsePatchAddedLines', () => {
  it('numbers added lines across hunks, skipping removals and markers', () => {
    const patch = [
      '@@ -1,3 +1,3 @@',
      ' keep',
      '-old',
      '+new',
      '\\ No newline at end of file',
      ' tail',
      '@@ -10 +20,2 @@',
      '+x',
      '+y',
    ].join('\n');
    expect(parsePatchAddedLines(patch)).toEqual([2, 20, 21]);
  });

  it('returns [] for missing input or text without a hunk', () => {
    expect(parsePatchAddedLines(undefined)).toEqual([]);
    expect(parsePatchAddedLines('+not in a hunk')).toEqual([]);
  });
});

describe('resolvePrDiffScope', () => {
  it('prefers compare API files and reports excluded main files', () => {
    const result = resolvePrDiffScope({
      compareApiFiles: ['./b.js', { filename: 'a.js', patch: '@@ -0,0 +1 @@\n+x' }, 'b.js', null],
      mergeBaseDiffFiles: ['ignored.js'],
      twoDotDiffFiles: ['a.js', 'main-only.js'],
    });
    expect(result.status).toBe('scoped');
    expect(result.source).toBe('compare_api');
    expect(result.files).toEqual(['a.js', 'b.js']);
    expect(result.addedLinesByFile).toEqual({ 'a.js': [1] });
    expect(result.excludedMainFiles).toEqual(['main-only.js']);
  });

  it('falls back to merge-base files and drops lines for out-of-scope files', () => {
    const result = resolvePrDiffScope({
      mergeBaseDiffFiles: ['a.js'],
      addedLinesByFile: { 'a.js': [3, 1, 3, 0, -1], 'other.js': [1] },
    });
    expect(result.source).toBe('three_dot_merge_base');
    expect(result.addedLinesByFile).toEqual({ 'a.js': [1, 3] });
  });

  it('refuses a two-dot-only fallback', () => {
    const result = resolvePrDiffScope({ twoDotDiffFiles: ['a.js'] });
    expect(result.status).toBe('not_checked');
    expect(result.files).toEqual([]);
    expect(result.reason).toContain('refusing two-dot');
  });

  it('keeps a supplied reason and tolerates null input', () => {
    expect(resolvePrDiffScope({ reason: '  API down ' }).reason).toBe('API down');
    expect(resolvePrDiffScope(null).status).toBe('not_checked');
  });
});

describe('filterFindingsToPrScope', () => {
  it('splits findings by file across supported path fields', () => {
    const findings = [{ file: './a.js' }, { location: { file: 'a.js' } }, { path: 'b.js' }, {}];
    const result = filterFindingsToPrScope(findings, scoped(['a.js']));
    expect(result.inScope).toEqual([findings[0], findings[1]]);
    expect(result.outOfScope).toEqual([findings[2], findings[3]]);
  });

  it('reports not_checked when there is no scope', () => {
    const result = filterFindingsToPrScope([{ file: 'a.js' }], null);
    expect(result.scopeStatus).toBe('not_checked');
    expect(result.inScope).toEqual([]);
    expect(result.outOfScope).toHaveLength(1);
  });
});

describe('diff-only blocking', () => {
  it('is enabled by default and honours opt-outs', () => {
    expect(diffOnlyBlockingEnabled({ env: {} })).toBe(true);
    expect(diffOnlyBlockingEnabled({ env: {}, blockOnAll: true })).toBe(false);
    for (const value of ['1', 'TRUE', ' yes ', 'on']) {
      expect(diffOnlyBlockingEnabled({ env: { [DIFF_ONLY_OPT_OUT_ENV]: value } })).toBe(false);
    }
    expect(diffOnlyBlockingEnabled({ env: { [DIFF_ONLY_OPT_OUT_ENV]: '0' } })).toBe(true);
  });

  it('separates introduced findings from the legacy backlog', () => {
    const findings = [
      { file: 'a.js', line: 2 },
      { file: 'a.js', line: 9 },
      { file: 'a.js' },
      { file: 'old.js', line: 2 },
      { location: { file: 'a.js', line: 2 } },
    ];
    const result = partitionDiffOnlyFindings(findings, scoped(['a.js'], { 'a.js': [2] }), { env: {} });
    expect(result.mode).toBe('diff-only');
    expect(result.blocking).toEqual([findings[0], findings[2], findings[4]]);
    expect(result.legacyBacklog).toEqual([findings[1], findings[3]]);
    expect(result.legacyBacklogCount).toBe(2);
  });

  it('blocks everything with a note when scope is unresolved', () => {
    const result = partitionDiffOnlyFindings([{ file: 'a.js' }], { status: 'not_checked', reason: 'no base' }, { env: {} });
    expect(result.mode).toBe('block-all');
    expect(result.scopeStatus).toBe('not_checked');
    expect(result.blocking).toHaveLength(1);
    expect(result.note).toContain('no base');
  });

  it('blocks everything when opted out', () => {
    const result = partitionDiffOnlyFindings([{ file: 'old.js' }], scoped([]), { env: {}, blockOnAll: true });
    expect(result.scopeStatus).toBe('disabled');
    expect(result.blocking).toHaveLength(1);
  });

  it('passes the gate when only legacy errors and new warnings exist', () => {
    const result = evaluateDiffOnlyGate(
      [{ file: 'old.js', severity: 'error' }, { file: 'a.js', severity: 'warning' }],
      scoped(['a.js']),
      { env: {} },
    );
    expect(result.gate).toBe('PASSED');
    expect(result.blockingCount).toBe(0);
    expect(result.legacyBacklogCount).toBe(1);
  });

  it('blocks on introduced errors, including those without a severity', () => {
    const result = evaluateDiffOnlyGate(
      [{ file: 'a.js', severity: 'error' }, { file: 'a.js' }],
      scoped(['a.js']),
      { env: {} },
    );
    expect(result.gate).toBe('BLOCKED');
    expect(result.blockingCount).toBe(2);
  });
});

describe('parseCompareApiResponse', () => {
  it('rejects malformed or truncated payloads', () => {
    const bad = [
      null,
      [],
      {},
      { files: [], truncated: true },
      { files: [''] },
      { files: [null] },
      { files: [{ status: 'modified' }] },
    ];
    for (const payload of bad) expect(parseCompareApiResponse(payload).ok).toBe(false);
  });

  it('rejects a capped file list unless marked complete', () => {
    const files = Array.from({ length: COMPARE_API_FILE_CAP }, (_, i) => `f${i}.js`);
    expect(parseCompareApiResponse({ files }).ok).toBe(false);
    expect(parseCompareApiResponse({ files, complete: true }).ok).toBe(true);
  });

  it('tracks removed and renamed paths and normalizes the merge base', () => {
    const result = parseCompareApiResponse({
      status: 'ahead',
      merge_base_commit: { sha: 'A'.repeat(40) },
      files: [
        { filename: 'gone.js', status: 'removed' },
        { filename: 'new.js', previous_filename: 'old.js', status: 'renamed' },
      ],
    });
    expect(result.ok).toBe(true);
    expect(result.compareApiFiles).toEqual([{ filename: 'new.js' }]);
    expect(result.deletedFiles).toEqual(['gone.js', 'old.js']);
    expect(result.mergeBaseSha).toBe('a'.repeat(40));
    expect(result.status).toBe('ahead');
  });
});

describe('selectCompareBase', () => {
  it('uses the default branch for an unchanged push-before base', () => {
    const sha = 'b'.repeat(40);
    expect(selectCompareBase({ baseRef: sha, origBaseRef: sha, baseSource: 'push-before', defaultBranch: 'main' })).toBe('main');
  });

  it('otherwise keeps a safe base ref and rejects unsafe ones', () => {
    expect(selectCompareBase({ baseRef: 'develop', defaultBranch: 'main' })).toBe('develop');
    expect(selectCompareBase({ baseRef: '--upload-pack=evil' })).toBeNull();
    expect(selectCompareBase()).toBeNull();
  });
});

describe('applyComparePrDiffScope', () => {
  it('is not applied without compare files', () => {
    const result = applyComparePrDiffScope({ reason: 'offline' });
    expect(result.applied).toBe(false);
    expect(result.prScope.reason).toBe('offline');
  });

  it('chooses patch lines, two-dot lines, or all', () => {
    const twoDotLines = new Set([7]);
    const result = applyComparePrDiffScope({
      compareApiFiles: [{ filename: 'patch.js', addedLines: [2] }, 'two.js', 'all.js'],
      twoDotChanged: new Map([['patch.js', new Set([2, 99])], ['two.js', twoDotLines]]),
      readable: [{ path: 'patch.js' }, { path: 'two.js' }, { path: 'all.js' }],
      headTreePaths: ['patch.js', 'two.js', 'all.js'],
    });
    expect(result.applied).toBe(true);
    expect(result.changedAll.get('patch.js')).toEqual(new Set([2]));
    expect(result.changedAll.get('two.js')).toBe(twoDotLines);
    expect(result.changedAll.get('all.js')).toBe('all');
  });

  it('prefers two-dot lines when the merge base equals the base', () => {
    const lines = new Set([5]);
    const result = applyComparePrDiffScope({
      compareApiFiles: [{ filename: 'a.js', addedLines: [2] }],
      twoDotChanged: new Map([['a.js', lines]]),
      readable: [{ path: 'a.js' }],
      headTreePaths: ['a.js'],
      baseSha: 'c'.repeat(40),
      mergeBaseSha: 'C'.repeat(40),
    });
    expect(result.changedAll.get('a.js')).toBe(lines);
  });

  it('classifies deleted, unreadable and intentionally skipped files', () => {
    const files = ['gone.js', 'broken.js', 'empty.js', 'image.png', 'filtered.txt'];
    const result = applyComparePrDiffScope({
      compareApiFiles: files,
      compareDeletedFiles: ['removed.js'],
      headTreePaths: files.slice(1),
      unreadWhy: {
        filter: (p) => p !== 'filtered.txt',
        empty: new Set(['empty.js']),
        skipped: new Map([['image.png', 'binary']]),
      },
    });
    expect(result.deletedFiles).toEqual(['gone.js', 'removed.js']);
    expect(result.unreadableChanged).toEqual(['broken.js']);
    expect(result.changedAll.size).toBe(0);
  });

  it('does not assume deletion when the head tree is incomplete', () => {
    const result = applyComparePrDiffScope({ compareApiFiles: ['a.js'], headTreeIncomplete: true });
    expect(result.deletedFiles).toEqual([]);
    expect(result.unreadableChanged).toEqual(['a.js']);
  });
});

describe('summarizePrDiffScope', () => {
  it('summarizes scoped, unresolved and missing scopes', () => {
    const ok = resolvePrDiffScope({ mergeBaseDiffFiles: ['a.js'], twoDotDiffFiles: ['b.js'] });
    expect(summarizePrDiffScope(ok)).toEqual({
      status: 'scoped', source: 'three_dot_merge_base', excludedMainFiles: 1, mergeBaseSha: null,
    });
    expect(summarizePrDiffScope(resolvePrDiffScope({ reason: 'offline' }))).toEqual({
      status: 'not_checked', source: 'unavailable', reason: 'offline',
    });
    expect(summarizePrDiffScope(null)).toBeNull();
  });
});

describe('resolvePrDiffFromGit', () => {
  let repoDir;

  const git = (...args) => {
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));
    return execFileSync('git', [
      '-c', 'user.name=Test', '-c', 'user.email=test@example.com',
      '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null',
      ...args,
    ], { cwd: repoDir, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  };

  const commit = (file, content) => {
    fs.writeFileSync(path.join(repoDir, file), content);
    git('add', file);
    git('commit', '-m', `update ${file}`);
  };

  beforeAll(() => {
    repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-diff-scope-'));
    git('init');
    git('symbolic-ref', 'HEAD', 'refs/heads/main');
    commit('a.js', 'one\n');
    git('checkout', '-b', 'feature');
    commit('a.js', 'one\ntwo\n');
    git('checkout', 'main');
    commit('main-only.js', 'main\n');
    git('checkout', 'feature');
    git('merge', '--no-ff', '--no-edit', 'main');
  });

  afterAll(() => {
    if (repoDir) fs.rmSync(repoDir, { recursive: true, force: true });
  });

  it('excludes changes brought in by merging main', () => {
    const result = resolvePrDiffFromGit({ repoDir, baseRef: 'main', headRef: 'feature' });
    expect(result.status).toBe('scoped');
    expect(result.source).toBe('three_dot_merge_base');
    expect(result.files).toEqual(['a.js']);
    expect(result.addedLinesByFile).toEqual({ 'a.js': [2] });
    expect(result.excludedMainFiles).toEqual(['main-only.js']);
    expect(result.mergeBaseSha).toBe(result.baseSha);
  });

  it('reports not_checked for missing, unsafe or unknown inputs', () => {
    expect(resolvePrDiffFromGit().status).toBe('not_checked');
    expect(resolvePrDiffFromGit({ repoDir, baseRef: '--output=x' }).status).toBe('not_checked');
    expect(resolvePrDiffFromGit({ repoDir, baseRef: 'no-such-branch' }).status).toBe('not_checked');
  });
});
