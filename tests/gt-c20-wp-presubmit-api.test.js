'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { spawnSync } = require('node:child_process');
const { loadTsRoute } = require('./helpers/load-ts-route');
const { validateUploadedZipBuffer, MAX_UPLOAD_ZIP_BYTES, MAX_HOSTED_UNPACKED_BYTES, MAX_HOSTED_ZIP_ENTRIES } = require('../website/app/lib/wp-presubmit-upload');

const hasUnzip = !spawnSync('unzip', ['-v']).error;
const FIX = path.join(__dirname, 'fixtures');
const CLEAN_DIR = path.join(FIX, 'wp-presubmit-clean', 'cleanplug');
const BAD_DIR = path.join(FIX, 'wp-presubmit-rejections', 'rejectme');

function crc32(buf) {
  let c; let crc = 0xffffffff;
  for (const b of buf) { c = (crc ^ b) & 0xff; for (let k = 0; k < 8; k += 1) c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1; crc = (crc >>> 8) ^ c; }
  return (crc ^ 0xffffffff) >>> 0;
}

function buildZip(entries) {
  const locals = []; const centrals = []; let offset = 0;
  for (const e of entries) {
    const data = Buffer.isBuffer(e.data) ? e.data : Buffer.from(e.data || '');
    const comp = zlib.deflateRawSync(data);
    const name = Buffer.from(e.name);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(8, 8);
    lh.writeUInt32LE(crc32(data), 14); lh.writeUInt32LE(comp.length, 18); lh.writeUInt32LE(data.length, 22); lh.writeUInt16LE(name.length, 26);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE((3 << 8) | 0x1e, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(8, 10);
    ch.writeUInt32LE(crc32(data), 16); ch.writeUInt32LE(comp.length, 20); ch.writeUInt32LE(data.length, 24); ch.writeUInt16LE(name.length, 28);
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

function zipFromFixtureDir(rootDir, slug) {
  const entries = [];
  const walk = (cur, rel) => {
    for (const e of fs.readdirSync(cur, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(cur, e.name);
      const cleanName = e.name.replace(/\.fixture$/, '');
      const nextRel = rel ? `${rel}/${cleanName}` : cleanName;
      if (e.isDirectory()) walk(full, nextRel);
      else entries.push({ name: `${slug}/${nextRel}`, data: fs.readFileSync(full) });
    }
  };
  walk(rootDir, '');
  return buildZip(entries);
}

const nextServerMock = {
  NextResponse: {
    json: (body, init = {}) => ({ status: init.status || 200, body, headers: new Headers(init.headers || {}) }),
  },
};

function loadRoute() {
  const savedDb = process.env.DATABASE_URL;
  delete process.env.DATABASE_URL;
  try {
    return loadTsRoute('app/api/wp/presubmit/route.ts', { 'next/server': nextServerMock });
  } finally {
    if (savedDb !== undefined) process.env.DATABASE_URL = savedDb;
  }
}

function makeUploadReq(zipBuf, { ip = '203.0.113.10', xff, filename = 'plugin.zip', contentType, field = 'file', contentLength } = {}) {
  const fd = new FormData();
  if (zipBuf !== null) fd.append(field, new File([zipBuf], filename, { type: 'application/zip' }));
  const baseReq = new Request('https://gatetest.io/api/wp/presubmit', { method: 'POST', body: fd });
  const headers = new Headers(baseReq.headers);
  if (contentType !== undefined) headers.set('content-type', contentType);
  if (contentLength !== undefined) headers.set('content-length', String(contentLength));
  headers.set('x-forwarded-for', xff || ip);
  return { headers, body: baseReq.body, formData: () => baseReq.formData() };
}

const uploadTempDirs = () => fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('gt-wp-upload-'));

describe('GT-C.20: WordPress.org pre-submit web API & upload validator', { skip: !hasUnzip && 'unzip missing' }, () => {
  const cleanZip = zipFromFixtureDir(CLEAN_DIR, 'cleanplug');
  const badZip = zipFromFixtureDir(BAD_DIR, 'rejectme');

  it('positive control: clean plugin zip returns HTTP 200, PASSED, 0 blocking findings, private no-store, zero leftover temp dirs', async () => {
    const before = uploadTempDirs();
    const { POST } = loadRoute();
    const res = await POST(makeUploadReq(cleanZip, { ip: '198.51.100.1', filename: 'cleanplug.zip' }));
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'private, no-store');
    assert.equal(res.body.status, 'PASSED');
    assert.equal(res.body.summary.phpFiles, 2);
    assert.equal(res.body.summary.blocking, 0);
    assert.equal(res.body.summary.advisory, 0);
    assert.equal(res.body.summary.notChecked, 0);
    assert.deepEqual(res.body.findings, []);
    assert.deepEqual(uploadTempDirs(), before);
  });

  it('negative control 1: rejection fixture zip catches documented WP.org rules with file/line/fix and honors Doctrine 16 standing', async () => {
    const { POST } = loadRoute();
    const res = await POST(makeUploadReq(badZip, { ip: '198.51.100.2', filename: 'rejectme.zip' }));
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'private, no-store');
    assert.equal(res.body.status, 'ADVISORY');
    assert.equal(res.body.blocking.length, 0);
    const rules = new Set(res.body.findings.map((f) => f.ruleId));
    for (const expected of [
      'wp-cert:license-gpl-compatibility', 'wp-cert:missing-abspath-guard', 'wp-php:xss-echo',
      'wp-php:wpdb-sqli', 'wp-php:unauth-ajax-mutation', 'wp-presubmit:wp-load-include',
      'wp-presubmit:generic-name', 'wp-presubmit:unsanitized-input', 'wp-presubmit:remote-asset',
      'wp-presubmit:text-domain-mismatch', 'wp-presubmit:obfuscated-exec',
      'wp-presubmit:stable-tag-mismatch', 'wp-presubmit:tested-up-to-missing', 'wp-presubmit:bundled-core-library',
    ]) {
      assert.ok(rules.has(expected), `missing ${expected}`);
    }
    assert.ok(res.body.findings.every((f) => f.file && f.line >= 1 && f.message && f.remediation));

    // When a rule holds proven standing in the ledger, status escalates honestly to BLOCKED.
    const proven = validateUploadedZipBuffer(badZip, {
      ledger: { rules: [{ ruleId: 'wp-php:wpdb-sqli', module: 'wp-release-certifier', tp: 200, fp: 0, controlPairs: 1 }] },
    });
    assert.equal(proven.httpStatus, 200);
    assert.equal(proven.payload.status, 'BLOCKED');
    assert.ok(proven.payload.blocking.some((f) => f.ruleId === 'wp-php:wpdb-sqli'));
  });

  it('negative control 2: corrupt, truncated, traversal, oversized, missing, and internal-error uploads fail closed with zero path leaks or temp leftovers', async () => {
    const before = uploadTempDirs();
    const { POST } = loadRoute();

    const wrongCt = await POST({ headers: new Headers({ 'content-type': 'application/json', 'x-forwarded-for': '198.51.100.3' }) });
    assert.equal(wrongCt.status, 400);
    assert.equal(wrongCt.headers.get('cache-control'), 'private, no-store');

    const missing = await POST(makeUploadReq(null, { ip: '198.51.100.4' }));
    assert.equal(missing.status, 400);
    assert.equal(missing.headers.get('cache-control'), 'private, no-store');

    const badExt = await POST(makeUploadReq(cleanZip, { ip: '198.51.100.5', filename: 'plugin.tar.gz' }));
    assert.equal(badExt.status, 400);

    const notZip = await POST(makeUploadReq(Buffer.from('not a zip payload'), { ip: '198.51.100.6' }));
    assert.equal(notZip.status, 400);

    const oversizedHeader = await POST(makeUploadReq(cleanZip, { ip: '198.51.100.7', contentLength: MAX_UPLOAD_ZIP_BYTES + 1024 * 1024 }));
    assert.equal(oversizedHeader.status, 413);
    assert.equal(oversizedHeader.headers.get('cache-control'), 'private, no-store');

    const oversizedBuf = validateUploadedZipBuffer(Buffer.alloc(1024, 0x50), { maxUploadBytes: 512 });
    assert.equal(oversizedBuf.httpStatus, 413);

    const truncated = await POST(makeUploadReq(Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00]), { ip: '198.51.100.8' }));
    assert.equal(truncated.status, 200);
    assert.equal(truncated.headers.get('cache-control'), 'private, no-store');
    assert.equal(truncated.body.status, 'NOT CHECKED');
    assert.ok(truncated.body.notChecked.length >= 1);
    const rawJson = JSON.stringify(truncated.body);
    assert.ok(!rawJson.includes(os.tmpdir()) && !rawJson.includes('gt-wp-upload-'), `leaked temp path: ${rawJson}`);

    const traversal = validateUploadedZipBuffer(buildZip([{ name: 'plug/../../evil.php', data: '<?php' }]));
    assert.equal(traversal.httpStatus, 200);
    assert.equal(traversal.payload.status, 'NOT CHECKED');
    assert.equal(traversal.payload.notChecked[0].reason, 'zip-path-traversal');
    assert.ok(!JSON.stringify(traversal.payload).includes('gt-wp-upload-'));

    const bomb = validateUploadedZipBuffer(buildZip([{ name: 'plug/big.bin', data: Buffer.alloc(200_000) }]), { maxUnpackedBytes: 64_000 });
    assert.equal(bomb.httpStatus, 200);
    assert.equal(bomb.payload.status, 'NOT CHECKED');
    assert.equal(bomb.payload.notChecked[0].reason, 'zip-too-large-unpacked');

    // Hosted limits clamp any larger caller-supplied cap to MAX_HOSTED_*.
    let seenLimits = null;
    validateUploadedZipBuffer(cleanZip, {
      maxUnpackedBytes: MAX_HOSTED_UNPACKED_BYTES * 10,
      maxEntries: MAX_HOSTED_ZIP_ENTRIES * 10,
      runWpPresubmit: (_p, o) => { seenLimits = o; return { verdict: 'PASSED', blocking: [], advisory: [], notChecked: [], summary: { phpFiles: 1 } }; },
    });
    assert.equal(seenLimits.maxUnpackedBytes, MAX_HOSTED_UNPACKED_BYTES);
    assert.equal(seenLimits.maxEntries, MAX_HOSTED_ZIP_ENTRIES);

    const symlinkZip = validateUploadedZipBuffer(buildZip([{ name: 'plug/link', data: '/etc/passwd', mode: 0o120777 }]));
    assert.equal(symlinkZip.httpStatus, 200);
    assert.equal(symlinkZip.payload.status, 'NOT CHECKED');
    assert.equal(symlinkZip.payload.notChecked[0].reason, 'zip-special-entry-rejected');

    const emptyZip = await POST(makeUploadReq(Buffer.from([0x50, 0x4b, 0x05, 0x06, ...new Array(18).fill(0)]), { ip: '198.51.100.9' }));
    assert.equal(emptyZip.status, 400);
    assert.equal(emptyZip.headers.get('cache-control'), 'private, no-store');

    const noPhpZip = validateUploadedZipBuffer(buildZip([{ name: 'plug/readme.txt', data: '=== P ===\nStable tag: 1.0.0\n' }]));
    assert.equal(noPhpZip.httpStatus, 200);
    assert.equal(noPhpZip.payload.status, 'NOT CHECKED');
    assert.equal(noPhpZip.payload.notChecked[0].reason, 'no-php-files-found');

    for (const badVerdict of [undefined, 'UNKNOWN']) {
      const unknown = validateUploadedZipBuffer(cleanZip, {
        runWpPresubmit: () => ({ verdict: badVerdict, blocking: [], advisory: [], notChecked: [], summary: { phpFiles: 1 } }),
      });
      assert.equal(unknown.httpStatus, 200);
      assert.equal(unknown.payload.status, 'NOT CHECKED');
    }

    const boom = validateUploadedZipBuffer(cleanZip, { runWpPresubmit: () => { throw new Error('ENOENT /var/lib/gatetest/secret/path'); } });
    assert.equal(boom.httpStatus, 500);
    assert.ok(!JSON.stringify(boom.payload).includes('/var/lib/gatetest'));

    assert.deepEqual(uploadTempDirs(), before);
  });

  it('negative control 3: enforces canonical client-ip rate limit (spoofed left XFF cannot bypass) and private no-store on 429', async () => {
    const { POST } = loadRoute();
    const realIp = '203.0.113.42';
    for (let i = 1; i <= 3; i += 1) {
      const ok = await POST(makeUploadReq(cleanZip, { xff: `10.0.0.${i}, ${realIp}` }));
      assert.equal(ok.status, 200, `request ${i} should pass`);
      assert.equal(ok.headers.get('cache-control'), 'private, no-store');
    }
    const limited = await POST(makeUploadReq(cleanZip, { xff: `10.0.0.99, ${realIp}` }));
    assert.equal(limited.status, 429);
    assert.equal(limited.body.code, 'rate_limited');
    assert.equal(limited.headers.get('cache-control'), 'private, no-store');
    assert.ok(limited.headers.get('retry-after'));

    const otherClient = await POST(makeUploadReq(cleanZip, { xff: '203.0.113.99' }));
    assert.equal(otherClient.status, 200);
  });
});
