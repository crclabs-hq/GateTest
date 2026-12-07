import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { linesFor, main, alreadySaid } from '../trainer-not-checked.js';

let tmpDir;

function writeTmp(filename, content) {
  const filePath = path.join(tmpDir, filename);
  fs.writeFileSync(filePath, content, 'utf8');
  return filePath;
}

function runMain(argv, existingPath) {
  let stdout = '';
  let stderr = '';
  const origStdoutWrite = process.stdout.write;
  const origStderrWrite = process.stderr.write;

  process.stdout.write = (chunk) => {
    stdout += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
    return true;
  };
  process.stderr.write = (chunk) => {
    stderr += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
    return true;
  };

  try {
    const code = existingPath === undefined ? main(argv) : main(argv, existingPath);
    return { code, stdout, stderr };
  } finally {
    process.stdout.write = origStdoutWrite;
    process.stderr.write = origStderrWrite;
  }
}

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trainer-not-checked-test-'));
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('linesFor', () => {
  test('reports missing file as trainer not run to completion', () => {
    const missing = path.join(tmpDir, 'does-not-exist.json');
    expect(linesFor('pattern-miner', missing)).toEqual([
      'pattern-miner: no report was written, so it did not run to completion',
    ]);
  });

  test('reports invalid JSON file as unknown check status', () => {
    const badJson = writeTmp('bad.json', '{not valid json');
    expect(linesFor('hacker-news', badJson)).toEqual([
      'hacker-news: its report is not valid JSON, so whether it checked anything is unknown',
    ]);
  });

  test('returns empty array for clean report or missing/non-array notChecked', () => {
    const emptyArr = writeTmp('empty.json', JSON.stringify({ notChecked: [] }));
    const missingKey = writeTmp('missing-key.json', JSON.stringify({ checked: 12 }));
    const nonArray = writeTmp('non-array.json', JSON.stringify({ notChecked: 'none' }));
    const nullRoot = writeTmp('null-root.json', 'null');

    expect(linesFor('a', emptyArr)).toEqual([]);
    expect(linesFor('b', missingKey)).toEqual([]);
    expect(linesFor('c', nonArray)).toEqual([]);
    expect(linesFor('d', nullRoot)).toEqual([]);
  });

  test('formats notChecked entries with optional input and fallback reason', () => {
    const report = writeTmp(
      'entries.json',
      JSON.stringify({
        notChecked: [
          { input: 'fixture-a.js', reason: 'baseline gate run produced no parseable output' },
          { reason: 'DATABASE_URL is not set' },
          { input: 'fixture-b.js' },
          {},
          null,
        ],
      }),
    );

    expect(linesFor('adversarial-mutator', report)).toEqual([
      'adversarial-mutator: fixture-a.js: baseline gate run produced no parseable output',
      'adversarial-mutator: DATABASE_URL is not set',
      'adversarial-mutator: fixture-b.js: no reason given',
      'adversarial-mutator: no reason given',
      'adversarial-mutator: no reason given',
    ]);
  });
});

describe('alreadySaid', () => {
  test('returns true when same trainer already reported unset DATABASE_URL', () => {
    const existing = [
      'pattern-miner: timeout on corpus',
      'confidence-calibrator: DATABASE_URL is not set — skipped live query',
    ].join('\n');

    expect(
      alreadySaid(existing, 'confidence-calibrator: DATABASE_URL is not set in report'),
    ).toBe(true);
  });

  test('returns false for non-DATABASE_URL lines even if duplicated verbatim', () => {
    const line = 'adversarial-mutator: fixture-a.js: baseline failed';
    expect(alreadySaid(line, line)).toBe(false);
  });

  test('returns false when unset DATABASE_URL was reported by a different trainer', () => {
    const existing = [
      'confidence-calibrator-v2: DATABASE_URL is not set',
      'other-trainer: DATABASE_URL is not set',
    ].join('\n');

    expect(alreadySaid(existing, 'confidence-calibrator: DATABASE_URL is not set')).toBe(false);
  });

  test('returns false when same trainer has only unrelated existing lines or existing is empty', () => {
    expect(
      alreadySaid('confidence-calibrator: some other issue', 'confidence-calibrator: DATABASE_URL is not set'),
    ).toBe(false);
    expect(alreadySaid('', 'confidence-calibrator: DATABASE_URL is not set')).toBe(false);
  });
});

