'use strict';

const path = require('node:path');
const { describe, expect, test } = require('bun:test');
const { parseShardSpec, selectShard, excludeFiles } = require('../test-shards');

describe('parseShardSpec', () => {
  test('parses valid index/count specs including whitespace and leading zeros', () => {
    expect(parseShardSpec('1/1')).toEqual({ index: 1, count: 1 });
    expect(parseShardSpec('1/2')).toEqual({ index: 1, count: 2 });
    expect(parseShardSpec('2/2')).toEqual({ index: 2, count: 2 });
    expect(parseShardSpec('  3/5  ')).toEqual({ index: 3, count: 5 });
    expect(parseShardSpec('01/04')).toEqual({ index: 1, count: 4 });
  });

  test('rejects malformed specs and non-string values', () => {
    for (const invalid of ['', '   ', null, undefined, 12, { index: 1, count: 2 }, '1', '1/2/3', 'a/b', '-1/2', '1/-2', '1.5/2', '1 / 2']) {
      expect(() => parseShardSpec(invalid)).toThrow('--shard must be <index>/<count>');
    }
  });

  test('rejects zero or unsafe integer shard counts', () => {
    expect(() => parseShardSpec('0/0')).toThrow('--shard count must be >= 1');
    expect(() => parseShardSpec('1/0')).toThrow('--shard count must be >= 1');
    expect(() => parseShardSpec('1/9007199254740992')).toThrow('--shard count must be >= 1');
  });

  test('rejects out-of-range shard indices', () => {
    expect(() => parseShardSpec('0/3')).toThrow('--shard index must be between 1 and 3');
    expect(() => parseShardSpec('4/3')).toThrow('--shard index must be between 1 and 3');
  });
});

describe('excludeFiles', () => {
  test('returns a shallow copy when excludes are omitted or empty', () => {
    const files = ['test/a.test.js', 'test/b.test.js'];

    const fromEmpty = excludeFiles(files, []);
    expect(fromEmpty).toEqual(files);
    expect(fromEmpty).not.toBe(files);

    expect(excludeFiles(files, undefined)).toEqual(files);
    expect(excludeFiles(files, null)).toEqual(files);
  });

  test('removes matching files while preserving remaining order', () => {
    const files = ['test/c.test.js', 'test/browser.test.js', 'test/a.test.js', 'test/e2e.test.js'];
    const kept = excludeFiles(files, ['test/browser.test.js', 'test/e2e.test.js']);
    expect(kept).toEqual(['test/c.test.js', 'test/a.test.js']);
  });

  test('normalizes leading ./, backslashes, whitespace, and absolute paths', () => {
    const relFiles = ['test/unit.test.js', 'test/browser.test.js', 'test/api.test.js'];
    expect(excludeFiles(relFiles, ['./test/browser.test.js'])).toEqual(['test/unit.test.js', 'test/api.test.js']);
    expect(excludeFiles(relFiles, ['  test\\browser.test.js  '])).toEqual(['test/unit.test.js', 'test/api.test.js']);
    expect(excludeFiles(relFiles, [path.resolve('test/browser.test.js')])).toEqual(['test/unit.test.js', 'test/api.test.js']);

    const dottedFiles = ['./test/unit.test.js', './test/browser.test.js'];
    expect(excludeFiles(dottedFiles, ['test/browser.test.js'])).toEqual(['./test/unit.test.js']);

    const absFiles = [path.resolve('test/unit.test.js'), path.resolve('test/browser.test.js')];
    expect(excludeFiles(absFiles, ['test/browser.test.js'])).toEqual([path.resolve('test/unit.test.js')]);
  });

  test('allows duplicate exclude entries when remaining files exist', () => {
    const files = ['test/unit.test.js', 'test/browser.test.js'];
    expect(excludeFiles(files, ['test/browser.test.js', './test/browser.test.js'])).toEqual(['test/unit.test.js']);
  });

  test('fails closed on empty files, invalid exclude entries, unmatched paths, or excluding all files', () => {
    expect(() => excludeFiles([], ['test/a.test.js'])).toThrow('--exclude cannot filter an empty file list');
    expect(() => excludeFiles(null, ['test/a.test.js'])).toThrow('--exclude cannot filter an empty file list');

    const files = ['test/unit.test.js', 'test/browser.test.js'];
    expect(() => excludeFiles(files, [''])).toThrow('--exclude needs a non-empty file path');
    expect(() => excludeFiles(files, ['   '])).toThrow('--exclude needs a non-empty file path');
    expect(() => excludeFiles(files, [null])).toThrow('--exclude needs a non-empty file path');
    expect(() => excludeFiles(files, ['test/typo.test.js'])).toThrow('--exclude matched no test file: test/typo.test.js');
    expect(() => excludeFiles(files, ['test/unit.test.js', 'test/browser.test.js'])).toThrow('--exclude removed all 2 test file(s)');
  });
});

