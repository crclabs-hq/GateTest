'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const { spawnSync } = require('node:child_process');
const { makeTempDir } = require('./helpers/tmp-dir');
const { runWpPresubmit } = require('../src/core/wp-presubmit');

const hasUnzip = !spawnSync('unzip', ['-v']).error;

function crc32(buf) {
  let c; let crc = 0xffffffff;
  for (const b of buf) { c = (crc ^ b) & 0xff; for (let k = 0; k < 8; k += 1) c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1; crc = (crc >>> 8) ^ c; }
  return (crc ^ 0xffffffff) >>> 0;
}

/** Minimal zip writer. entry: { name, data, mode, declared } (deflated; `declared` lies about the size). */
function buildZip(entries) {
  const locals = []; const centrals = []; let offset = 0;
  for (const e of entries) {
    const data = Buffer.from(e.data || '');
    const comp = zlib.deflateRawSync(data);
    const name = Buffer.from(e.name);
    const declared = e.declared === undefined ? data.length : e.declared;
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(8, 8);
    lh.writeUInt32LE(crc32(data), 14); lh.writeUInt32LE(comp.length, 18); lh.writeUInt32LE(declared, 22); lh.writeUInt16LE(name.length, 26);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(0x031e, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(8, 10);
    ch.writeUInt32LE(crc32(data), 16); ch.writeUInt32LE(comp.length, 20); ch.writeUInt32LE(declared, 24); ch.writeUInt16LE(name.length, 28);
    ch.writeUInt32LE(((e.mode || 0o100644) << 16) >>> 0, 38); ch.writeUInt32LE(offset, 42);
    locals.push(lh, name, comp); centrals.push(ch, name);
    offset += 30 + name.length + comp.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

function zipFile(entries) {
  const file = path.join(makeTempDir('gt-wpzl-'), 'plug.zip');
  fs.writeFileSync(file, buildZip(entries));
  return file;
}

const MAIN = '<?php\n/**\n * Plugin Name: Zl\n * Version: 1.0.0\n * Requires PHP: 8.0\n * License: GPL-2.0-or-later\n * Text Domain: zlplug\n */\nif ( ! defined( \'ABSPATH\' ) ) { exit; }\n';
const README = '=== Zl ===\nStable tag: 1.0.0\nTested up to: 6.8\n';
const GOOD = [{ name: 'zlplug/zlplug.php', data: MAIN }, { name: 'zlplug/readme.txt', data: README }];

describe('wp-presubmit: zip unpack limits', { skip: !hasUnzip && 'unzip tool missing' }, () => {
  it('control: a normal plugin zip still unpacks and is judged', () => {
    const res = runWpPresubmit(zipFile(GOOD));
    assert.equal(res.verdict, 'PASSED');
    assert.equal(res.reason, null);
  });

  it('a bomb (tiny zip, huge real content) is refused as NOT CHECKED with the reason', () => {
    const res = runWpPresubmit(zipFile([...GOOD, { name: 'zlplug/big.bin', data: Buffer.alloc(300000) }]), { maxUnpackedBytes: 100000 });
    assert.equal(res.verdict, 'NOT CHECKED');
    assert.equal(res.reason, 'zip-too-large-unpacked');
  });

  it('a bomb that lies about its declared size is still refused on the real bytes', () => {
    const res = runWpPresubmit(zipFile([...GOOD, { name: 'zlplug/big.bin', data: Buffer.alloc(300000), declared: 10 }]), { maxUnpackedBytes: 100000 });
    assert.equal(res.verdict, 'NOT CHECKED');
    assert.match(res.reason, /^zip-(too-large-unpacked|unreadable)$/);
  });

  it('too many entries is refused', () => {
    const many = Array.from({ length: 20 }, (_, i) => ({ name: `zlplug/f${i}.txt`, data: 'x' }));
    const res = runWpPresubmit(zipFile(many), { maxEntries: 10 });
    assert.equal(res.verdict, 'NOT CHECKED');
    assert.equal(res.reason, 'zip-too-many-entries');
  });

  it('path traversal entries are refused', () => {
    const res = runWpPresubmit(zipFile([...GOOD, { name: 'zlplug/../../evil.php', data: '<?php' }]));
    assert.equal(res.verdict, 'NOT CHECKED');
    assert.equal(res.reason, 'zip-path-traversal');
  });

  it('symlink entries are refused', () => {
    const res = runWpPresubmit(zipFile([...GOOD, { name: 'zlplug/link', data: '/etc/passwd', mode: 0o120777 }]));
    assert.equal(res.verdict, 'NOT CHECKED');
    assert.equal(res.reason, 'zip-special-entry-rejected');
  });
});
