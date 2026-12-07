'use strict';

// A hosted scan caps every lockfile at maxLockfileBytes (16 MiB default, GT-F.312) and other files at 1 MiB,
// so a lockfile over the limit (or binary / heap-budget / truncated / unread format) is not read; cveFeed then
// said "no readable lockfile" about a repository that tracks one. Control pair: every lockfile that was not
// handed over is named with its reason (and never buffered when oversize); one that was read, a vendored one
// and an empty one stay quiet.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { makeTempDir } = require('./helpers/tmp-dir');
const { TarStreamParser } = require('../website/app/lib/tar-stream-parse.js');
const { unreadLockfileReasons } = require('../src/core/supply-chain/unread-lockfiles');
const { normaliseCoverage, unreadReasonsOf } = require('../src/core/tree-coverage');
const CveFeedModule = require('../src/modules/cve-feed');

const MB = 1024 * 1024;

function tarEntry(name, data) {
  const header = Buffer.alloc(512, 0);
  header.write(name, 0, 100, 'utf8');
  header.write('0000644\0', 100, 8);
  header.write(data.length.toString(8).padStart(11, '0') + '\0', 124, 12);
  header.write('        ', 148, 8);
  header.write('0', 156, 1);
  header.write('ustar\0', 257, 6);
  let sum = 0;
  for (const b of header) sum += b;
  header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8);
  const padded = Buffer.alloc(Math.ceil(data.length / 512) * 512, 0);
  data.copy(padded);
  return Buffer.concat([header, padded]);
}
function streamed(entries, opts = {}) {
  const tar = Buffer.concat([...entries.map(([n, d]) => tarEntry(`r-1/${n}`, Buffer.from(d))), Buffer.alloc(1024, 0)]);
  const p = new TarStreamParser({ maxFileBytes: MB, maxFiles: 20000, maxRetainedBytes: 96 * MB, ...opts });
  for (let off = 0; off < tar.length; off += 64 * 1024) p.push(tar.subarray(off, off + 64 * 1024));
  p.finish();
  return p;
}
/** The reasons the dispatcher computes for what this reader kept. */
function reasonsOf(p, over = {}) {
  const filter = (f) => !f.startsWith('vendor/') && !f.endsWith('bun.lockb');
  const handed = [...p.contents.keys()].filter(filter).map((k) => ({ path: k }));
  return unreadLockfileReasons(p.paths, handed, { truncated: p.truncated, unreadWhy: { skipped: p.skipped, sizes: p.oversizeSizes, filter, ...over } });
}

describe('every unread lockfile is named with its reason', () => {
  it('over the hosted lockfile limit: its size and the limit; the oversize lockfile is never buffered', () => {
    const p = streamed([['package-lock.json', 'a'.repeat(17 * MB)], ['data.json', 'a'.repeat(2 * MB)]]);
    assert.deepEqual(reasonsOf(p), { 'package-lock.json': `is ${17 * MB} bytes, over the per-file read limit of a hosted scan` });
    assert.ok(p.retainedBytes < MB, 'no oversize lockfile text is retained');
  });
  it('binary content, a binary format, the text budget and the file limit each say so', () => {
    assert.match(reasonsOf(streamed([['yarn.lock', Buffer.from([0x61, 0, 0x62, 0])]]))['yarn.lock'], /content is binary/);
    assert.match(reasonsOf(streamed([['apps/bun.lockb', Buffer.from([0, 1, 2])]]))['apps/bun.lockb'], /format is not read yet/);
    assert.match(reasonsOf(streamed([['a.js', 'x'.repeat(2000)], ['go.sum', 'y'.repeat(2000)]], { maxTotalBytes: 2500 }))['go.sum'], /text budget was used/);
    assert.match(reasonsOf(streamed([['a.js', 'x'], ['go.sum', 'y']], { maxFiles: 1 }))['go.sum'], /file or size limit/);
  });
  it('listed, with nothing recorded about it (the per-file API read): still named', () => {
    assert.match(unreadLockfileReasons(['Cargo.lock'], [], { unreadWhy: {} })['Cargo.lock'], /not read by the hosted scan/);
  });
  it('control: a lockfile that was read, a vendored one, an empty one and a non-lockfile are not named', () => {
    const p = streamed([['package-lock.json', '{}'], ['vendor/x/go.sum', 'a'.repeat(2 * MB)], ['vendor/x/bun.lockb', 'a'], ['not-package-lock.json', 'a'.repeat(2 * MB)]], { maxLockfileBytes: MB });
    assert.deepEqual(reasonsOf(p), {});
    assert.deepEqual(unreadLockfileReasons(['requirements.txt'], [], { unreadWhy: { empty: new Set(['requirements.txt']) } }), {});
  });
  it('control: a caller that makes no claim names nothing', () => {
    assert.deepEqual(unreadLockfileReasons(['go.sum'], [], { truncated: true }), {});
  });
});

