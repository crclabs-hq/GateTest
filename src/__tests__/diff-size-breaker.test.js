import { describe, expect, test, mock, spyOn } from 'bun:test';
import diffSizeBreaker from '../core/diff-size-breaker.js';

const {
  DEFAULT_MAX_DIFF_FILES,
  MAX_TRAVERSAL_ENTRIES,
  MAX_COMMITS_TRAVERSED,
  MAX_FILE_PATH_LEN,
  REASON_EXCEEDS_LIMIT,
  REASON_FILE_LIST_UNAVAILABLE,
  normalizeDiffFileCount,
  resolveMaxDiffFiles,
  extractDiffFileCount,
  extractJobDiffFileCount,
  evaluateDiffSizeBreaker,
  applyDiffFilesMetadata,
  buildNotCheckedResult,
  holdJobForDiffSize,
} = diffSizeBreaker;

describe('diff-size-breaker constants', () => {
  test('exports expected bounds and reason codes', () => {
    expect(DEFAULT_MAX_DIFF_FILES).toBe(20);
    expect(MAX_TRAVERSAL_ENTRIES).toBe(5000);
    expect(MAX_COMMITS_TRAVERSED).toBe(500);
    expect(MAX_FILE_PATH_LEN).toBe(4096);
    expect(REASON_EXCEEDS_LIMIT).toBe('diff_size_exceeds_limit');
    expect(REASON_FILE_LIST_UNAVAILABLE).toBe('diff_file_list_unavailable');
  });
});

describe('normalizeDiffFileCount', () => {
  test('accepts non-negative safe integers', () => {
    expect(normalizeDiffFileCount(0)).toBe(0);
    expect(normalizeDiffFileCount(1)).toBe(1);
    expect(normalizeDiffFileCount(20)).toBe(20);
    expect(normalizeDiffFileCount(Number.MAX_SAFE_INTEGER)).toBe(Number.MAX_SAFE_INTEGER);
  });

  test('rejects negative, fractional, non-finite, unsafe, and non-numeric values', () => {
    const invalidValues = [
      -1,
      -100,
      1.5,
      0.1,
      NaN,
      Infinity,
      -Infinity,
      Number.MAX_SAFE_INTEGER + 1,
      '5',
      null,
      undefined,
      true,
      {},
      [],
    ];
    for (const val of invalidValues) {
      expect(normalizeDiffFileCount(val)).toBeNull();
    }
  });
});

describe('resolveMaxDiffFiles', () => {
  test('returns positive safe integers as-is', () => {
    expect(resolveMaxDiffFiles(1)).toBe(1);
    expect(resolveMaxDiffFiles(50)).toBe(50);
    expect(resolveMaxDiffFiles(Number.MAX_SAFE_INTEGER)).toBe(Number.MAX_SAFE_INTEGER);
  });

  test('falls back to DEFAULT_MAX_DIFF_FILES for zero or invalid inputs', () => {
    const invalidValues = [
      0,
      -5,
      2.5,
      NaN,
      Infinity,
      -Infinity,
      Number.MAX_SAFE_INTEGER + 1,
      '20',
      null,
      undefined,
      {},
    ];
    for (const val of invalidValues) {
      expect(resolveMaxDiffFiles(val)).toBe(DEFAULT_MAX_DIFF_FILES);
    }
  });
});

