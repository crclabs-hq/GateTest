'use strict';
/**
 * A streamed archive that stops at an entry boundary with no end-of-archive blocks may have been cut
 * (the server finalised the gzip over an incomplete tar). Measured 2026-11-22: GitHub's tarball and
 * `git archive` both end in zero blocks (10240 and 61440 bytes, final KiB all zero), so a missing
 * end marker is never "complete". The files read stay (they are real); digests are not complete.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const zlib = require('node:zlib');

const lib = path.resolve(__dirname, '../website/app/lib');
const { fetchGluecronArchiveSnapshot, snapshotDigestsComplete } = require(path.join(lib, 'repo-snapshot.js'));

function header(name, size) {
  const h = Buffer.alloc(512, 0);
  h.write(name, 0, 100, 'utf8');
  h.write('0000644\0', 100, 8);
  h.write(size.toString(8).padStart(11, '0') + '\0', 124, 12);
  h.write('0', 156, 1);
  h.write('ustar\0', 257, 6);
  return h;
}
function entry(name, text) {
  const data = Buffer.from(text);
  const padded = Buffer.alloc(Math.ceil(data.length / 512) * 512, 0);
  data.copy(padded);
  return Buffer.concat([header(name, data.length), padded]);
}
const END = Buffer.alloc(1024, 0);
const files = [entry('r-1/a.js', 'a'), entry('r-1/b.js', 'b')];
const response = (gz) => ({ ok: true, status: 200, headers: new Headers(), body: new ReadableStream({ start(c) { c.enqueue(new Uint8Array(gz)); c.close(); } }) });
const load = (tar) => fetchGluecronArchiveSnapshot('o', 'r', 'abc', { baseUrl: 'https://git.example.test', fetchImpl: async () => response(zlib.gzipSync(tar)) });
const complete = (snap) => snapshotDigestsComplete(snap, !!snap.digests);

describe('archive end-of-archive marker', () => {
  it('CONTROL: a properly terminated archive is complete', async () => {
    const snap = await load(Buffer.concat([...files, END]));
    assert.equal(snap.endMissing, false);
    assert.equal(complete(snap), true);
    assert.equal(snap.warning, null);
  });
  it('a tar cut at an entry boundary (no end blocks) keeps its files but is not complete and says so', async () => {
    const snap = await load(files[0]);
    assert.deepEqual(snap.paths, ['a.js']);
    assert.equal(snap.contents.get('a.js'), 'a');
    assert.equal(snap.endMissing, true);
    assert.equal(complete(snap), false);
    assert.match(snap.warning, /end-of-archive marker/);
  });
  it('no end blocks after every entry is the same: not complete (every measured source terminates)', async () => {
    const snap = await load(Buffer.concat(files));
    assert.equal(snap.paths.length, 2);
    assert.equal(complete(snap), false);
  });
  it('a retention-capped complete archive is still incomplete by truncation (existing rule kept)', () => {
    assert.equal(snapshotDigestsComplete({ truncated: true, endMissing: false }, true), true);
    assert.equal(snapshotDigestsComplete({ truncated: true }, false), false);
  });
  it('cut mid-entry and a truncated gzip still throw', async () => {
    await assert.rejects(load(files[0].subarray(0, 700)), /ended early/);
    const gz = zlib.gzipSync(Buffer.concat([...files, END]));
    await assert.rejects(fetchGluecronArchiveSnapshot('o', 'r', 'abc', { baseUrl: 'https://git.example.test', fetchImpl: async () => response(gz.subarray(0, gz.length - 12)) }));
  });
});