describe('the coverage fact carries the reasons', () => {
  it('survives being normalised twice (the runner, then the engine)', () => {
    const once = normaliseCoverage({ treePaths: ['go.sum'], unreadReasons: { './go.sum': 'why', bad: 7 } });
    assert.deepEqual(unreadReasonsOf({ coverage: once }), [['go.sum', 'why']]);
    assert.deepEqual(unreadReasonsOf({ coverage: { treePaths: ['go.sum'] } }), []);
  });
});

describe('cveFeed says why, never "no readable lockfile"', () => {
  async function runChecks(coverage, extra = {}) {
    const dir = makeTempDir('gt-unreadlock-');
    fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"x","version":"1.0.0","dependencies":{"lodash":"4.17.20"}}\n');
    for (const [n, t] of Object.entries(extra)) fs.writeFileSync(path.join(dir, n), t);
    const checks = [];
    await new CveFeedModule().run({ checks, addCheck(name, passed, opts = {}) { checks.push({ name, passed, ...opts }); } },
      { projectRoot: dir, _runnerOptions: { coverage } });
    return checks.filter((c) => c.notChecked && /^cve-feed:not-checked:(lockfile|no-readable)/.test(c.name));
  }
  const tree = ['package.json', 'package-lock.json'];
  it('names the lockfile and the loader\'s reason with structured reasonKind', async () => {
    const found = await runChecks({ truncated: false, treePaths: tree, unreadReasons: { 'package-lock.json': 'is 9 bytes, over the 1-byte limit' } });
    assert.deepEqual(found.map((c) => c.message), ['lockfile package-lock.json is 9 bytes, over the 1-byte limit']);
    assert.equal(found[0].reasonKind, 'lockfile-not-read');
  });
  it('reports unread binary lockfile formats with lockfile-format reasonKind', async () => {
    const found = await runChecks({ truncated: false, treePaths: ['package.json', 'apps/bun.lockb'], unreadReasons: { 'apps/bun.lockb': 'was not read: its format is not read yet' } });
    const unreadCheck = found.find((c) => c.name === 'cve-feed:not-checked:lockfile-unread:apps/bun.lockb');
    assert.ok(unreadCheck, 'expected lockfile-unread check for apps/bun.lockb');
    assert.equal(unreadCheck.reasonKind, 'lockfile-format');
  });
  it('control: with no reason the old answer is still given with lockfile-missing reasonKind', async () => {
    const found = await runChecks({ truncated: false, treePaths: ['package.json'] });
    assert.equal(found.length, 1);
    assert.match(found[0].message, /no readable lockfile/);
    assert.equal(found[0].reasonKind, 'lockfile-missing');
  });
  it('control: a lockfile that reached the workspace after all (the changed-file read) is not called unread', async () => {
    const found = await runChecks({ truncated: false, treePaths: tree, unreadReasons: { 'package-lock.json': 'was not read' } },
      { 'package-lock.json': '{"lockfileVersion":3,"packages":{"":{"name":"x"}}}' });
    assert.ok(found.every((c) => !/was not read/.test(c.message)), found.map((c) => c.message).join('; '));
  });
});
