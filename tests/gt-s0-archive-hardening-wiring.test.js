'use strict';

/**
 * GT-S.0 control-pair verification: ADR-010 `unsafeArchiveEntryReason`
 * (`website/app/lib/scan-git-hardening.js`) is the single path-safety definition
 * wired into BOTH hosted tar archive readers (`TarStreamParser` and `parseTar`).
 *
 * Covers:
 *   1. Positive controls: normal relative paths (incl. benign `..` substrings like
 *      `dir..name/x.js` and `..hidden`, plus long-but-safe GNU `L` / PAX `x` paths)
 *      are accepted identically by `TarStreamParser` and `parseTar`.
 *   2. Negative controls: traversal (`..`), absolute POSIX/UNC/backslash paths,
 *      NUL bytes, Windows drive-relative (`C:evil.js`) and drive-rooted paths,
 *      and oversized (> 4096-byte) GNU `L` / PAX `x` paths are dropped from BOTH
 *      `paths`/`allPaths` and `contents`/`entries`.
 *   3. Real-repo fixture check: real repository files (`package.json` and
 *      `src/core/redact.js`) packed alongside hostile PAX `C:evil.js` and
 *      `../escape.js` entries yield 100% of legitimate files and 0% of hostile ones.
 *   4. Doctrine 4 source ratchet: both parsers require `./scan-git-hardening`
 *      and delegate to `unsafeArchiveEntryReason` with no duplicate inline regex.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const { TarStreamParser, isSafeRelativePath } = require('../website/app/lib/tar-stream-parse.js');
const { parseTar } = require('../website/app/lib/repo-snapshot.js');
const { unsafeArchiveEntryReason } = require('../website/app/lib/scan-git-hardening.js');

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

function paxRecord(key, value) {
  const body = ` ${key}=${value}\n`;
  const byteLen = Buffer.byteLength(body, 'utf8');
  let digits = String(byteLen).length;
  while (String(byteLen + digits).length > digits) digits += 1;
  return `${byteLen + digits}${body}`;
}

function gnuLongEntry(fullPath, content) {
  return Buffer.concat([
    tarEntry('././@LongLink', `${fullPath}\0`, 'L'),
    tarEntry('placeholder', content, '0'),
  ]);
}

function paxEntry(fullPath, content) {
  return Buffer.concat([
    tarEntry('PaxHeaders/entry', paxRecord('path', fullPath), 'x'),
    tarEntry('placeholder', content, '0'),
  ]);
}

function buildTar(parts) {
  return Buffer.concat([...parts, END_BLOCKS]);
}

function runBothParsers(tarBuf, opts = { maxFileBytes: 1024 * 1024, maxFiles: 100 }) {
  const streamed = new TarStreamParser(opts);
  const steps = [13, 511, 513, 2048];
  for (let off = 0, i = 0; off < tarBuf.length; i += 1) {
    const n = steps[i % steps.length];
    streamed.push(tarBuf.subarray(off, off + n));
    off += n;
  }
  streamed.finish();
  const buffered = parseTar(tarBuf, opts);
  return { streamed, buffered };
}

describe('GT-S.0: ADR-010 archive hardening wired into TarStreamParser and parseTar', () => {
  it('isSafeRelativePath matches unsafeArchiveEntryReason exactly (incl. drive-relative and >4096)', () => {
    for (const safe of ['src/index.js', 'a/b/c.ts', 'dir..name/x.js', '..hidden', 'a'.repeat(4096)]) {
      assert.equal(unsafeArchiveEntryReason(safe), null, safe);
      assert.equal(isSafeRelativePath(safe), true, safe);
    }
    for (const bad of [
      '', '../etc/passwd', 'a/../../secret', '/etc/passwd', '\\Windows\\System32\\cmd.exe',
      'a\\..\\x.js', 'C:evil.js', 'C:/evil.js', 'C:\\evil.js', 'a\0b.js', 'a'.repeat(4097),
    ]) {
      assert.notEqual(unsafeArchiveEntryReason(bad), null, JSON.stringify(bad));
      assert.equal(isSafeRelativePath(bad), false, JSON.stringify(bad));
    }
  });

  it('positive + negative controls: safe paths kept, traversal/absolute/NUL/drive/oversized rejected in BOTH parsers', () => {
    const safeGnuRel = `long/${'d'.repeat(180)}/ok.js`;
    const safePaxRel = `pax/${'p'.repeat(180)}/ok.ts`;
    const oversizedGnuPath = `repo/${'x'.repeat(4100)}.js`;
    const oversizedPaxPath = `repo/${'y'.repeat(4100)}.js`;

    const tar = buildTar([
      // Positive controls
      tarEntry('repo/src/index.js', 'export const a = 1;\n'),
      tarEntry('repo/a/b/c.ts', 'export type T = number;\n'),
      tarEntry('repo/dir..name/keep.js', 'const keep = true;\n'),
      tarEntry('repo/..hidden', 'dotfile\n'),
      gnuLongEntry(`repo/${safeGnuRel}`, 'const gnuOk = 1;\n'),
      paxEntry(`repo/${safePaxRel}`, 'const paxOk = 2;\n'),

      // Negative controls — traversal
      tarEntry('repo/../etc/passwd', 'root:x:0:0'),
      tarEntry('../escape.js', 'escaped'),
      tarEntry('repo/a/../../secret', 'secret'),
      tarEntry('repo/a\\..\\escape.js', 'win-traversal'),

      // Negative controls — absolute (POSIX, double-slash after top dir, Windows backslash)
      tarEntry('/etc/passwd', 'abs-posix'),
      tarEntry('repo//etc/passwd', 'abs-post-strip'),
      tarEntry('\\Windows\\System32\\cmd.exe', 'abs-win'),
      tarEntry('repo/\\Windows\\evil.dll', 'abs-win-post-strip'),

      // Negative controls — NUL byte (raw and post-strip via GNU L and PAX x)
      gnuLongEntry('repo/a\0b.js', 'nul-gnu'),
      paxEntry('a\0b/c.js', 'nul-pax'),

      // Negative controls — Windows drive-relative & drive-rooted
      tarEntry('repo/C:evil.js', 'drive-rel-stripped'),
      tarEntry('C:evil.js', 'drive-rel-raw'),
      tarEntry('C:/evil.js', 'drive-abs-raw'),
      tarEntry('repo/D:\\evil.js', 'drive-backslash-stripped'),

      // Negative controls — oversized (> 4096 bytes via GNU L and PAX x)
      gnuLongEntry(oversizedGnuPath, 'too-long-gnu'),
      paxEntry(oversizedPaxPath, 'too-long-pax'),
    ]);

    const expectedPaths = [
      'src/index.js',
      'a/b/c.ts',
      'dir..name/keep.js',
      '..hidden',
      safeGnuRel,
      safePaxRel,
    ];

    const { streamed, buffered } = runBothParsers(tar);

    assert.deepEqual(streamed.paths, expectedPaths);
    assert.deepEqual(buffered.allPaths, expectedPaths);
    assert.deepEqual([...streamed.contents.keys()], expectedPaths);
    assert.deepEqual([...buffered.entries.keys()], expectedPaths);
    assert.equal(streamed.contents.get('src/index.js'), 'export const a = 1;\n');
    assert.equal(buffered.entries.get('a/b/c.ts').toString('utf8'), 'export type T = number;\n');
    assert.equal(streamed.contents.get(safeGnuRel), 'const gnuOk = 1;\n');
    assert.equal(buffered.entries.get(safePaxRel).toString('utf8'), 'const paxOk = 2;\n');
  });

  it('real-repo fixture: real package.json + src/core/redact.js parsed 100%, injected hostile PAX entries dropped 100%', () => {
    const pkgText = fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8');
    const redactText = fs.readFileSync(path.join(ROOT, 'src/core/redact.js'), 'utf8');
    const tar = buildTar([
      tarEntry('gatetest-real/package.json', pkgText),
      paxEntry('gatetest-real/C:evil.js', 'throw new Error("hostile drive-relative");'),
      paxEntry('C:evil.js', 'throw new Error("hostile raw drive-relative");'),
      tarEntry('gatetest-real/../escape.js', 'throw new Error("hostile traversal");'),
      tarEntry('../escape.js', 'throw new Error("hostile raw traversal");'),
      tarEntry('gatetest-real/src/core/redact.js', redactText),
    ]);

    const { streamed, buffered } = runBothParsers(tar);

    assert.deepEqual(streamed.paths, ['package.json', 'src/core/redact.js']);
    assert.deepEqual(buffered.allPaths, ['package.json', 'src/core/redact.js']);
    assert.equal(streamed.contents.get('package.json'), pkgText);
    assert.equal(streamed.contents.get('src/core/redact.js'), redactText);
    assert.equal(buffered.entries.get('package.json').toString('utf8'), pkgText);
    assert.equal(buffered.entries.get('src/core/redact.js').toString('utf8'), redactText);
  });

  it('Doctrine 4 source ratchet: tar-stream-parse.js and repo-snapshot.js both require ./scan-git-hardening', () => {
    const streamSrc = fs.readFileSync(path.join(ROOT, 'website/app/lib/tar-stream-parse.js'), 'utf8');
    const snapSrc = fs.readFileSync(path.join(ROOT, 'website/app/lib/repo-snapshot.js'), 'utf8');

    assert.match(streamSrc, /require\(["']\.\/scan-git-hardening["']\)/);
    assert.match(streamSrc, /unsafeArchiveEntryReason\(/);
    assert.doesNotMatch(streamSrc, /\^\[A-Za-z\]:\[\\\\\/\]/, 'must not duplicate inline drive regex');

    assert.match(snapSrc, /require\(["']\.\/scan-git-hardening["']\)/);
    assert.match(snapSrc, /unsafeArchiveEntryReason\(/);
  });
});
