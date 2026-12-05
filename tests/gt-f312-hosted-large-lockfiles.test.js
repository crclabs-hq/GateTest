'use strict';

/**
 * GT-F.312 (KI 255) control-pair verification:
 *   1. Single-definition & browser-safety control: `website/app/lib/snapshot-limits.js`
 *      re-exports the exact same `LOCKFILE_NAMES` and `isLockfilePath` references as
 *      `src/core/lockfile-names.js` (`===`), and `src/core/lockfile-names.js` has zero
 *      Node built-in imports.
 *   2. Positive + negative control in the same gzipped tar stream: a 1.5 MiB
 *      `package-lock.json` (and nested 1.2 MiB `packages/app/pnpm-lock.yaml`) IS read
 *      completely by `TarStreamParser`, `parseTar`, and `repo-snapshot.js` fetchers,
 *      while a 1.5 MiB ordinary `src/big.js` in the SAME archive is STILL skipped as
 *      `'oversize'` at the 1 MiB `maxFileBytes` cap.
 *   3. Lockfile cap control: a lockfile exceeding `maxLockfileBytes` IS skipped honestly
 *      as `'oversize'` with its oversize digest/size recorded.
 *   4. Retained-bytes ceiling control: `maxTotalBytes` and `maxRetainedBytes` still
 *      strictly bound retained memory even for lockfiles within `maxLockfileBytes`.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const ROOT_DIR = path.resolve(__dirname, '..');
const coreLockfiles = require(path.join(ROOT_DIR, 'src/core/lockfile-names.js'));
const snapshotLimits = require(path.join(ROOT_DIR, 'website/app/lib/snapshot-limits.js'));
const { TarStreamParser, DEFAULT_MAX_LOCKFILE_BYTES: PARSER_MAX_LOCKFILE_BYTES } = require(
  path.join(ROOT_DIR, 'website/app/lib/tar-stream-parse.js'),
);
const repoSnapshot = require(path.join(ROOT_DIR, 'website/app/lib/repo-snapshot.js'));

const MIB = 1024 * 1024;
const ARCHIVE_ROOT = 'repo-f312/';
const END_BLOCKS = Buffer.alloc(1024, 0);

function tarHeader(name, size, type = '0') {
  const header = Buffer.alloc(512, 0);
  header.write(name, 0, 100, 'utf8');
  header.write('0000644\0', 100, 8);
  header.write('0000000\0', 108, 8);
  header.write('0000000\0', 116, 8);
  header.write(size.toString(8).padStart(11, '0') + '\0', 124, 12);
  header.write('00000000000\0', 136, 12);
  header.write('        ', 148, 8);
  header.write(type, 156, 1);
  header.write('ustar\0', 257, 6);
  header.write('00', 263, 2);
  let sum = 0;
  for (const b of header) sum += b;
  header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8);
  return header;
}

function tarEntry(name, payload, type = '0') {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(payload, 'utf8');
  const padded = Buffer.alloc(Math.ceil(data.length / 512) * 512, 0);
  data.copy(padded);
  return Buffer.concat([tarHeader(name, data.length, type), padded]);
}

function buildTar(entries) {
  return Buffer.concat([
    ...entries.map(([name, body, type]) => tarEntry(name, body, type || '0')),
    END_BLOCKS,
  ]);
}

function feedTar(parser, tarBuf, chunkSize = 16384) {
  for (let off = 0; off < tarBuf.length; off += chunkSize) {
    parser.push(tarBuf.subarray(off, off + chunkSize));
  }
  parser.finish();
  return parser;
}

function fakeFetch(gzBuf) {
  return async () => ({
    ok: true,
    status: 200,
    headers: { get: (k) => (k.toLowerCase() === 'content-length' ? String(gzBuf.length) : null) },
    body: null,
    arrayBuffer: async () => gzBuf.buffer.slice(gzBuf.byteOffset, gzBuf.byteOffset + gzBuf.byteLength),
  });
}

function makeLargePackageLock(targetBytes) {
  const head = '{"name":"fixture-app","lockfileVersion":3,"packages":{"":{"name":"fixture-app"},"node_modules/pkg":{"version":"1.0.0","comment":"';
  const tail = '"}}}\n';
  const padLen = Math.max(0, targetBytes - Buffer.byteLength(head, 'utf8') - Buffer.byteLength(tail, 'utf8'));
  return head + 'a'.repeat(padLen) + tail;
}

function makeLargeJsFile(targetBytes) {
  const head = 'export const payload = "';
  const tail = '";\n';
  const padLen = Math.max(0, targetBytes - Buffer.byteLength(head, 'utf8') - Buffer.byteLength(tail, 'utf8'));
  return head + 'x'.repeat(padLen) + tail;
}

describe('GT-F.312 — single shared lockfile-name list (browser-safe)', () => {
  it('website/app/lib/snapshot-limits.js re-exports the exact same references as src/core/lockfile-names.js', () => {
    assert.strictEqual(snapshotLimits.LOCKFILE_NAMES, coreLockfiles.LOCKFILE_NAMES);
    assert.strictEqual(snapshotLimits.isLockfilePath, coreLockfiles.isLockfilePath);
    assert.strictEqual(snapshotLimits.DEFAULT_MAX_LOCKFILE_BYTES, coreLockfiles.DEFAULT_MAX_LOCKFILE_BYTES);
    assert.strictEqual(snapshotLimits.DEFAULT_MAX_FILE_BYTES, MIB);
    assert.strictEqual(coreLockfiles.DEFAULT_MAX_LOCKFILE_BYTES, 16 * MIB);
    assert.strictEqual(PARSER_MAX_LOCKFILE_BYTES, 16 * MIB);
    assert.strictEqual(repoSnapshot.LOCKFILE_NAMES, coreLockfiles.LOCKFILE_NAMES);
    assert.strictEqual(repoSnapshot.isLockfilePath, coreLockfiles.isLockfilePath);
    assert.strictEqual(repoSnapshot.DEFAULT_MAX_LOCKFILE_BYTES, 16 * MIB);
    assert.strictEqual(Object.isFrozen(coreLockfiles.LOCKFILE_NAMES), true);
  });

  it('contains all 16 canonical lockfile names and matches exact basenames across POSIX and Windows paths', () => {
    const expected = [
      'package-lock.json',
      'npm-shrinkwrap.json',
      'yarn.lock',
      'pnpm-lock.yaml',
      'bun.lock',
      'bun.lockb',
      'poetry.lock',
      'uv.lock',
      'Pipfile.lock',
      'composer.lock',
      'Cargo.lock',
      'go.sum',
      'Gemfile.lock',
      'gradle.lockfile',
      'packages.lock.json',
      'flake.lock',
    ];
    assert.deepStrictEqual([...coreLockfiles.LOCKFILE_NAMES], expected);

    for (const name of expected) {
      assert.strictEqual(coreLockfiles.isLockfilePath(name), true, `root ${name}`);
      assert.strictEqual(coreLockfiles.isLockfilePath(`packages/web/${name}`), true, `nested posix ${name}`);
      assert.strictEqual(coreLockfiles.isLockfilePath(`packages\\web\\${name}`), true, `nested win32 ${name}`);
    }

    // Negative controls: non-lockfiles, prefixed/suffixed lookalikes, wrong case, trailing slash, non-strings
    for (const bad of [
      'src/big.js',
      'package.json',
      'my-package-lock.json',
      'package-lock.json.bak',
      'package-lock.json/',
      'PACKAGE-LOCK.JSON',
      'cargo.lock',
      'gemfile.lock',
      '',
      null,
      undefined,
      42,
    ]) {
      assert.strictEqual(coreLockfiles.isLockfilePath(bad), false, `must not match ${String(bad)}`);
    }
  });

  it('src/core/lockfile-names.js has zero Node built-in imports (browser-safe)', () => {
    const src = fs.readFileSync(path.join(ROOT_DIR, 'src/core/lockfile-names.js'), 'utf8');
    assert.doesNotMatch(src, /\brequire\s*\(/, 'src/core/lockfile-names.js must not call require()');
    assert.doesNotMatch(src, /\bimport\s+.*from\b/, 'src/core/lockfile-names.js must not use ESM imports');
    assert.doesNotMatch(src, /node:(?:fs|path|os|crypto|stream|zlib)/, 'must not reference node:* built-ins');
  });
});

describe('GT-F.312 — hosted tar reader reads lockfiles > 1 MiB while keeping ordinary files capped at 1 MiB', () => {
  const largeLock = makeLargePackageLock(Math.floor(1.5 * MIB));
  const nestedPnpmLock = 'lockfileVersion: "9.0"\n# ' + 'p'.repeat(Math.floor(1.2 * MIB)) + '\n';
  const largeJs = makeLargeJsFile(Math.floor(1.5 * MIB));
  const smallJs = 'export const ok = true;\n';

  const tar = buildTar([
    [ARCHIVE_ROOT + 'package-lock.json', largeLock],
    [ARCHIVE_ROOT + 'packages/app/pnpm-lock.yaml', nestedPnpmLock],
    [ARCHIVE_ROOT + 'src/big.js', largeJs],
    [ARCHIVE_ROOT + 'src/index.js', smallJs],
  ]);
  const gz = zlib.gzipSync(tar);

  it('positive + negative control in TarStreamParser: 1.5 MiB lockfile is read completely; 1.5 MiB src/big.js is skipped as oversize', () => {
    const parser = feedTar(new TarStreamParser({
      maxFileBytes: MIB,
      maxFiles: 100,
    }), tar, 13107);

    assert.strictEqual(parser.contents.get('package-lock.json'), largeLock);
    assert.strictEqual(Buffer.byteLength(parser.contents.get('package-lock.json'), 'utf8'), Math.floor(1.5 * MIB));
    assert.strictEqual(parser.contents.get('packages/app/pnpm-lock.yaml'), nestedPnpmLock);
    assert.strictEqual(parser.contents.get('src/index.js'), smallJs);
    assert.strictEqual(parser.skipped.has('package-lock.json'), false);
    assert.strictEqual(parser.skipped.has('packages/app/pnpm-lock.yaml'), false);
    assert.ok(parser.digests.has('package-lock.json'));

    // Negative control: ordinary 1.5 MiB JS file is still capped at 1 MiB
    assert.strictEqual(parser.contents.has('src/big.js'), false);
    assert.strictEqual(parser.skipped.get('src/big.js'), 'oversize');
    assert.strictEqual(parser.oversizeSizes.get('src/big.js'), Math.floor(1.5 * MIB));
    assert.ok(parser.oversizeDigests.has('src/big.js'));
    assert.ok(parser.paths.includes('src/big.js'));
  });

  it('positive + negative control in buffered parseTar matches TarStreamParser', () => {
    const res = repoSnapshot.parseTar(tar, { maxFileBytes: MIB, maxFiles: 100 });

    assert.strictEqual(res.entries.get('package-lock.json').toString('utf8'), largeLock);
    assert.strictEqual(res.entries.get('packages/app/pnpm-lock.yaml').toString('utf8'), nestedPnpmLock);
    assert.strictEqual(res.entries.get('src/index.js').toString('utf8'), smallJs);
    assert.strictEqual(res.skipped.has('package-lock.json'), false);

    // Negative control
    assert.strictEqual(res.entries.has('src/big.js'), false);
    assert.strictEqual(res.skipped.get('src/big.js'), 'oversize');
    assert.strictEqual(res.oversizeSizes.get('src/big.js'), Math.floor(1.5 * MIB));
    assert.ok(res.oversizeDigests.has('src/big.js'));
  });

  it('positive + negative control through fetchPublicRepoSnapshot, fetchPublicGitlabSnapshot, and Merjax archive snapshot fetcher', async () => {
    const readers = [
      () => repoSnapshot.fetchPublicRepoSnapshot('acme', 'app', 'HEAD', { fetchImpl: fakeFetch(gz) }),
      () => repoSnapshot.fetchPublicGitlabSnapshot('acme/app', 'main', { fetchImpl: fakeFetch(gz) }),
      () => repoSnapshot.fetchGluecronArchiveSnapshot('acme', 'app', 'abc123', { // retired-ok: existing repo-snapshot.js export name
        baseUrl: 'http://git.test',
        token: 'glc_test',
        fetchImpl: fakeFetch(gz),
        retry: {},
      }),
    ];

    for (const run of readers) {
      const snap = await run();
      try {
        assert.strictEqual(snap.contents.get('package-lock.json'), largeLock);
        assert.strictEqual(snap.contents.get('packages/app/pnpm-lock.yaml'), nestedPnpmLock);
        assert.strictEqual(snap.contents.get('src/index.js'), smallJs);
        assert.strictEqual(snap.skipped.has('package-lock.json'), false);

        assert.strictEqual(snap.contents.has('src/big.js'), false);
        assert.strictEqual(snap.skipped.get('src/big.js'), 'oversize');
        assert.strictEqual(snap.oversizeSizes.get('src/big.js'), Math.floor(1.5 * MIB));
      } finally {
        snap.dispose();
      }
    }
  });
});

describe('GT-F.312 — lockfile cap and retained-bytes safety ceilings', () => {
  it('cap control: lockfile exceeding maxLockfileBytes IS skipped honestly as oversize in both parsers', () => {
    const overLock = makeLargePackageLock(Math.floor(2.2 * MIB));
    const okLock = makeLargePackageLock(Math.floor(1.5 * MIB));
    const tar = buildTar([
      [ARCHIVE_ROOT + 'package-lock.json', overLock],
      [ARCHIVE_ROOT + 'packages/ok/package-lock.json', okLock],
    ]);

    const streamParser = feedTar(new TarStreamParser({
      maxFileBytes: MIB,
      maxLockfileBytes: 2 * MIB,
      maxFiles: 100,
    }), tar);

    assert.strictEqual(streamParser.contents.has('package-lock.json'), false);
    assert.strictEqual(streamParser.skipped.get('package-lock.json'), 'oversize');
    assert.strictEqual(streamParser.oversizeSizes.get('package-lock.json'), Math.floor(2.2 * MIB));
    assert.ok(streamParser.oversizeDigests.has('package-lock.json'));
    assert.strictEqual(streamParser.contents.get('packages/ok/package-lock.json'), okLock);

    const buffered = repoSnapshot.parseTar(tar, {
      maxFileBytes: MIB,
      maxLockfileBytes: 2 * MIB,
      maxFiles: 100,
    });
    assert.strictEqual(buffered.entries.has('package-lock.json'), false);
    assert.strictEqual(buffered.skipped.get('package-lock.json'), 'oversize');
    assert.strictEqual(buffered.oversizeSizes.get('package-lock.json'), Math.floor(2.2 * MIB));
    assert.strictEqual(buffered.entries.get('packages/ok/package-lock.json').toString('utf8'), okLock);
  });

  it('retained-bytes ceiling control: maxTotalBytes and maxRetainedBytes still bound memory for large lockfiles', () => {
    const lock15 = makeLargePackageLock(Math.floor(1.5 * MIB));
    const tar = buildTar([
      [ARCHIVE_ROOT + 'package-lock.json', lock15],
      [ARCHIVE_ROOT + 'src/small.js', 'const a = 1;\n'],
    ]);

    // In-memory heap budget tighter than the 1.5 MiB lockfile
    const heapCapped = feedTar(new TarStreamParser({
      maxFileBytes: MIB,
      maxFiles: 100,
      maxTotalBytes: MIB,
    }), tar);
    assert.strictEqual(heapCapped.contents.has('package-lock.json'), false);
    assert.strictEqual(heapCapped.skipped.get('package-lock.json'), 'heap-budget');
    assert.strictEqual(heapCapped.heapBudgetHit, true);
    assert.strictEqual(heapCapped.truncated, true);
    assert.strictEqual(heapCapped.truncatedBy, 'bytes');
    assert.ok(heapCapped.retainedBytes <= MIB);
    assert.ok(heapCapped.digests.has('package-lock.json'));
    assert.strictEqual(heapCapped.contents.get('src/small.js'), 'const a = 1;\n');

    // Overall retained-bytes ceiling tighter than the 1.5 MiB lockfile
    const retainedCapped = feedTar(new TarStreamParser({
      maxFileBytes: MIB,
      maxFiles: 100,
      maxRetainedBytes: MIB,
    }), tar);
    assert.strictEqual(retainedCapped.contents.has('package-lock.json'), false);
    assert.strictEqual(retainedCapped.truncated, true);
    assert.strictEqual(retainedCapped.truncatedBy, 'bytes');
    assert.ok(retainedCapped.retainedBytes <= MIB);
    assert.ok(retainedCapped.digests.has('package-lock.json'));
    assert.strictEqual(retainedCapped.contents.get('src/small.js'), 'const a = 1;\n');
  });
});