describe('selectShard', () => {
  test('returns lexically sorted files for 1/1 without mutating input', () => {
    const files = ['test/z.test.js', 'test/a.test.js', 'test/m.test.js'];
    const snapshot = [...files];
    const picked = selectShard(files, '1/1');
    expect(picked).toEqual(['test/a.test.js', 'test/m.test.js', 'test/z.test.js']);
    expect(files).toEqual(snapshot);
  });

  test('partitions all files deterministically across shards with zero drops or duplicates', () => {
    const files = [
      'test/f.test.js',
      'test/b.test.js',
      'test/e.test.js',
      'test/a.test.js',
      'test/d.test.js',
      'test/c.test.js',
      'test/g.test.js',
    ];
    const reversed = [...files].reverse();

    const shard1 = selectShard(files, '1/3');
    const shard2 = selectShard(files, '2/3');
    const shard3 = selectShard(files, '3/3');

    expect(selectShard(reversed, '1/3')).toEqual(shard1);
    expect(selectShard(reversed, '2/3')).toEqual(shard2);
    expect(selectShard(reversed, '3/3')).toEqual(shard3);

    const combined = [...shard1, ...shard2, ...shard3];
    expect(combined.length).toBe(files.length);
    expect(new Set(combined).size).toBe(files.length);
    expect([...combined].sort()).toEqual([...files].sort());
  });

  test('accepts object specs using either count or total', () => {
    const files = ['test/a.test.js', 'test/b.test.js', 'test/c.test.js', 'test/d.test.js'];
    expect(selectShard(files, { index: 1, count: 2 })).toEqual(selectShard(files, '1/2'));
    expect(selectShard(files, { index: 2, total: 2 })).toEqual(selectShard(files, '2/2'));
  });

  test('isolates a heavy file from light files when timingsByFile is supplied', () => {
    const files = ['test/a.test.js', 'test/b.test.js', 'test/c.test.js', 'test/d.test.js'];
    const timingsByFile = {
      'test/a.test.js': 10000,
      'test/b.test.js': 100,
      'test/c.test.js': 100,
      'test/d.test.js': 100,
    };

    const shard1 = selectShard(files, '1/2', { timingsByFile });
    const shard2 = selectShard(files, '2/2', { timingsByFile });

    const heavyShard = shard1.includes('test/a.test.js') ? shard1 : shard2;
    const lightShard = shard1.includes('test/a.test.js') ? shard2 : shard1;

    expect(heavyShard).toEqual(['test/a.test.js']);
    expect([...lightShard].sort()).toEqual(['test/b.test.js', 'test/c.test.js', 'test/d.test.js']);
  });

  test('fails closed on empty file list, invalid specs, and empty shards', () => {
    expect(() => selectShard([], '1/1')).toThrow('--shard cannot partition an empty file list');
    expect(() => selectShard(null, '1/1')).toThrow('--shard cannot partition an empty file list');

    const files = ['test/a.test.js', 'test/b.test.js'];
    expect(() => selectShard(files, 'bad')).toThrow('--shard must be <index>/<count>');
    expect(() => selectShard(files, null)).toThrow('invalid shard spec');
    expect(() => selectShard(files, {})).toThrow('invalid shard spec');
    expect(() => selectShard(files, { index: 0, count: 2 })).toThrow('invalid shard spec');
    expect(() => selectShard(files, { index: 3, count: 2 })).toThrow('invalid shard spec');
    expect(() => selectShard(files, { index: 1, count: 0 })).toThrow('invalid shard spec');
    expect(() => selectShard(files, { index: 1.5, count: 2 })).toThrow('invalid shard spec');

    expect(() => selectShard(files, '3/3')).toThrow('--shard 3/3 selected 0 of 2 file(s)');
  });
});

describe('excludeFiles and selectShard integration', () => {
  test('isolates excluded browser tests from non-browser shards without losing other files', () => {
    const allFiles = [
      'test/browser-checkout.test.js',
      'test/auth.test.js',
      'test/billing.test.js',
      'test/router.test.js',
      'test/storage.test.js',
    ];
    const nonBrowser = excludeFiles(allFiles, ['test/browser-checkout.test.js']);
    const shard1 = selectShard(nonBrowser, '1/2');
    const shard2 = selectShard(nonBrowser, '2/2');
    const combined = [...shard1, ...shard2];

    expect(combined).not.toContain('test/browser-checkout.test.js');
    expect(combined.length).toBe(4);
    expect(new Set(combined).size).toBe(4);
    expect([...combined].sort()).toEqual([
      'test/auth.test.js',
      'test/billing.test.js',
      'test/router.test.js',
      'test/storage.test.js',
    ]);
  });
});