describe('extractDiffFileCount', () => {
  test('returns null count for non-object or empty payloads', () => {
    for (const payload of [null, undefined, 'push', 42, ['a.js'], {}]) {
      expect(extractDiffFileCount(payload)).toEqual({ diffFileCount: null, source: null });
    }
  });

  test('extracts and deduplicates file entries from payload.files', () => {
    const payload = {
      files: [
        ' src/a.js ',
        { filename: 'src/a.js' },
        { filename: 'src/b.js', path: 'src/ignored.js' },
        { path: 'src/c.js' },
        { path: '  src/c.js  ' },
      ],
    };
    expect(extractDiffFileCount(payload)).toEqual({ diffFileCount: 3, source: 'files' });
  });

  test('handles empty files array as explicit zero without falling through', () => {
    const payload = {
      files: [],
      commits: [{ added: ['a.js'] }],
      diff_files: 12,
    };
    expect(extractDiffFileCount(payload)).toEqual({ diffFileCount: 0, source: 'files' });
  });

  test('filters invalid file paths and enforces MAX_FILE_PATH_LEN boundary', () => {
    const exactLimitPath = 'a'.repeat(MAX_FILE_PATH_LEN);
    const overLimitPath = 'b'.repeat(MAX_FILE_PATH_LEN + 1);
    const payload = {
      files: [
        '',
        '   ',
        null,
        123,
        ['nested.js'],
        { unrelated: 'x.js' },
        overLimitPath,
        exactLimitPath,
      ],
    };
    expect(extractDiffFileCount(payload)).toEqual({ diffFileCount: 1, source: 'files' });
  });

  test('falls through when files array contains only invalid entries', () => {
    const payload = {
      files: ['', '   ', null, { unrelated: true }],
      diff_files: 7,
    };
    expect(extractDiffFileCount(payload)).toEqual({ diffFileCount: 7, source: 'diff_files' });
  });

  test('truncates payload.files traversal at opts.maxEntries', () => {
    const exact = extractDiffFileCount({ files: ['a.js', 'b.js'] }, { maxEntries: 2 });
    expect(exact).toEqual({ diffFileCount: 2, source: 'files' });
    expect(exact.truncated).toBeUndefined();

    const truncated = extractDiffFileCount({ files: ['a.js', 'b.js', 'c.js'] }, { maxEntries: 2 });
    expect(truncated).toEqual({ diffFileCount: 2, source: 'files', truncated: true });
  });

  test('extracts and deduplicates across added, modified, and removed in payload.commits', () => {
    const payload = {
      commits: [
        null,
        'not-an-object',
        ['array-commit'],
        {
          added: ['src/a.js', ' src/b.js '],
          modified: ['src/a.js'],
          removed: ['src/c.js'],
        },
        {
          modified: ['src/b.js', { path: 'src/d.js' }],
          removed: [{ filename: 'src/c.js' }],
        },
      ],
    };
    expect(extractDiffFileCount(payload)).toEqual({ diffFileCount: 4, source: 'commits' });
  });

  test('returns zero for commits with empty file lists', () => {
    const payload = {
      commits: [{ added: [], modified: [], removed: [] }],
      diff_files: 5,
    };
    expect(extractDiffFileCount(payload)).toEqual({ diffFileCount: 0, source: 'commits' });
  });

  test('falls through when commits do not include any file list arrays', () => {
    const payload = {
      commits: [{ id: 'abc123', message: 'chore: update' }],
      changedFiles: 9,
    };
    expect(extractDiffFileCount(payload)).toEqual({ diffFileCount: 9, source: 'changedFiles' });
  });

  test('enforces maxCommits and maxEntries bounds when traversing commits', () => {
    const manyCommits = {
      commits: [
        { added: ['a.js'] },
        { added: ['b.js'] },
        { added: ['c.js'] },
      ],
    };
    expect(extractDiffFileCount(manyCommits, { maxCommits: 2 })).toEqual({
      diffFileCount: 2,
      source: 'commits',
      truncated: true,
    });

    const manyEntries = {
      commits: [
        { added: ['a.js', 'b.js'], modified: ['c.js'] },
      ],
    };
    expect(extractDiffFileCount(manyEntries, { maxEntries: 2 })).toEqual({
      diffFileCount: 2,
      source: 'commits',
      truncated: true,
    });

    const exactEntries = {
      commits: [{ added: ['a.js', 'b.js'] }],
    };
    const exactResult = extractDiffFileCount(exactEntries, { maxEntries: 2 });
    expect(exactResult).toEqual({ diffFileCount: 2, source: 'commits' });
    expect(exactResult.truncated).toBeUndefined();
  });

  test('respects source precedence: files > commits > explicit count keys', () => {
    expect(
      extractDiffFileCount({
        files: ['a.js'],
        commits: [{ added: ['b.js', 'c.js'] }],
        diff_files: 10,
      })
    ).toEqual({ diffFileCount: 1, source: 'files' });

    expect(
      extractDiffFileCount({
        commits: [{ added: ['b.js', 'c.js'] }],
        diff_files: 10,
      })
    ).toEqual({ diffFileCount: 2, source: 'commits' });
  });

  test('checks explicit count keys in canonical order and skips invalid values', () => {
    expect(
      extractDiffFileCount({ diff_files: 3, changed_files: 5, diffFiles: 7, changedFiles: 9 })
    ).toEqual({ diffFileCount: 3, source: 'diff_files' });

    expect(
      extractDiffFileCount({ diff_files: -1, changed_files: 'invalid', diffFiles: 4, changedFiles: 8 })
    ).toEqual({ diffFileCount: 4, source: 'diffFiles' });

    expect(extractDiffFileCount({ changedFiles: 0 })).toEqual({
      diffFileCount: 0,
      source: 'changedFiles',
    });
  });
});