describe('main', () => {
  test('prints nothing and exits 0 when all reports are clean or argv is empty', () => {
    const clean = writeTmp('clean.json', JSON.stringify({ notChecked: [] }));
    const nonexistentExisting = path.join(tmpDir, 'not-checked.txt');

    const cleanRes = runMain([`pattern-miner=${clean}`], nonexistentExisting);
    expect(cleanRes).toEqual({ code: 0, stdout: '', stderr: '' });

    const emptyRes = runMain([], nonexistentExisting);
    expect(emptyRes).toEqual({ code: 0, stdout: '', stderr: '' });
  });

  test('aggregates notChecked lines across valid, missing, and malformed JSON reports', () => {
    const clean = writeTmp('clean.json', JSON.stringify({ notChecked: [] }));
    const populated = writeTmp(
      'mutator.json',
      JSON.stringify({
        notChecked: [{ input: 'sample.ts', reason: 'no parseable output' }],
      }),
    );
    const malformed = writeTmp('broken.json', 'not-json');
    const missing = path.join(tmpDir, 'missing.json');
    const existing = path.join(tmpDir, 'no-existing.txt');

    const res = runMain(
      [
        `clean-trainer=${clean}`,
        `adversarial-mutator=${populated}`,
        `broken-trainer=${malformed}`,
        `missing-trainer=${missing}`,
      ],
      existing,
    );

    expect(res.code).toBe(0);
    expect(res.stderr).toBe('');
    expect(res.stdout).toBe(
      [
        'adversarial-mutator: sample.ts: no parseable output',
        'broken-trainer: its report is not valid JSON, so whether it checked anything is unknown',
        'missing-trainer: no report was written, so it did not run to completion',
      ].join('\n') + '\n',
    );
  });

  test('splits trainer=path on the first equals sign', () => {
    const report = writeTmp(
      'report=v1.json',
      JSON.stringify({ notChecked: [{ reason: 'skipped' }] }),
    );
    const existing = path.join(tmpDir, 'none.txt');

    const res = runMain([`pattern-miner=${report}`], existing);
    expect(res).toEqual({
      code: 0,
      stdout: 'pattern-miner: skipped\n',
      stderr: '',
    });
  });

  test('deduplicates unset DATABASE_URL via --existing and --existing= flags', () => {
    const existingFile = writeTmp(
      'existing.txt',
      'confidence-calibrator: DATABASE_URL is not set (workflow step)\n',
    );
    const calibrator = writeTmp(
      'calibrator.json',
      JSON.stringify({
        notChecked: [
          { reason: 'DATABASE_URL is not set' },
          { input: 'batch-1', reason: 'insufficient samples' },
        ],
      }),
    );
    const other = writeTmp(
      'other.json',
      JSON.stringify({
        notChecked: [{ reason: 'DATABASE_URL is not set' }],
      }),
    );

    const twoArg = runMain([
      '--existing',
      existingFile,
      `confidence-calibrator=${calibrator}`,
      `other-trainer=${other}`,
    ]);
    expect(twoArg).toEqual({
      code: 0,
      stdout:
        'confidence-calibrator: batch-1: insufficient samples\nother-trainer: DATABASE_URL is not set\n',
      stderr: '',
    });

    const eqArg = runMain([
      `confidence-calibrator=${calibrator}`,
      `--existing=${existingFile}`,
      `other-trainer=${other}`,
    ]);
    expect(eqArg).toEqual(twoArg);
  });

  test('prints nothing when all report lines are filtered out by existing file', () => {
    const existingFile = writeTmp(
      'existing.txt',
      'confidence-calibrator: DATABASE_URL is not set\n',
    );
    const calibrator = writeTmp(
      'calibrator.json',
      JSON.stringify({ notChecked: [{ reason: 'DATABASE_URL is not set' }] }),
    );

    const res = runMain([`--existing=${existingFile}`, `confidence-calibrator=${calibrator}`]);
    expect(res).toEqual({ code: 0, stdout: '', stderr: '' });
  });

  test('exits 2 with stderr message when --existing has no following value', () => {
    const res = runMain(['--existing']);
    expect(res.code).toBe(2);
    expect(res.stdout).toBe('');
    expect(res.stderr).toBe('trainer-not-checked: --existing requires a file path\n');
  });

  test('exits 2 with stderr message on malformed name=path arguments and emits no stdout', () => {
    const validReport = writeTmp(
      'valid.json',
      JSON.stringify({ notChecked: [{ reason: 'something failed' }] }),
    );
    const existing = path.join(tmpDir, 'none.txt');

    for (const badArg of ['no-equals', '=missing-name.json', 'missing-path=', '=']) {
      const res = runMain([`valid=${validReport}`, badArg], existing);
      expect(res.code).toBe(2);
      expect(res.stdout).toBe('');
      expect(res.stderr).toBe(`trainer-not-checked: expected name=path, got "${badArg}"\n`);
    }
  });
});
