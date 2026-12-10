'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { makeTempDir } = require('./helpers/tmp-dir');

const { writeLatestTrainerJson, mdCell, mdTable, escapeRegex } = require('../website/app/lib/trainers/trainer-io.js');

describe('trainer-io', () => {
  it('writeLatestTrainerJson writes atomically and leaves no temp file behind', () => {
    const dir = path.join(makeTempDir('gt-tio-'), 'nested');
    assert.equal(writeLatestTrainerJson('sample-latest.json', { ok: true, count: 0 }, dir), true);
    const files = fs.readdirSync(dir);
    assert.deepEqual(files, ['sample-latest.json']);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'sample-latest.json'), 'utf8')), { ok: true, count: 0 });

    assert.equal(writeLatestTrainerJson('sample-latest.json', '{"raw":1}', dir), true);
    assert.equal(fs.readFileSync(path.join(dir, 'sample-latest.json'), 'utf8'), '{"raw":1}');
    assert.deepEqual(fs.readdirSync(dir), ['sample-latest.json']);
  });

  it('writeLatestTrainerJson returns false without throwing when target dir cannot be created', () => {
    const dir = makeTempDir('gt-tio-fail-');
    const blocker = path.join(dir, 'file');
    fs.writeFileSync(blocker, 'x');
    assert.equal(writeLatestTrainerJson('out.json', { ok: true }, path.join(blocker, 'sub')), false);
  });

  it('mdCell preserves numeric 0, handles nullish, collapses newlines, and escapes pipes', () => {
    assert.equal(mdCell(0), '0');
    assert.equal(mdCell(null), '');
    assert.equal(mdCell(undefined), '');
    assert.equal(mdCell('a|b\nc\r\nd'), 'a\\|b c d');
  });

  it('mdTable formats header, separator, and rows cleanly', () => {
    assert.deepEqual(
      mdTable(['Rule', 'Count'], [['`r1`', 0], ['`r2`', 5]]),
      ['| Rule | Count |', '| --- | --- |', '| `r1` | 0 |', '| `r2` | 5 |'],
    );
  });

  it('escapeRegex escapes regex metacharacters so literals match exactly', () => {
    const literal = 'a.b+c*?(d)[e]{1}|^$\\';
    const re = new RegExp(`^${escapeRegex(literal)}$`);
    assert.equal(re.test(literal), true);
    assert.equal(re.test('axb+c*?(d)[e]{1}|^$\\'), false);
  });
});