describe('extractJobDiffFileCount', () => {
  test('prefers diff info directly on job over metadata', () => {
    const job = {
      id: 'job-1',
      diffFiles: 4,
      metadata: { diffFiles: 25 },
    };
    expect(extractJobDiffFileCount(job, { diffFiles: 30 })).toEqual({
      diffFileCount: 4,
      source: 'diffFiles',
    });
  });

  test('extracts from explicit metadata object or JSON string when job has no diff info', () => {
    const job = { id: 'job-2' };
    expect(extractJobDiffFileCount(job, { files: ['a.js', 'b.js'] })).toEqual({
      diffFileCount: 2,
      source: 'files',
    });
    expect(extractJobDiffFileCount(job, JSON.stringify({ changed_files: 11 }))).toEqual({
      diffFileCount: 11,
      source: 'changed_files',
    });
  });

  test('falls back to job.metadata when explicit metadata argument is omitted', () => {
    expect(extractJobDiffFileCount({ id: 'job-3', metadata: { diffFiles: 6 } })).toEqual({
      diffFileCount: 6,
      source: 'diffFiles',
    });
    expect(
      extractJobDiffFileCount({ id: 'job-4', metadata: JSON.stringify({ commits: [{ added: ['x.js'] }] }) })
    ).toEqual({
      diffFileCount: 1,
      source: 'commits',
    });
  });

  test('does not fall back to job.metadata when explicit metadata is null, and handles malformed JSON', () => {
    expect(extractJobDiffFileCount({ id: 'job-5', metadata: { diffFiles: 9 } }, null)).toEqual({
      diffFileCount: null,
      source: null,
    });
    expect(extractJobDiffFileCount({ id: 'job-6' }, '{bad-json')).toEqual({
      diffFileCount: null,
      source: null,
    });
    expect(extractJobDiffFileCount({ id: 'job-7', metadata: '   ' })).toEqual({
      diffFileCount: null,
      source: null,
    });
  });
});

describe('evaluateDiffSizeBreaker', () => {
  test('returns UNKNOWN when diffFileCount is missing or invalid', () => {
    expect(evaluateDiffSizeBreaker(null)).toEqual({
      held: false,
      status: 'UNKNOWN',
      reason: REASON_FILE_LIST_UNAVAILABLE,
      detail: 'Push payload did not include a changed-file list or valid diff file count.',
      diffFileCount: null,
      maxDiffFiles: DEFAULT_MAX_DIFF_FILES,
    });

    expect(evaluateDiffSizeBreaker(-3, { maxDiffFiles: 10 })).toEqual({
      held: false,
      status: 'UNKNOWN',
      reason: REASON_FILE_LIST_UNAVAILABLE,
      detail: 'Push payload did not include a changed-file list or valid diff file count.',
      diffFileCount: null,
      maxDiffFiles: 10,
    });
  });

  test('allows diffs at or below maxDiffFiles and holds diffs strictly above maxDiffFiles', () => {
    expect(evaluateDiffSizeBreaker(0)).toEqual({
      held: false,
      status: 'ALLOWED',
      diffFileCount: 0,
      maxDiffFiles: 20,
    });

    expect(evaluateDiffSizeBreaker(20)).toEqual({
      held: false,
      status: 'ALLOWED',
      diffFileCount: 20,
      maxDiffFiles: 20,
    });

    expect(evaluateDiffSizeBreaker(21)).toEqual({
      held: true,
      status: 'NOT CHECKED',
      reason: REASON_EXCEEDS_LIMIT,
      detail: 'Push touches 21 files, exceeding the Continuous-tier MAX_DIFF_FILES limit of 20.',
      diffFileCount: 21,
      maxDiffFiles: 20,
    });
  });

  test('respects custom maxDiffFiles and falls back to default when option is invalid', () => {
    expect(evaluateDiffSizeBreaker(5, { maxDiffFiles: 5 })).toEqual({
      held: false,
      status: 'ALLOWED',
      diffFileCount: 5,
      maxDiffFiles: 5,
    });

    expect(evaluateDiffSizeBreaker(6, { maxDiffFiles: 5 })).toEqual({
      held: true,
      status: 'NOT CHECKED',
      reason: REASON_EXCEEDS_LIMIT,
      detail: 'Push touches 6 files, exceeding the Continuous-tier MAX_DIFF_FILES limit of 5.',
      diffFileCount: 6,
      maxDiffFiles: 5,
    });

    expect(evaluateDiffSizeBreaker(20, { maxDiffFiles: 0 })).toEqual({
      held: false,
      status: 'ALLOWED',
      diffFileCount: 20,
      maxDiffFiles: DEFAULT_MAX_DIFF_FILES,
    });
  });
});

