'use strict';

// The /web and /wp share link is signed (website/app/lib/web-scan-share.js over the
// playground's signer). Control pair: a link the server minted verifies; a hand-made,
// edited, unsigned, expired or other-surface link does not, and is never a result.

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const LIB = path.join(__dirname, '..', 'website', 'app', 'lib');
const share = require(path.join(LIB, 'web-scan-share.js'));
const { signShare } = require(path.join(LIB, 'share-token.js'));
const { loadTsRoute } = require('./helpers/load-ts-route');

const RESULT = {
  scanId: 'scn_1', targetUrl: 'https://example.com', scannedAt: new Date().toISOString(),
  healthScore: { score: 46, grade: 'D', summary: 's' }, findings: [{ title: 'Missing HSTS', body: 'b' }],
};
let saved;
beforeEach(() => { saved = process.env.GATETEST_SHARE_SIGNING_KEY; process.env.GATETEST_SHARE_SIGNING_KEY = 'test-key-A'; });
afterEach(() => { if (saved === undefined) delete process.env.GATETEST_SHARE_SIGNING_KEY; else process.env.GATETEST_SHARE_SIGNING_KEY = saved; });

describe('signed web share link', () => {
  it('CONTROL: a token the server signed verifies and returns the same result', () => {
    const token = share.encodeShareData(RESULT, 'web');
    const back = share.decodeShareData(token, 'web');
    assert.equal(back.scanId, 'scn_1');
    assert.equal(back.healthScore.grade, 'D');
    assert.equal(share.shareFailure(token, 'web'), null);
  });

  it('the forged link of the walk (unsigned base64 of a 100/A result) is not a result', () => {
    const forged = Buffer.from(encodeURIComponent(JSON.stringify({
      targetUrl: 'https://gatetest.io', scannedAt: new Date().toISOString(), sharedAt: Date.now(),
      healthScore: { score: 100, grade: 'A', summary: 'Perfect' }, findings: [],
    }))).toString('base64').replace(/=+$/, '');
    assert.equal(share.decodeShareData(forged, 'web'), null);
    assert.equal(share.shareFailure(forged, 'web'), 'invalid');
  });

  it('a tampered body (grade edited after signing) fails', () => {
    const zlib = require('node:zlib');
    const token = share.encodeShareData(RESULT, 'web');
    const [body, mac] = token.split('.');
    assert.equal(body[0], 'z', 'the current body is deflated (lib/share-token.js)');
    const unb64 = (t) => Buffer.from(t.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
    const edited = JSON.parse(zlib.inflateRawSync(unb64(body.slice(1))).toString('utf8'));
    assert.equal(edited.healthScore.grade, 'D', 'CONTROL: the edit starts from the signed grade');
    edited.healthScore.grade = 'A';
    const forgedBody = 'z' + zlib.deflateRawSync(JSON.stringify(edited), { level: 9 }).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    assert.equal(share.decodeShareData(`${forgedBody}.${mac}`, 'web'), null);
  });

  it('a token signed with another key (another box) fails', () => {
    const token = share.encodeShareData(RESULT, 'web');
    process.env.GATETEST_SHARE_SIGNING_KEY = 'test-key-B';
    assert.equal(share.decodeShareData(token, 'web'), null);
  });

  it('no signing key on the box: no link is minted, never an unsigned one', () => {
    delete process.env.GATETEST_SHARE_SIGNING_KEY;
    delete process.env.SESSION_SECRET;
    assert.equal(share.encodeShareData(RESULT, 'web'), null);
    assert.equal(share.buildReportUrl(RESULT, 'https://x.test', 'web'), null);
  });

  it('a link minted for /wp does not open on /web, and a playground token is not a web result', () => {
    const wp = share.encodeShareData(RESULT, 'wp');
    assert.equal(share.decodeShareData(wp, 'web'), null);
    assert.ok(share.decodeShareData(wp, 'wp'));
    assert.equal(share.decodeShareData(signShare(RESULT), 'web'), null);
  });

  it('an old result expires (48 h) and says so', () => {
    const old = share.encodeShareData({ ...RESULT, scannedAt: new Date(Date.now() - share.SHARE_EXPIRY_MS - 5000).toISOString() }, 'web');
    assert.equal(share.decodeShareData(old, 'web'), null);
    assert.equal(share.shareFailure(old, 'web'), 'expired');
  });

  it('the link carries the signed token, and a long result is compacted under the server limit', () => {
    const big = { ...RESULT, findings: Array.from({ length: 60 }, (_, i) => ({ title: `f${i}`, body: 'x'.repeat(900) })) };
    const url = share.buildReportUrl(big, 'https://gatetest.example', 'web');
    assert.match(url, /^https:\/\/gatetest\.example\/web\?s=[A-Za-z0-9_.-]+&ref=share$/);
    assert.ok(url.length <= share.MAX_REPORT_URL_LENGTH, `${url.length}`);
    assert.equal(share.decodeShareData(url.split('?s=')[1].split('&')[0], 'web').findings.length, 60);
  });
});

describe('the two share verifiers are bound to their own surface, both ways', () => {
  const mocks = (limiter) => ({
    'next/server': { NextResponse: { json: (body, init) => ({ status: (init && init.status) || 200, body }) } },
    '@/app/lib/db-rate-limit': { dbLimiter: () => limiter || ({ guard: async () => ({ allowed: true }) }) },
  });
  const post = (obj, extraHeaders = {}) => ({
    headers: { get: (k) => extraHeaders[String(k).toLowerCase()] || null },
    text: async () => JSON.stringify(obj),
  });

  it('POST /api/web/share: a web token verifies; a playground token and a /wp token for /web do not', async () => {
    const POST = loadTsRoute('app/api/web/share/route.ts', mocks()).POST;
    const web = share.encodeShareData(RESULT, 'web');
    assert.equal((await POST(post({ t: web, surface: 'web' }))).status, 200);
    assert.equal((await POST(post({ t: signShare(RESULT), surface: 'web' }))).status, 400, 'a playground token is not a web result');
    assert.equal((await POST(post({ t: share.encodeShareData(RESULT, 'wp'), surface: 'web' }))).status, 400);
    assert.equal((await POST(post({ t: 'forged.token', surface: 'web' }))).status, 400);
  });

  it('POST /api/playground/share: a /web token is refused, a playground token still verifies (CONTROL)', async () => {
    const POST = loadTsRoute('app/api/playground/share/route.ts', mocks()).POST;
    const jsonReq = (t) => ({ json: async () => ({ t }) });
    // A foreign link is an answer, not a failed request (the route says 200 with a verdict so the visitor's console stays clean).
    const foreign = await POST(jsonReq(share.encodeShareData(RESULT, 'web')));
    assert.equal(foreign.status, 200);
    const foreignBody = foreign.body;
    assert.equal(foreignBody.verdict, 'invalid');
    assert.equal(foreignBody.result, undefined, 'a /web result is never rendered on the playground');
    const own = await POST(jsonReq(signShare(RESULT)));
    assert.equal(own.status, 200);
    assert.ok(own.body.result, 'CONTROL: a playground token still returns its result');
  });

  it('POST /api/web/share: an oversized body is refused (413) before it is read, and the shared limiter is consulted', async () => {
    const POST = loadTsRoute('app/api/web/share/route.ts', mocks()).POST;
    assert.equal((await POST(post({ t: 'x' }, { 'content-length': String(10 * 1024 * 1024) }))).status, 413);
    assert.equal((await POST(post({ t: 'x'.repeat(70 * 1024) }))).status, 413);
    const limited = mocks({ guard: async () => ({ allowed: false, status: 429, body: { error: 'slow down' }, headers: {} }) });
    const POST2 = loadTsRoute('app/api/web/share/route.ts', limited).POST;
    assert.equal((await POST2(post({ t: share.encodeShareData(RESULT, 'web') }))).status, 429);
  });
});
