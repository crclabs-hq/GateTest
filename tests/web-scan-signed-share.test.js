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
    const token = share.encodeShareData(RESULT, 'web');
    const [body, mac] = token.split('.');
    const edited = JSON.parse(Buffer.from(body.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'));
    edited.healthScore.grade = 'A';
    const forgedBody = Buffer.from(JSON.stringify(edited)).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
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