describe('applyDiffFilesMetadata', () => {
  test('returns a shallow copy with diffFiles when count is valid without mutating input', () => {
    const original = { repo: 'acme/app', branch: 'main' };
    const updated = applyDiffFilesMetadata(original, 14);
    expect(updated).toEqual({ repo: 'acme/app', branch: 'main', diffFiles: 14 });
    expect(original).toEqual({ repo: 'acme/app', branch: 'main' });
    expect(applyDiffFilesMetadata(null, 0)).toEqual({ diffFiles: 0 });
    expect(applyDiffFilesMetadata(undefined, 3)).toEqual({ diffFiles: 3 });
  });

  test('returns metaObj unchanged when diffFiles is invalid', () => {
    const original = { repo: 'acme/app' };
    expect(applyDiffFilesMetadata(original, null)).toBe(original);
    expect(applyDiffFilesMetadata(original, -1)).toBe(original);
    expect(applyDiffFilesMetadata(original, '10')).toBe(original);
    expect(applyDiffFilesMetadata(null, undefined)).toBeNull();
  });
});

describe('buildNotCheckedResult', () => {
  test('builds canonical notChecked payload and ignores non-object detail', () => {
    expect(buildNotCheckedResult(REASON_EXCEEDS_LIMIT)).toEqual({
      notChecked: true,
      reason: REASON_EXCEEDS_LIMIT,
      findings: [],
    });
    expect(buildNotCheckedResult(REASON_EXCEEDS_LIMIT, null)).toEqual({
      notChecked: true,
      reason: REASON_EXCEEDS_LIMIT,
      findings: [],
    });
    expect(buildNotCheckedResult(REASON_EXCEEDS_LIMIT, ['ignored'])).toEqual({
      notChecked: true,
      reason: REASON_EXCEEDS_LIMIT,
      findings: [],
    });
    expect(buildNotCheckedResult(REASON_EXCEEDS_LIMIT, 'ignored')).toEqual({
      notChecked: true,
      reason: REASON_EXCEEDS_LIMIT,
      findings: [],
    });
  });

  test('merges detail properties without allowing overrides of canonical fields', () => {
    const result = buildNotCheckedResult(REASON_EXCEEDS_LIMIT, {
      held: true,
      diffFileCount: 25,
      notChecked: false,
      reason: 'other_reason',
      findings: [{ id: 'fake' }],
    });
    expect(result).toEqual({
      held: true,
      diffFileCount: 25,
      notChecked: true,
      reason: REASON_EXCEEDS_LIMIT,
      findings: [],
    });
  });
});

