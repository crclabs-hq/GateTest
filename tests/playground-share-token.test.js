'use strict';

// Playground share links are signed by the server (website/app/lib/share-token.js).
// Until 2026-10-04 /playground rendered whatever result JSON was base64'd into
// `?s=`, so anyone could mint a gatetest.io page with a made-up grade.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { signShare, verifyShare, SHARE_MAX_AGE_MS } = require('../website/app/lib/share-token');

const key = crypto.randomBytes(32);
const now = Date.parse('2026-10-04T08:00:00Z');
const result = { repo_url: 'https://github.com/expressjs/express', grade: 'B', blockingCount: 0, scannedAt: '2026-10-04T07:10:47.610Z' };

describe('share token', () => {
  it('a token the server signed verifies and returns the result unchanged', () => {
    const v = verifyShare(signShare(result, key), { key, now });
    assert.deepEqual(v.result, result);
  });
  it('a hand-edited grade does not verify', () => {
    const t = signShare(result, key);
    const [body, mac] = t.split('.');
    const zlib = require('zlib');
    assert.equal(body[0], 'z', 'the current token body is the compressed form');
    const forged = JSON.parse(zlib.inflateRawSync(Buffer.from(body.slice(1).replace(/-/g, '+').replace(/_/g, '/'), 'base64')).toString());
    forged.grade = 'A';
    const forgedBody = 'z' + zlib.deflateRawSync(JSON.stringify(forged)).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    assert.equal(verifyShare(`${forgedBody}.${mac}`, { key, now }).error, 'invalid');
  });
  it('a token signed with another key, an old unsigned link, or garbage does not verify', () => {
    assert.equal(verifyShare(signShare(result, crypto.randomBytes(32)), { key, now }).error, 'invalid');
    const legacy = Buffer.from(encodeURIComponent(JSON.stringify({ ...result, sharedAt: now }))).toString('base64');
    assert.equal(verifyShare(legacy, { key, now }).error, 'invalid');
    assert.equal(verifyShare('', { key, now }).error, 'invalid');
  });
  it('a scan older than 48 hours has expired', () => {
    assert.equal(verifyShare(signShare(result, key), { key, now: Date.parse(result.scannedAt) + SHARE_MAX_AGE_MS + 1 }).error, 'expired');
  });
  it('no key on the server: nothing is signed and nothing verifies', () => {
    const saved = { a: process.env.GATETEST_SHARE_SIGNING_KEY, b: process.env.SESSION_SECRET };
    delete process.env.GATETEST_SHARE_SIGNING_KEY; delete process.env.SESSION_SECRET;
    try {
      assert.equal(signShare(result), null);
      assert.equal(verifyShare('x.y').error, 'unsigned');
    } finally {
      if (saved.a !== undefined) process.env.GATETEST_SHARE_SIGNING_KEY = saved.a;
      if (saved.b !== undefined) process.env.SESSION_SECRET = saved.b;
    }
  });
  it('the key is derived (HKDF, purpose label), not the raw SESSION_SECRET', () => {
    const saved = process.env.SESSION_SECRET;
    process.env.SESSION_SECRET = 'a-session-secret-for-tests';
    try {
      const t = signShare(result);
      const raw = crypto.createHmac('sha256', 'a-session-secret-for-tests').update(t.split('.')[0]).digest('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
      assert.notEqual(t.split('.')[1], raw);
      assert.ok(verifyShare(t, { now: Date.parse(result.scannedAt) }).result);
    } finally { if (saved === undefined) delete process.env.SESSION_SECRET; else process.env.SESSION_SECRET = saved; }
  });
});

describe('the page and the routes use the signed token', () => {
  const page = fs.readFileSync(path.join(__dirname, '..', 'website/app/playground/page.tsx'), 'utf8');
  const stream = fs.readFileSync(path.join(__dirname, '..', 'website/app/api/playground/scan/stream/route.ts'), 'utf8');
  it('the stream route signs the complete payload without the viewer', () => {
    assert.match(stream, /const \{ viewer: _viewer, \.\.\.shareable \} = completePayload;/);
    assert.match(stream, /shareToken: shareToken\.signShare\(shareable\)/);
  });
  it('the page never renders ?s= itself: it asks /api/playground/share', () => {
    assert.match(page, /fetch\("\/api\/playground\/share"/);
    assert.doesNotMatch(page, /decodeShareData|encodeShareData|atob\(/);
  });
});