describe('holdJobForDiffSize', () => {
  test('returns null without marking queueStore when diff is ALLOWED or UNKNOWN', async () => {
    const markNotChecked = mock(async () => ({ updated: true }));
    const claimOf = mock(() => 'claim-1');
    const isStale = mock(() => false);
    const staleTickResult = mock(() => ({ stale: true }));

    const allowed = await holdJobForDiffSize({
      job: { id: 'job-allowed', diffFiles: 20 },
      rowMeta: null,
      maxDiffFiles: 20,
      queueStore: { markNotChecked },
      sql: 'sql-client',
      claimOf,
      isStale,
      staleTickResult,
      reclaimed: 0,
    });
    expect(allowed).toBeNull();

    const unknown = await holdJobForDiffSize({
      job: { id: 'job-unknown' },
      rowMeta: undefined,
      maxDiffFiles: 20,
      queueStore: { markNotChecked },
      sql: 'sql-client',
      claimOf,
      isStale,
      staleTickResult,
      reclaimed: 0,
    });
    expect(unknown).toBeNull();
    expect(markNotChecked).not.toHaveBeenCalled();
    expect(claimOf).not.toHaveBeenCalled();
    expect(isStale).not.toHaveBeenCalled();
  });

  test('holds job exceeding maxDiffFiles and calls queueStore.markNotChecked with detail', async () => {
    const markNotChecked = mock(async () => ({ ok: true }));
    const claimOf = mock((job) => `claim-${job.id}`);
    const isStale = mock(() => false);
    const staleTickResult = mock(() => ({ stale: true }));
    const sql = { tag: 'db' };

    const result = await holdJobForDiffSize({
      job: { id: 'job-over' },
      rowMeta: JSON.stringify({ diffFiles: 25 }),
      maxDiffFiles: 20,
      queueStore: { markNotChecked },
      sql,
      claimOf,
      isStale,
      staleTickResult,
      reclaimed: 2,
    });

    expect(markNotChecked).toHaveBeenCalledTimes(1);
    expect(markNotChecked).toHaveBeenCalledWith(
      'job-over',
      REASON_EXCEEDS_LIMIT,
      sql,
      {
        claim: 'claim-job-over',
        detail: {
          held: true,
          status: 'NOT CHECKED',
          detail: 'Push touches 25 files, exceeding the Continuous-tier MAX_DIFF_FILES limit of 20.',
          diffFileCount: 25,
          maxDiffFiles: 20,
          source: 'diffFiles',
        },
      }
    );
    expect(staleTickResult).not.toHaveBeenCalled();
    expect(result).toEqual({
      ok: true,
      jobId: 'job-over',
      held: true,
      notChecked: true,
      status: 'NOT CHECKED',
      reason: REASON_EXCEEDS_LIMIT,
      detail: 'Push touches 25 files, exceeding the Continuous-tier MAX_DIFF_FILES limit of 20.',
      diffFileCount: 25,
      maxDiffFiles: 20,
      reclaimed: 2,
    });
  });

  test('returns staleTickResult when markNotChecked reports a stale claim', async () => {
    const stalePayload = { ok: false, stale: true, jobId: 'job-stale' };
    const markNotChecked = mock(async () => ({ stale: true }));
    const claimOf = mock(() => 'claim-stale');
    const isStale = mock((res) => Boolean(res && res.stale));
    const staleTickResult = mock(() => stalePayload);
    const job = { id: 'job-stale', diff_files: 30 };

    const result = await holdJobForDiffSize({
      job,
      rowMeta: null,
      maxDiffFiles: 20,
      queueStore: { markNotChecked },
      sql: null,
      claimOf,
      isStale,
      staleTickResult,
      reclaimed: 1,
    });

    expect(isStale).toHaveBeenCalledTimes(1);
    expect(staleTickResult).toHaveBeenCalledWith(job, 1);
    expect(result).toEqual(stalePayload);
  });

  test('returns held result cleanly when queueStore.markNotChecked is absent', async () => {
    const isStale = mock(() => false);
    const result = await holdJobForDiffSize({
      job: { id: 'job-no-store-fn', files: ['a.js', 'b.js', 'c.js'] },
      rowMeta: null,
      maxDiffFiles: 2,
      queueStore: {},
      sql: null,
      claimOf: () => 'claim',
      isStale,
      staleTickResult: () => ({ stale: true }),
      reclaimed: 0,
    });

    expect(isStale).not.toHaveBeenCalled();
    expect(result).toEqual({
      ok: true,
      jobId: 'job-no-store-fn',
      held: true,
      notChecked: true,
      status: 'NOT CHECKED',
      reason: REASON_EXCEEDS_LIMIT,
      detail: 'Push touches 3 files, exceeding the Continuous-tier MAX_DIFF_FILES limit of 2.',
      diffFileCount: 3,
      maxDiffFiles: 2,
      reclaimed: 0,
    });
  });

  test('logs error and still returns held result when markNotChecked rejects', async () => {
    const errSpy = spyOn(console, 'error').mockImplementation(() => {});
    try {
      const markNotChecked = mock(async () => {
        throw new Error('db connection lost');
      });

      const result = await holdJobForDiffSize({
        job: { id: 'job-err', diffFiles: 22 },
        rowMeta: null,
        maxDiffFiles: 20,
        queueStore: { markNotChecked },
        sql: null,
        claimOf: () => 'claim-err',
        isStale: () => false,
        staleTickResult: () => ({ stale: true }),
        reclaimed: 3,
      });

      expect(errSpy).toHaveBeenCalledTimes(1);
      expect(errSpy).toHaveBeenCalledWith(
        '[scan-worker] markNotChecked (diff-size breaker) failed:',
        'db connection lost'
      );
      expect(result).toEqual({
        ok: true,
        jobId: 'job-err',
        held: true,
        notChecked: true,
        status: 'NOT CHECKED',
        reason: REASON_EXCEEDS_LIMIT,
        detail: 'Push touches 22 files, exceeding the Continuous-tier MAX_DIFF_FILES limit of 20.',
        diffFileCount: 22,
        maxDiffFiles: 20,
        reclaimed: 3,
      });
    } finally {
      errSpy.mockRestore();
    }
  });
});
